// The log line schema, which log pipelines and alert rules are written against, and what must never reach the log.
// The build runs at info level while an account with unreachable servers fails to connect, a request with a token the
// instance never issued is refused and an admin login is attempted with a wrong password; then every line it wrote
// is checked:
//
// - each line is one JSON object with the pino core fields: a numeric `level` (10 to 60), `time` in milliseconds
//   within the run, a non-empty string `msg`, a numeric `pid` and a string `hostname`
// - an `err` member is an object with a string `message`
// - the account password, the instance token, the refused token and the wrong admin password appear in no line
//
// Needs running workers (a license), so the IMAP connection is tried and fails.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { waitUntil } from '../src/fixtures/poll.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const PASSWORD = `conformance-secret-${crypto.randomBytes(8).toString('hex')}`;
const FOREIGN_TOKEN = crypto.randomBytes(32).toString('hex');
const ADMIN_PASSWORD = `conformance-admin-${crypto.randomBytes(8).toString('hex')}`;
const LEVELS = new Set([10, 20, 30, 40, 50, 60]);

let instance: Instance;
let startedAt = 0;
let lines: string[] = [];

before(async () => {
    if (skip) {
        return;
    }
    startedAt = Date.now();
    instance = await startInstance();

    const unreachable = { host: '127.0.0.1', port: 1, secure: false, auth: { user: 'logs@example.com', pass: PASSWORD } };
    const created = await instance.api('POST', '/v1/account', {
        account: 'log-lines',
        name: 'Logs',
        email: 'logs@example.com',
        imap: unreachable,
        smtp: unreachable
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await waitUntil(
        async () => ['connectError', 'authenticationError'].includes(((await instance.api('GET', '/v1/account/log-lines')).body as { state: string }).state),
        'the connection attempt failed'
    );

    const refused = await fetch(`${instance.baseUrl}/v1/accounts`, { headers: { Authorization: `Bearer ${FOREIGN_TOKEN}` } });
    await refused.arrayBuffer();
    assert.equal(refused.status, 401);

    const login = await fetch(`${instance.baseUrl}/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ username: 'admin', password: ADMIN_PASSWORD }).toString(),
        redirect: 'manual'
    });
    await login.arrayBuffer();

    await instance.stop();
    lines = instance.build.output.filter(line => line.trim());
});

after(async () => {
    await instance?.stop();
});

test('every line is a JSON object with the pino core fields', { skip }, () => {
    assert.ok(lines.length > 10, `the build logged (${lines.length} lines)`);
    // the build's output is kept up to its last 200 lines: a full buffer would leave earlier lines unchecked
    assert.ok(lines.length < 200, 'every line of the run was kept');
    const problems: string[] = [];
    const finishedAt = Date.now();
    for (const line of lines) {
        let entry: Record<string, unknown>;
        try {
            entry = JSON.parse(line);
        } catch {
            problems.push(`not JSON: ${line.slice(0, 160)}`);
            continue;
        }
        const where = `${String(entry.msg).slice(0, 60)}`;
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            problems.push(`not an object: ${line.slice(0, 160)}`);
            continue;
        }
        if (!LEVELS.has(entry.level as number)) {
            problems.push(`${where}: level ${JSON.stringify(entry.level)}`);
        }
        if (typeof entry.time !== 'number' || entry.time < startedAt - 1000 || entry.time > finishedAt + 1000) {
            problems.push(`${where}: time ${JSON.stringify(entry.time)} outside the run`);
        }
        if (typeof entry.msg !== 'string' || !entry.msg) {
            problems.push(`message missing: ${line.slice(0, 160)}`);
        }
        if (typeof entry.pid !== 'number' || typeof entry.hostname !== 'string') {
            problems.push(`${where}: pid ${JSON.stringify(entry.pid)}, hostname ${JSON.stringify(entry.hostname)}`);
        }
        if ('err' in entry && (typeof entry.err !== 'object' || typeof (entry.err as { message?: unknown }).message !== 'string')) {
            problems.push(`${where}: err ${JSON.stringify(entry.err).slice(0, 120)}`);
        }
    }
    assert.deepEqual(problems.slice(0, 30), [], `${problems.length} lines break the schema`);
});

test('the run logged the failures it provoked', { skip }, () => {
    const entries = lines.map(line => JSON.parse(line) as { level: number; account?: string });
    assert.ok(
        entries.some(entry => entry.account === 'log-lines' && entry.level >= 40),
        'the failed connection is logged at warn or above, naming the account'
    );
});

test('no secret the run handled reaches the log', { skip }, () => {
    for (const [what, secret] of [
        ['the account password', PASSWORD],
        ['the instance token', instance.token],
        ['the refused token', FOREIGN_TOKEN],
        ['the wrong admin password', ADMIN_PASSWORD]
    ]) {
        const leaked = lines.find(line => line.includes(secret));
        assert.equal(leaked, undefined, `${what} appears in the log: ${leaked?.slice(0, 200)}`);
    }
});
