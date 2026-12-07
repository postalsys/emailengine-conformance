// Submitting a stored draft on the IMAP and SMTP path, ported from EmailEngine's draft-submit integration test, which
// ran against a live Ethereal account. ImapKit stands in for it: its SMTP server delivers a sent message back into the
// sender's INBOX, as Ethereal does. A draft is uploaded to Drafts and submitted by its id: the queued message keeps the
// draft's Message-ID, messageSent fires, the message arrives, the draft leaves Drafts and a copy is kept in Sent. An
// unknown id is a 404 and a message that is not a draft a 400. Needs running workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ACCOUNT = 'draft-submit';

let imapkit: ImapKit;
let webhooks: WebhookReceiver;
let instance: Instance;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({
        users: 1,
        userPattern: 'user{n}@example.com',
        options: { storage: { INBOX: {}, '': { folders: { Drafts: { 'special-use': '\\Drafts' }, Sent: { 'special-use': '\\Sent' } } } } }
    });
    webhooks = await startWebhookReceiver();
    instance = await startInstance({
        settings: { webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['*'] },
        env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate }
    });
    const { user, password } = imapkit.user(1);
    const server = (port: number) => ({ host: imapkit.host, port, secure: false, auth: { user, pass: password } });
    const created = await instance.api('POST', '/v1/account', {
        account: ACCOUNT,
        name: 'Draft submit',
        email: user,
        imap: server(imapkit.imapPort),
        smtp: server(imapkit.smtpPort)
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await webhooks.waitFor('accountInitialized', ACCOUNT, undefined, 60000);
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

interface Listed {
    id: string;
    messageId: string;
    subject: string;
}

async function waitInFolder(path: string, check: (messages: Listed[]) => Listed | boolean, what: string): Promise<Listed | boolean> {
    const deadline = Date.now() + 60000;
    for (;;) {
        const res = await instance.api('GET', `/v1/account/${ACCOUNT}/messages?path=${encodeURIComponent(path)}`);
        const found = check(((res.body as { messages?: Listed[] }).messages || []) as Listed[]);
        if (found) {
            return found;
        }
        assert.ok(Date.now() < deadline, what);
        await new Promise(resolve => setTimeout(resolve, 500));
    }
}

test('a stored draft is submitted by its id, sent, moved out of Drafts and kept in Sent', { skip, timeout: 180000 }, async () => {
    const { user } = imapkit.user(1);
    const messageId = `<draft-submit-${Date.now()}@example.com>`;
    const subject = `Draft submit ${Date.now()}`;
    const uploaded = await instance.api('POST', `/v1/account/${ACCOUNT}/message`, {
        path: 'Drafts',
        flags: ['\\Draft'],
        from: { name: 'Draft Author', address: user },
        to: [{ name: 'Draft Recipient', address: user }],
        subject,
        text: 'Draft body',
        html: '<p>Draft body</p>',
        messageId
    });
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded.body));
    const draftId = (uploaded.body as { id: string }).id;

    const bogus = Buffer.from([0, 0, 0, 99, 0, 0, 0, 1]).toString('base64url');
    const unknown = await instance.api('POST', `/v1/account/${ACCOUNT}/message/${bogus}/submit`, {});
    assert.equal(unknown.status, 404);
    assert.equal((unknown.body as { code: string }).code, 'MessageNotFound');

    const submitted = await fetch(`${instance.baseUrl}/v1/account/${ACCOUNT}/message/${draftId}/submit`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${instance.token}`, 'Content-Type': 'application/json', 'Idempotency-Key': `draft-submit-${Date.now()}` },
        body: '{}'
    });
    const answer = (await submitted.json()) as { response: string; messageId: string; queueId: string; idempotency?: { status: string } };
    assert.equal(submitted.status, 200, JSON.stringify(answer));
    assert.equal(answer.response, 'Queued for delivery');
    assert.equal(answer.messageId, messageId, 'the draft keeps its Message-ID');
    assert.ok(answer.queueId);
    assert.equal(answer.idempotency?.status, 'MISS');

    const sent = await webhooks.waitFor('messageSent', ACCOUNT, hook => hook.data?.queueId === answer.queueId, 60000);
    assert.equal(sent.data.envelope.to[0], user);

    const delivered = (await waitInFolder(
        'INBOX',
        messages => messages.find(message => message.messageId === messageId) || false,
        'the message arrived'
    )) as Listed;
    assert.equal(delivered.subject, subject);
    await waitInFolder('Drafts', messages => !messages.some(message => message.messageId === messageId), 'the draft left Drafts');
    await waitInFolder('Sent', messages => messages.some(message => message.messageId === messageId), 'a copy was kept in Sent');

    const notDraft = await instance.api('POST', `/v1/account/${ACCOUNT}/message/${delivered.id}/submit`, {});
    assert.equal(notDraft.status, 400);
    assert.equal((notDraft.body as { code: string }).code, 'MessageNotDraft');
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
