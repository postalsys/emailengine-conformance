// The build's own listeners: the SMTP submission server queues what a mail client sends through it for an account,
// and the IMAP proxy gives a mail client the account's mailboxes. Both are enabled through prepared settings on free
// ports. Readiness covers them: their ports accept connections once /health/ready answers 200. Needs running
// workers, so a run without a license skips it.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { freePort, startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';
import { openLineClient } from '../src/fixtures/line-client.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the SMTP server and IMAP proxy workers';
const ACCOUNT = 'listen1';
const PASSWORD = 'conformance-listener-password';

let imapkit: ImapKit;
let webhooks: WebhookReceiver;
let instance: Instance;
let smtpPort: number;
let imapProxyPort: number;
let user: string;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 2 });
    webhooks = await startWebhookReceiver();
    [smtpPort, imapProxyPort] = [await freePort(), await freePort()];
    instance = await startInstance({
        settings: {
            webhooksEnabled: true,
            webhooks: webhooks.url,
            webhookEvents: ['*'],
            smtpServerEnabled: true,
            smtpServerHost: '127.0.0.1',
            smtpServerPort: smtpPort,
            smtpServerAuthEnabled: true,
            smtpServerPassword: PASSWORD,
            imapProxyServerEnabled: true,
            imapProxyServerHost: '127.0.0.1',
            imapProxyServerPort: imapProxyPort,
            imapProxyServerPassword: PASSWORD
        },
        env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate }
    });
    const credentials = imapkit.user(1);
    user = credentials.user;
    const server = (port: number) => ({ host: imapkit.host, port, secure: false, auth: { user, pass: credentials.password } });
    const created = await instance.api('POST', '/v1/account', {
        account: ACCOUNT,
        name: 'Listener',
        email: `${user}@example.com`,
        imap: server(imapkit.imapPort),
        smtp: server(imapkit.smtpPort)
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await webhooks.waitFor('accountInitialized', ACCOUNT);
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

test('the SMTP server takes a message for an account and queues it for delivery', { skip }, async () => {
    const smtp = await openLineClient(smtpPort);
    try {
        await smtp.until(/^220 /m);
        smtp.send('EHLO conformance.test');
        await smtp.until(/^250 /m);
        smtp.send(`AUTH PLAIN ${Buffer.from(`\0${ACCOUNT}\0${PASSWORD}`).toString('base64')}`);
        await smtp.until(/^235 /m);
        smtp.send(`MAIL FROM:<${user}@example.com>`);
        await smtp.until(/^250 /m);
        smtp.send('RCPT TO:<receiver@example.com>');
        await smtp.until(/^250 /m);
        smtp.send('DATA');
        await smtp.until(/^354 /m);
        smtp.send(
            `From: ${user}@example.com\r\nTo: receiver@example.com\r\nSubject: Through the SMTP server\r\nMessage-ID: <msa@conformance.test>\r\n\r\nQueued by the MSA\r\n.`
        );
        await smtp.until(/^250 /m);
        smtp.send('QUIT');
    } finally {
        smtp.close();
    }

    const sent = await webhooks.waitFor('messageSent', ACCOUNT, hook => hook.data?.messageId === '<msa@conformance.test>');
    assert.match(String(sent.data?.response), /^250 /);
});

test('the SMTP server refuses a wrong password', { skip }, async () => {
    const smtp = await openLineClient(smtpPort);
    try {
        await smtp.until(/^220 /m);
        smtp.send('EHLO conformance.test');
        await smtp.until(/^250 /m);
        smtp.send(`AUTH PLAIN ${Buffer.from(`\0${ACCOUNT}\0wrong`).toString('base64')}`);
        assert.match(await smtp.until(/^5\d\d /m), /^535 /m);
    } finally {
        smtp.close();
    }
});

test('the IMAP proxy logs in as the account and lists its mailboxes', { skip }, async () => {
    const imap = await openLineClient(imapProxyPort);
    try {
        await imap.until(/^\* OK/m);
        imap.send(`A1 LOGIN ${ACCOUNT} ${PASSWORD}`);
        await imap.until(/^A1 OK/m);
        imap.send('A2 LIST "" "*"');
        const listing = await imap.until(/^A2 OK/m);
        assert.match(listing, /^\* LIST \([^)]*\) "[^"]*" "?INBOX"?\r$/m);
        imap.send('A3 LOGOUT');
    } finally {
        imap.close();
    }
});

test('the IMAP proxy refuses a wrong password', { skip }, async () => {
    const imap = await openLineClient(imapProxyPort);
    try {
        await imap.until(/^\* OK/m);
        imap.send(`A1 LOGIN ${ACCOUNT} wrong`);
        assert.match(await imap.until(/^A1 (NO|BAD)/m), /^A1 NO/m);
    } finally {
        imap.close();
    }
});
