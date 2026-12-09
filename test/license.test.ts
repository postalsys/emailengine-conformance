import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { ciLicenseToken, githubMaskCommands, LicenseMintError, mintCiLicense } from '../src/license.ts';

interface Seen {
    method: string | undefined;
    auth: string | undefined;
    body: unknown;
}

// A stand-in for POST /licenses/ci that records what it was sent
async function licenseServer(status: number, reply: unknown): Promise<{ url: string; seen: Seen[]; server: Server }> {
    const seen: Seen[] = [];
    const server = createServer((req: IncomingMessage, res) => {
        let raw = '';
        req.on('data', chunk => (raw += chunk));
        req.on('end', () => {
            seen.push({ method: req.method, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(typeof reply === 'string' ? reply : JSON.stringify(reply));
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}/licenses/ci`, seen, server };
}

const FILE = '-----BEGIN LICENSE-----\r\nApplication: EmailEngine\r\nLicensed to: CI license (test)\r\n\r\nAAAA\r\nBBBB\r\n-----END LICENSE-----';

test('mints a license with the token in the Authorization header only', async t => {
    const { url, seen, server } = await licenseServer(200, { success: true, key: 'ab'.repeat(12), expires: '2026-12-07T00:00:00.000Z', file: FILE });
    t.after(() => server.close());

    const license = await mintCiLicense({ token: 'psci_x', hostname: 'run-1', hours: 2, url });
    assert.deepEqual(license, { key: 'ab'.repeat(12), expires: '2026-12-07T00:00:00.000Z', file: FILE });
    assert.deepEqual(seen, [{ method: 'POST', auth: 'Bearer psci_x', body: { hostname: 'run-1', hours: 2 } }]);
});

test('sends an empty body when the defaults are wanted', async t => {
    const { url, seen, server } = await licenseServer(200, { success: true, key: 'k', expires: 'e', file: 'f' });
    t.after(() => server.close());
    await mintCiLicense({ token: 'psci_x', url });
    assert.deepEqual(seen[0]?.body, {});
});

test('asks for a limited license of a tier, and refuses a tier it does not know', async t => {
    const { url, seen, server } = await licenseServer(200, { success: true, key: 'k', expires: 'e', file: 'f' });
    t.after(() => server.close());
    await mintCiLicense({ token: 'psci_x', hours: 1, tier: 'developer', url });
    assert.deepEqual(seen[0]?.body, { hours: 1, tier: 'developer' });
    await assert.rejects(mintCiLicense({ token: 'psci_x', tier: 'enterprise' as never, url }), RangeError);
    assert.equal(seen.length, 1, 'nothing is asked for an unknown tier');
});

test('reports the status and code of a refusal', async t => {
    const { url, server } = await licenseServer(429, { success: false, error: 'Daily CI license limit reached for this token', code: 'RateLimited' });
    t.after(() => server.close());
    await assert.rejects(mintCiLicense({ token: 'psci_x', url }), (err: unknown) => {
        assert.ok(err instanceof LicenseMintError);
        assert.equal(err.status, 429);
        assert.equal(err.code, 'RateLimited');
        assert.match(err.message, /429 Daily CI license limit/);
        return true;
    });
});

test('survives a response that is not JSON', async t => {
    const { url, server } = await licenseServer(502, '<html>Bad gateway</html>');
    t.after(() => server.close());
    await assert.rejects(mintCiLicense({ token: 'psci_x', url }), { name: 'LicenseMintError', status: 502 });
});

test('refuses a lifetime the server would refuse, without a request', async () => {
    for (const hours of [0, 25, 1.5]) {
        await assert.rejects(mintCiLicense({ token: 'psci_x', hours, url: 'http://127.0.0.1:1/' }), RangeError);
    }
});

test('reads the token from EE_CI_LICENSE_TOKEN, null when absent or blank', () => {
    assert.equal(ciLicenseToken({ EE_CI_LICENSE_TOKEN: ' psci_x\n' }), 'psci_x');
    assert.equal(ciLicenseToken({ EE_CI_LICENSE_TOKEN: '  ' }), null);
    assert.equal(ciLicenseToken({}), null);
});

test('masks every line of a multi-line secret for GitHub Actions', () => {
    assert.deepEqual(githubMaskCommands(FILE), [
        '::add-mask::-----BEGIN LICENSE-----',
        '::add-mask::Application: EmailEngine',
        '::add-mask::Licensed to: CI license (test)',
        '::add-mask::AAAA',
        '::add-mask::BBBB',
        '::add-mask::-----END LICENSE-----'
    ]);
});
