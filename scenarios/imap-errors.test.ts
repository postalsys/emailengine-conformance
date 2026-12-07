// IMAP error handling, ported from EmailEngine's hermetic integration tests (connect-error-response, auth-success-flap
// and phantom-folder), which ran against hand-written socket mocks. Here every misbehaviour is an ImapKit script rule
// scoped to one user, so the cases share one ImapKit process and one build:
//
// - a server that rejects LIST with BAD: the account reports connectError, and the stored response is the server's
//   text, not "[object Object]"
// - a login whose sync keeps failing (the connection drops when a folder is opened): one authenticationSuccess, not
//   one per reconnect
// - a phantom folder, listed but refusing SELECT (or STATUS), or dropping the connection on SELECT, or listed as
//   \NonExistent: the account connects, syncs the other folders, does not loop or storm logins
//
// Needs running workers, so a run without a license skips it.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver, type WebhookReceiver } from '../src/fixtures/webhooks.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the IMAP workers';

const SHARED = 'Shared Folders';

let imapkit: ImapKit;
let webhooks: WebhookReceiver;
let instance: Instance;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({
        users: 8,
        options: { storage: { INBOX: {}, '': { folders: { [SHARED]: { folders: { team: {} } } } } } }
    });
    webhooks = await startWebhookReceiver();
    instance = await startInstance({
        settings: { webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['*'] },
        env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate }
    });
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

const addAccount = async (account: string, n: number) => {
    const { user, password } = imapkit.user(n);
    const created = await instance.api('POST', '/v1/account', {
        account,
        name: account,
        email: `${user}@example.com`,
        imap: { host: imapkit.host, port: imapkit.imapPort, secure: false, auth: { user, pass: password } }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
};

/** Adds script rules for one user, returns their ids */
const rules = async (list: Record<string, unknown>[]): Promise<number[]> => {
    const added = (await imapkit.rest('POST', '/v1/script/rules', list)) as { id: number }[] | { id: number };
    return ([] as { id: number }[]).concat(added).map(rule => rule.id);
};

const ruleHits = async (id: number): Promise<number> => {
    const all = (await imapkit.rest('GET', '/v1/script/rules')) as { id: number; hits: number }[];
    return all.find(rule => rule.id === id)?.hits ?? 0;
};

const logins = async (n: number): Promise<number> => {
    const stats = (await imapkit.rest('GET', `/v1/accounts/${imapkit.user(n).user}/stats`)) as { logins: number };
    return stats.logins;
};

const waitFor = async <T>(check: () => Promise<T | false>, timeoutMs: number, what: string): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await check();
        if (value) {
            return value;
        }
        assert.ok(Date.now() < deadline, `${what} within ${timeoutMs} ms`);
        await new Promise(resolve => setTimeout(resolve, 250));
    }
};

const account = async (id: string) => (await instance.api('GET', `/v1/account/${id}`)).body as { state: string; lastError?: { response?: unknown } };
const mailboxPaths = async (id: string) =>
    (((await instance.api('GET', `/v1/account/${id}/mailboxes`)).body as { mailboxes: { path: string }[] }).mailboxes || []).map(entry => entry.path);

test('a rejected LIST leaves connectError with the server text as the response', { skip, timeout: 60000 }, async () => {
    const BAD_TEXT = 'Command Argument Error. 12';
    await rules([{ on: 'command', command: ['LIST', 'LSUB'], user: imapkit.user(1).user, send: `$TAG BAD ${BAD_TEXT}\r\n` }]);
    await addAccount('connect-error', 1);
    const data = await waitFor(
        async () => {
            const current = await account('connect-error');
            return current.state === 'connectError' ? current : false;
        },
        30000,
        'the account settles into connectError'
    );
    assert.equal(typeof data.lastError?.response, 'string', `lastError.response is a string (got ${JSON.stringify(data.lastError)})`);
    assert.ok(String(data.lastError?.response).includes(BAD_TEXT));
});

test('a login that can not sync announces itself once, not once per reconnect', { skip, timeout: 90000 }, async () => {
    // the login and the listing succeed, opening a folder drops the connection: up and gone again, over and over
    const { user } = imapkit.user(2);
    await rules([{ on: 'command', command: ['SELECT', 'EXAMINE'], user, close: true }]);
    await addAccount('auth-flap', 2);
    await waitFor(async () => (await logins(2)) >= 4, 60000, 'four logins');
    // webhooks are queued: give the last cycle's delivery time to arrive
    await new Promise(resolve => setTimeout(resolve, 2000));
    const successes = webhooks.received().filter(hook => hook.account === 'auth-flap' && hook.event === 'authenticationSuccess');
    assert.equal(successes.length, 1, `one authenticationSuccess after ${await logins(2)} logins`);
});

test('a phantom folder that refuses SELECT is skipped, the rest syncs, and nothing loops', { skip, timeout: 90000 }, async () => {
    const { user } = imapkit.user(3);
    const [selectRule] = await rules([
        { on: 'command', command: ['SELECT', 'EXAMINE'], user, match: `"?${SHARED}"?\\s*$`, send: '$TAG NO [NONEXISTENT] Mailbox does not exist\r\n' }
    ]);
    await addAccount('phantom', 3);
    await waitFor(async () => (await account('phantom')).state === 'connected', 60000, 'the account connects');
    const paths = await mailboxPaths('phantom');
    assert.ok(paths.includes('INBOX') && paths.includes(`${SHARED}/team`), paths.join(', '));
    const selects = await ruleHits(selectRule);
    assert.ok(selects >= 1 && selects <= 2, `the phantom SELECT was tried once or twice, not in a loop (${selects})`);
    const loginsAtConnect = await logins(3);
    assert.ok(loginsAtConnect <= 2, `connecting took ${loginsAtConnect} logins`);
    await new Promise(resolve => setTimeout(resolve, 5000));
    assert.equal(await logins(3), loginsAtConnect, 'no logins after the account connected');
    assert.equal((await account('phantom')).state, 'connected');
});

test('a phantom folder that already fails STATUS is never selected', { skip, timeout: 90000 }, async () => {
    const { user } = imapkit.user(4);
    const [statusRule, selectRule] = await rules([
        { on: 'command', command: 'STATUS', user, match: `"?${SHARED}"? \\(`, send: '$TAG NO [NONEXISTENT] Mailbox does not exist\r\n' },
        { on: 'command', command: ['SELECT', 'EXAMINE'], user, match: `"?${SHARED}"?\\s*$`, send: '$TAG NO [NONEXISTENT] Mailbox does not exist\r\n' }
    ]);
    await addAccount('phantom-status', 4);
    await waitFor(async () => (await account('phantom-status')).state === 'connected', 60000, 'the account connects');
    await waitFor(async () => (await ruleHits(statusRule)) >= 1, 30000, 'the phantom folder STATUS');
    assert.equal(await ruleHits(selectRule), 0, 'the folder was not selected after STATUS failed');
});

test('a folder listed as \\NonExistent is ignored', { skip, timeout: 90000 }, async () => {
    const { user } = imapkit.user(5);
    await rules([
        {
            on: 'response',
            command: ['LIST', 'LSUB'],
            user,
            untagged: true,
            match: `"${SHARED}"\\r?\\n?$`,
            send: `* LIST (\\NonExistent \\HasChildren) "/" "${SHARED}"\r\n`
        }
    ]);
    await addAccount('nonexistent', 5);
    await waitFor(async () => (await account('nonexistent')).state === 'connected', 60000, 'the account connects');
    const paths = await mailboxPaths('nonexistent');
    assert.ok(!paths.includes(SHARED), `the \\NonExistent folder is not listed (${paths.join(', ')})`);
    assert.ok(paths.includes('INBOX') && paths.includes(`${SHARED}/team`), paths.join(', '));
});

// the NO reaches the client, then the session dies, like a Dovecot session on the failed SELECT of a broken shared root
test('a server that drops the connection after refusing the phantom SELECT settles instead of storming logins', { skip, timeout: 150000 }, async () => {
    const { user } = imapkit.user(6);
    const [selectRule] = await rules([
        {
            on: 'command',
            command: ['SELECT', 'EXAMINE'],
            user,
            match: `"?${SHARED}"?\\s*$`,
            send: '$TAG NO [NONEXISTENT] Mailbox does not exist\r\n',
            close: true
        }
    ]);
    await addAccount('phantom-kill', 6);
    await waitFor(async () => (await account('phantom-kill')).state === 'connected', 120000, 'the account settles connected');
    const settledLogins = await logins(6);
    assert.ok(settledLogins <= 8, `settling took ${settledLogins} logins, not a storm`);
    assert.ok((await ruleHits(selectRule)) <= 8, 'the phantom folder stops being probed');
    const paths = await mailboxPaths('phantom-kill');
    assert.ok(paths.includes('INBOX') && paths.includes(SHARED), paths.join(', '));
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
