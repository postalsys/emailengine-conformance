// Sending through SMTP against ImapKit: a message submitted over the API is queued, delivered to the SMTP server of
// the account with messageSent, and arrives in the account's INBOX on the server (ImapKit delivers to the account that
// logged in), where the build announces it as messageNew. A message that failed is sent when it is retried, and a list
// message to a recipient on the list's suppression list is skipped. Needs running workers, so a run without a license
// skips it.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';
import { waitUntil } from '../src/fixtures/poll.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the submit and IMAP workers';
const ACCOUNT = 'send1';

let imapkit: ImapKit;
let webhooks: WebhookReceiver;
let instance: Instance;
let user: string;
// the account's working SMTP settings, put back after a test points them elsewhere
let smtp: Record<string, unknown>;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 2 });
    webhooks = await startWebhookReceiver();
    instance = await startInstance({
        // a Service URL turns on the list headers, and with them the suppression check; nothing fetches it
        settings: { webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['*'], serviceUrl: 'https://ee.conformance.invalid' },
        env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate }
    });
    const credentials = imapkit.user(1);
    user = credentials.user;
    const server = (port: number) => ({ host: imapkit.host, port, secure: false, auth: { user, pass: credentials.password } });
    const created = await instance.api('POST', '/v1/account', {
        account: ACCOUNT,
        name: 'Sender',
        email: `${user}@example.com`,
        imap: server(imapkit.imapPort),
        smtp: (smtp = server(imapkit.smtpPort))
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await webhooks.waitFor('accountInitialized', ACCOUNT);
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

test('a message nobody would receive is refused instead of queued', { skip }, async () => {
    for (const payload of [{ subject: 'x', text: 'y' }, { raw: Buffer.from('Subject: x\r\n\r\ny').toString('base64') }]) {
        const res = await instance.api('POST', `/v1/account/${ACCOUNT}/submit`, payload);
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.equal((res.body as { code: string }).code, 'NoRecipients');
    }
    const outbox = await instance.api('GET', '/v1/outbox');
    assert.equal((outbox.body as { total: number }).total, 0, JSON.stringify(outbox.body));
});

test('a submitted message is queued, sent over SMTP and reaches the server', { skip }, async () => {
    const submitted = await instance.api('POST', `/v1/account/${ACCOUNT}/submit`, {
        from: { name: 'Sender', address: `${user}@example.com` },
        to: [{ name: 'Receiver', address: 'receiver@example.com' }],
        subject: 'Conformance submit',
        text: 'Sent by the conformance suite'
    });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const { queueId, messageId } = submitted.body as { queueId: string; messageId: string };
    assert.ok(queueId, 'the submission is queued');
    assert.match(messageId, /^<.+@.+>$/);

    const sent = await webhooks.waitFor('messageSent', ACCOUNT, hook => hook.data?.messageId === messageId);
    assert.equal(sent.data?.queueId, queueId);
    assert.match(String(sent.data?.response), /^250 /);

    // ImapKit delivered it to the INBOX of the account that logged in, where the build finds it as new mail
    const arrived = await webhooks.waitFor('messageNew', ACCOUNT, hook => hook.data?.messageId === messageId);
    assert.equal(arrived.data?.subject, 'Conformance submit');
    assert.deepEqual(
        (arrived.data?.to as { address: string }[]).map(entry => entry.address),
        ['receiver@example.com']
    );
});

test('the outbox is empty once the message is sent', { skip }, async () => {
    const outbox = await instance.api('GET', '/v1/outbox');
    assert.equal(outbox.status, 200);
    assert.deepEqual((outbox.body as { messages: unknown[] }).messages, []);
});

const send = (to: string, subject: string, extra: Record<string, unknown> = {}) =>
    instance.api('POST', `/v1/account/${ACCOUNT}/submit`, {
        from: { name: 'Sender', address: `${user}@example.com` },
        to: [{ address: to }],
        subject,
        text: 'Sent by the conformance suite',
        ...extra
    });

test('a message that failed is sent when it is retried', { skip, timeout: 90000 }, async () => {
    // a closed port: the one delivery attempt fails at connect
    const closed = await instance.api('PUT', `/v1/account/${ACCOUNT}`, { smtp: { ...smtp, port: 1 } });
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    const submitted = await send('retry@example.com', 'Conformance retry', { deliveryAttempts: 1 });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    const { queueId, messageId } = submitted.body as { queueId: string; messageId: string };
    await waitUntil(
        async () => ((await instance.api('GET', `/v1/outbox/${queueId}`)).body as { state?: string }).state === 'failed',
        'the message failed',
        30000
    );

    const restored = await instance.api('PUT', `/v1/account/${ACCOUNT}`, { smtp });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    const retried = await instance.api('POST', `/v1/outbox/${queueId}/retry`);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.deepEqual(retried.body, { retried: true, queueId, messageId });

    // the retry is real only if the message goes out: the same message, from the same queue entry
    const sent = await webhooks.waitFor('messageSent', ACCOUNT, hook => hook.data?.messageId === messageId, 30000);
    assert.equal(sent.data?.queueId, queueId);
    assert.match(String(sent.data?.response), /^250 /);
});

test('a list message to an unsubscribed recipient is skipped, and the rest of the list is still sent', { skip, timeout: 60000 }, async () => {
    const listId = 'conformance-news';
    const blocked = await instance.api('POST', `/v1/blocklist/${listId}`, { account: ACCOUNT, recipient: 'Gone@Example.com', reason: 'unsubscribe' });
    assert.equal(blocked.status, 200, JSON.stringify(blocked.body));

    // a list is a mail merge; each entry reports on its own. The stored address is compared case-insensitively
    const merged = await instance.api('POST', `/v1/account/${ACCOUNT}/submit`, {
        from: { name: 'Sender', address: `${user}@example.com` },
        subject: 'Conformance list',
        text: 'Sent by the conformance suite',
        listId,
        mailMerge: [{ to: { address: 'gone@example.com' } }, { to: { address: 'stays@example.com' } }]
    });
    assert.equal(merged.status, 200, JSON.stringify(merged.body));
    const [gone, stays] = (merged.body as { mailMerge: { skipped?: unknown; queueId?: string; messageId?: string }[] }).mailMerge;
    assert.deepEqual(gone.skipped, { reason: 'unsubscribe', listId });
    assert.equal(gone.queueId, undefined, 'nothing is queued for a suppressed recipient');
    assert.equal(stays.skipped, undefined);
    assert.ok(stays.queueId, 'the rest of the list is queued');
    await webhooks.waitFor('messageSent', ACCOUNT, hook => hook.data?.messageId === stays.messageId, 30000);
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
