// The commands an operator runs on the database directly, next to a running build:
//
// - `accounts pause` disconnects an account and `accounts start` connects it again. In between the account is listed as
//   paused and a request for its mail is refused with the code AccountPaused
// - `export --file` writes an instance with its credentials, encrypted with a passphrase, and `import` brings an account
//   back from it, paused, and only when asked with --yes
// - `doctor` finds nothing to repair in a database only the build has written to
//
// Pausing a connected account needs running workers, the rest does not.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { waitForAccountState, waitUntil } from '../src/fixtures/poll.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the IMAP workers';
const PASSPHRASE = 'a passphrase of the conformance suite';
const MOVED = 'operator-moved';

let imapkit: ImapKit;
let instance: Instance;

before(async () => {
    imapkit = await startImapKit({ users: 2, userPattern: 'user{n}@example.com' });
    instance = await startInstance({ env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate, EENGINE_EXPORT_PASSPHRASE: PASSPHRASE } });
});

after(async () => {
    await Promise.allSettled([instance?.stop(), imapkit?.stop()]);
});

const addAccount = async (account: string, n: number) => {
    const created = await instance.api('POST', '/v1/account', { account, name: account, ...imapkit.account(n) });
    assert.equal(created.status, 200, JSON.stringify(created.body));
};

/** Runs a command that has to succeed, and resolves with what it printed */
const run = async (...args: string[]): Promise<string> => {
    const { status, stdout, stderr } = await instance.cli(args);
    assert.equal(status, 0, `${args.join(' ')}: ${stderr || stdout}`);
    return stdout;
};

const pausedAccounts = async () => (JSON.parse(await run('accounts', 'paused', '--json')) as { account: string }[]).map(entry => entry.account);

test('a paused account is disconnected and refuses requests until it is started', { skip, timeout: 180000 }, async () => {
    const account = 'operator-paused';
    const listing = `/v1/account/${account}/messages?path=INBOX`;
    await addAccount(account, 1);
    await waitForAccountState(instance, account);
    assert.equal((await instance.api('GET', listing)).status, 200);

    await run('accounts', 'pause', '--account', account);
    await waitForAccountState(instance, account, 'paused');
    assert.deepEqual(await pausedAccounts(), [account]);
    const refused = await instance.api('GET', listing);
    assert.equal(refused.status, 503);
    assert.equal((refused.body as { code: string }).code, 'AccountPaused');

    await run('accounts', 'start', '--account', account);
    await waitForAccountState(instance, account);
    assert.deepEqual(await pausedAccounts(), []);
    assert.equal((await instance.api('GET', listing)).status, 200);
});

test('an unknown account can not be paused', { timeout: 60000 }, async () => {
    const { status } = await instance.cli(['accounts', 'pause', '--account', 'operator-nobody']);
    assert.equal(status, 1);
});

test('an account comes back paused from an encrypted export', { timeout: 180000 }, async () => {
    const file = join(instance.exportDir, 'instance.eeexport');
    const { password } = imapkit.user(2);
    await addAccount(MOVED, 2);

    await run('export', '--all', '--file', file);
    const written = readFileSync(file, 'utf8');
    assert.ok(!written.includes(password) && !written.includes(MOVED), 'neither the password nor the account can be read in the file');

    const deleted = await instance.api('DELETE', `/v1/account/${MOVED}`);
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));

    const wrong = await instance.cli(['import', '--file', file, '--passphrase', 'not the passphrase', '--yes']);
    assert.notEqual(wrong.status, 0, 'a wrong passphrase is refused');
    await run('import', '--file', file);
    assert.equal((await instance.api('GET', `/v1/account/${MOVED}`)).status, 404, 'nothing is imported without --yes');

    await run('import', '--file', file, '--yes');
    assert.ok((await pausedAccounts()).includes(MOVED));
    const imported = await instance.api('GET', `/v1/account/${MOVED}`);
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    assert.equal((imported.body as { email: string }).email, imapkit.account(2).email);
});

test('an export does not overwrite a file', { timeout: 60000 }, async () => {
    const file = join(instance.exportDir, 'twice.eeexport');
    await run('export', '--all', '--file', file);
    const first = readFileSync(file);
    assert.notEqual((await instance.cli(['export', '--all', '--file', file])).status, 0);
    assert.ok(existsSync(file) && readFileSync(file).equals(first));
});

test('the doctor finds nothing to repair in a database only the build has written to', { timeout: 120000 }, async () => {
    // an account that was just deleted is still being cleaned up
    const report = await waitUntil(
        async () => {
            const { stdout } = await instance.cli(['doctor', '--json']);
            const result = JSON.parse(stdout) as { status: string; results: { id: string; status: string }[] };
            return result.results.some(entry => ['fix', 'error'].includes(entry.status)) ? false : result;
        },
        'the doctor reports nothing to repair',
        45000
    );
    assert.ok(report.results.length > 5);
});
