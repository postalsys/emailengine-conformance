// The scale tier: around 100 accounts on one ImapKit process connect, each gets a message delivered, and every one of
// them is announced, with no account left in an error state. Linux only (the plan runs the scale tier there), and it
// needs running workers, so a run without a license skips it.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';

const ACCOUNTS = Number(process.env.EE_SCALE_ACCOUNTS) || 100;
const skip = !ciLicenseToken()
    ? 'needs a license (EE_CI_LICENSE_TOKEN) for the IMAP workers'
    : process.platform !== 'linux' && !process.env.EE_SCALE_ACCOUNTS
      ? 'the scale tier runs on Linux (set EE_SCALE_ACCOUNTS to run it here)'
      : false;

let imapkit: ImapKit;
let webhooks: WebhookReceiver;
let instance: Instance;

const accountId = (n: number) => `scale${n}`;

// runs the jobs at most `limit` at a time
async function inBatches<T>(count: number, limit: number, job: (n: number) => Promise<T>): Promise<T[]> {
    const results: T[] = [];
    for (let start = 1; start <= count; start += limit) {
        const batch = Array.from({ length: Math.min(limit, count - start + 1) }, (_, i) => job(start + i));
        results.push(...(await Promise.all(batch)));
    }
    return results;
}

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: ACCOUNTS });
    webhooks = await startWebhookReceiver();
    instance = await startInstance({
        settings: { webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['accountInitialized', 'messageNew', 'authenticationError', 'connectError'] },
        env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate }
    });
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

test(`${ACCOUNTS} accounts connect and initialize`, { skip, timeout: 300000 }, async () => {
    await inBatches(ACCOUNTS, 20, async n => {
        const { user, password } = imapkit.user(n);
        const server = (port: number) => ({ host: imapkit.host, port, secure: false, auth: { user, pass: password } });
        const created = await instance.api('POST', '/v1/account', {
            account: accountId(n),
            name: user,
            email: `${user}@example.com`,
            imap: server(imapkit.imapPort),
            smtp: server(imapkit.smtpPort)
        });
        assert.equal(created.status, 200, `${accountId(n)}: ${JSON.stringify(created.body)}`);
    });
    await inBatches(ACCOUNTS, ACCOUNTS, n => webhooks.waitFor('accountInitialized', accountId(n), undefined, 180000));
});

test('a message delivered to every account is announced for every one of them', { skip, timeout: 300000 }, async () => {
    await inBatches(ACCOUNTS, 25, n => imapkit.deliver(imapkit.user(n).user, 'INBOX', `From: load@example.com\r\nSubject: Scale ${n}\r\n\r\nMessage ${n}\r\n`));
    await inBatches(ACCOUNTS, ACCOUNTS, n => webhooks.waitFor('messageNew', accountId(n), hook => hook.data?.subject === `Scale ${n}`, 180000));
});

test('no account ended in an error state', { skip }, async () => {
    const failures = webhooks.received().filter(hook => hook.event === 'authenticationError' || hook.event === 'connectError');
    assert.deepEqual(failures, []);
    const listed = (await instance.api('GET', `/v1/accounts?pageSize=${ACCOUNTS + 10}`)).body as { accounts: { account: string; state: string }[] };
    const notConnected = listed.accounts.filter(account => account.state !== 'connected').map(account => `${account.account}: ${account.state}`);
    assert.deepEqual(notConnected, []);
    assert.equal(listed.accounts.length, ACCOUNTS);
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
