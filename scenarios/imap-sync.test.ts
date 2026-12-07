// IMAP sync against ImapKit: an account connects, a message delivered behind the build's back is announced with
// messageNew and can be read through the API, and flag changes and removals made on the server are announced with
// messageUpdated and messageDeleted. Needs running workers, so a run without a CI license skips it.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the IMAP workers';
const ACCOUNT = 'sync1';

let imapkit: ImapKit;
let webhooks: WebhookReceiver;
let instance: Instance;
let user: string;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 3 });
    webhooks = await startWebhookReceiver();
    instance = await startInstance({ settings: { webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['*'], notifyText: true } });

    const credentials = imapkit.user(1);
    user = credentials.user;
    // the fixture's certificate is self-signed; the neutral extra-CA setting of the plan replaces this
    const server = (port: number) => ({
        host: imapkit.host,
        port,
        secure: false,
        auth: { user, pass: credentials.password },
        tls: { rejectUnauthorized: false }
    });
    const created = await instance.api('POST', '/v1/account', {
        account: ACCOUNT,
        name: 'Sync test',
        email: `${user}@example.com`,
        imap: server(imapkit.imapPort),
        smtp: server(imapkit.smtpPort)
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await webhooks.waitFor('accountInitialized', ACCOUNT);
});

after(async () => {
    // every fixture is stopped, also when one of them fails to
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

test('the account connects and lists the mailboxes of the server', { skip }, async () => {
    let state = '';
    for (let i = 0; i < 20 && state !== 'connected'; i++) {
        state = ((await instance.api('GET', `/v1/account/${ACCOUNT}`)).body as { state: string }).state;
        if (state !== 'connected') {
            await new Promise(resolve => setTimeout(resolve, 250));
        }
    }
    assert.equal(state, 'connected');
    const mailboxes = await instance.api('GET', `/v1/account/${ACCOUNT}/mailboxes`);
    const paths = (mailboxes.body as { mailboxes: { path: string }[] }).mailboxes.map(mailbox => mailbox.path);
    assert.ok(paths.includes('INBOX'), paths.join(', '));
});

test('a message delivered on the server is announced and can be read', { skip }, async () => {
    const raw =
        'From: Ann <ann@example.com>\r\nTo: user1@example.com\r\nSubject: Conformance hello\r\nMessage-ID: <hello@conformance.test>\r\n\r\nHello from the suite\r\n';
    await imapkit.deliver(user, 'INBOX', raw);

    const hook = await webhooks.waitFor('messageNew', ACCOUNT, hook => hook.data?.subject === 'Conformance hello');
    assert.equal(hook.path, 'INBOX');
    assert.equal((hook.data?.from as { address: string }).address, 'ann@example.com');
    assert.equal(hook.data?.messageId, '<hello@conformance.test>');

    const message = await instance.api('GET', `/v1/account/${ACCOUNT}/message/${hook.data?.id as string}?textType=plain`);
    assert.equal(message.status, 200);
    assert.equal(((message.body as { text: { plain: string } }).text.plain || '').trim(), 'Hello from the suite');
});

test('flag changes and removals on the server are announced', { skip }, async () => {
    const { uid } = await imapkit.deliver(user, 'INBOX', 'From: Bob <bob@example.com>\r\nSubject: To be changed\r\n\r\nBody\r\n');
    await webhooks.waitFor('messageNew', ACCOUNT, hook => hook.data?.subject === 'To be changed');

    await imapkit.rest('POST', `/v1/accounts/${user}/mailboxes/INBOX/messages/flags`, { uids: [uid], flags: ['\\Flagged'], mode: 'add' });
    const updated = await webhooks.waitFor('messageUpdated', ACCOUNT, hook => hook.data?.uid === uid);
    assert.deepEqual((updated.data?.changes as { flags?: { added?: string[] } }).flags?.added, ['\\Flagged']);

    await imapkit.rest('POST', `/v1/accounts/${user}/mailboxes/INBOX/messages/expunge`, { uids: [uid] });
    await webhooks.waitFor('messageDeleted', ACCOUNT, hook => hook.data?.uid === uid);
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
