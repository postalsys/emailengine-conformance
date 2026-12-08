// Two installs on one host share an export directory, as two builds left on the default (the temporary directory) do:
// each one's cleanup removes only an orphaned file past the export retention window, never an export the other still
// serves. An orphan planted 60 days old shows the second build's cleanup has run: it is gone, while the first build's
// fresh export is still there and still downloads. The second build runs on a database of its own (EE_SUT_REDIS_SECOND,
// by default the one after EE_SUT_REDIS). Needs a license for the export workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { waitForAccountState, waitUntil } from '../src/fixtures/poll.ts';
import { readSecondRedisUrl, readSutConfig } from '../src/sut.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the export workers';
const ACCOUNT = 'shared-export';
// an export file name as a build writes one, for an export no database knows
const ORPHAN = 'exp_0123456789abcdef01234567.ndjson.gz';

let imapkit: ImapKit;
let shared: string;
let first: Instance | undefined;
let second: Instance | undefined;

before(async () => {
    if (skip) {
        return;
    }
    shared = mkdtempSync(join(tmpdir(), 'ee-conformance-shared-exports-'));
    imapkit = await startImapKit({ users: 1, userPattern: 'user{n}@example.com' });
    const account = imapkit.account(1);
    for (const n of [1, 2]) {
        await imapkit.deliver(
            account.email,
            'INBOX',
            `From: sender@example.com\r\nTo: ${account.email}\r\nSubject: Shared ${n}\r\nMessage-ID: <shared-${n}@example.com>\r\n\r\nShared ${n}.\r\n`
        );
    }
    first = await startInstance({ env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate, EENGINE_EXPORT_PATH: shared } });
    const created = await first.api('POST', '/v1/account', { account: ACCOUNT, name: 'Shared Export', ...account });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await waitForAccountState(first, ACCOUNT);
});

after(async () => {
    await Promise.allSettled([second?.stop(), first?.stop(), imapkit?.stop()]);
    if (shared) {
        rmSync(shared, { recursive: true, force: true });
    }
});

test("a second install's cleanup keeps the first install's export and removes an old orphan", { skip, timeout: 180000 }, async () => {
    const started = await first!.api('POST', `/v1/account/${ACCOUNT}/export`, {
        folders: ['INBOX'],
        startDate: '2020-01-01T00:00:00.000Z',
        endDate: '2030-01-01T00:00:00.000Z'
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const { exportId } = started.body as { exportId: string };
    await waitUntil(
        async () => {
            const status = ((await first!.api('GET', `/v1/account/${ACCOUNT}/export/${exportId}`)).body as { status: string }).status;
            assert.notEqual(status, 'failed', 'the export failed');
            return status === 'completed';
        },
        'the export to complete',
        90000
    );
    const exported = readdirSync(shared).find(name => name.startsWith(exportId));
    assert.ok(exported, 'the export file is in the shared directory');

    // an orphan well past any retention window, which a cleanup must remove
    writeFileSync(join(shared, ORPHAN), 'orphan');
    const old = new Date(Date.now() - 60 * 24 * 3600 * 1000);
    utimesSync(join(shared, ORPHAN), old, old);

    second = await startInstance({ env: { EENGINE_EXPORT_PATH: shared } }, { ...readSutConfig(), redisUrl: readSecondRedisUrl() });
    await waitUntil(async () => !existsSync(join(shared, ORPHAN)), "the second install's cleanup to remove the old orphan", 60000);

    assert.ok(existsSync(join(shared, exported!)), "the first install's export is kept");
    const download = await fetch(`${first!.baseUrl}/v1/account/${ACCOUNT}/export/${exportId}/download`, {
        headers: { Authorization: `Bearer ${first!.token}` }
    });
    assert.equal(download.status, 200, 'and still downloads');
    assert.ok((await download.arrayBuffer()).byteLength > 0);
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(first!.egress.refused, []);
    assert.deepEqual(second?.egress.refused ?? [], []);
});
