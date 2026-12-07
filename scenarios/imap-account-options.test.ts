// Account-level IMAP options, ported from EmailEngine's hermetic integration tests (imap4rev2-disable and
// imap-max-idle-time), which inspected the commands a hand-written mock received. Here ImapKit's request journal
// records them:
//
// - imap.disableIMAP4rev2 keeps a connection on IMAP4rev1: its ENABLE asks for CONDSTORE but not IMAP4rev2, while a
//   default account enables IMAP4rev2
// - imap.maxIdleTime ends and restarts IDLE at that interval, while a default account stays in its first IDLE, and
//   clearing the option over the API removes it
//
// Needs running workers, and an ImapKit with the request journal.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, FULL_PROFILE, type ImapKit } from '../src/fixtures/imapkit.ts';

// the request journal came after ImapKit 6.0.0: a server built with it (never started) has one only then
async function hasJournal(): Promise<boolean> {
    const { default: imapkitServer } = await import('imapkit');
    return !!(imapkitServer({ journal: true } as Parameters<typeof imapkitServer>[0]) as unknown as { journal: unknown }).journal;
}

const skip = !ciLicenseToken()
    ? 'needs a license (EE_CI_LICENSE_TOKEN) for the IMAP workers'
    : !(await hasJournal())
      ? 'needs an ImapKit with the request journal'
      : false;

const MAX_IDLE_TIME = 10 * 1000;

let imapkit: ImapKit;
let instance: Instance;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 4, plugins: [...FULL_PROFILE, 'IMAP4REV2'], options: { journal: true } });
    instance = await startInstance({ env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate } });
});

after(async () => {
    await Promise.allSettled([instance?.stop(), imapkit?.stop()]);
});

const addAccount = async (account: string, n: number, imap: Record<string, unknown> = {}) => {
    const { user, password } = imapkit.user(n);
    const created = await instance.api('POST', '/v1/account', {
        account,
        name: account,
        email: `${user}@example.com`,
        imap: { host: imapkit.host, port: imapkit.imapPort, secure: false, auth: { user, pass: password }, ...imap }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
};

interface JournalEntry {
    command: string;
    args: { value?: unknown }[];
}

const journal = async (n: number): Promise<JournalEntry[]> =>
    (await imapkit.rest('GET', `/v1/journal?type=imap&user=${encodeURIComponent(imapkit.user(n).user)}`)) as JournalEntry[];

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

const enabled = async (n: number) =>
    waitFor(
        async () => {
            const entry = (await journal(n)).find(item => item.command === 'ENABLE');
            return entry ? entry.args.map(arg => String(arg.value).toUpperCase()) : false;
        },
        30000,
        `ENABLE from user ${n}`
    );

test('disableIMAP4rev2 keeps the connection on IMAP4rev1 and still enables the other extensions', { skip, timeout: 90000 }, async () => {
    await addAccount('rev2-default', 1);
    await addAccount('rev2-disabled', 2, { disableIMAP4rev2: true });
    assert.ok((await enabled(1)).includes('IMAP4REV2'), 'the default account enables IMAP4rev2');
    const optOut = await enabled(2);
    assert.ok(optOut.includes('CONDSTORE'), `the opt-out account still enables CONDSTORE (${optOut.join(' ')})`);
    assert.ok(!optOut.includes('IMAP4REV2'), `the opt-out account does not enable IMAP4rev2 (${optOut.join(' ')})`);
});

test('maxIdleTime restarts IDLE at its interval, a default account stays in its first IDLE', { skip, timeout: 120000 }, async () => {
    await addAccount('idle-default', 3);
    await addAccount('idle-restart', 4, { maxIdleTime: MAX_IDLE_TIME });
    assert.equal(((await instance.api('GET', '/v1/account/idle-restart')).body as { imap: { maxIdleTime: number } }).imap.maxIdleTime, MAX_IDLE_TIME);

    const idles = async (n: number) => (await journal(n)).filter(entry => entry.command === 'IDLE').length;
    const firstIdle = await waitFor(async () => ((await idles(4)) >= 1 ? Date.now() : false), 60000, 'the first IDLE');
    await waitFor(async () => (await idles(4)) >= 2, 3 * MAX_IDLE_TIME, 'IDLE restarted');
    assert.ok(Date.now() - firstIdle >= MAX_IDLE_TIME / 2, 'IDLE was not restarted sooner than configured');
    assert.equal(await idles(3), 1, 'the default account did not restart IDLE');

    const cleared = await instance.api('PUT', '/v1/account/idle-restart', { imap: { partial: true, maxIdleTime: null } });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.ok(!((await instance.api('GET', '/v1/account/idle-restart')).body as { imap: { maxIdleTime?: number } }).imap.maxIdleTime);
});
