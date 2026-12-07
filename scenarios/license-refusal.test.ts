// An instance without a working license refuses its API, but a refused request must have no effect: a write it
// refuses is not carried out, so a client that retries the refusal does not repeat it. The license is removed over the
// API (DELETE /v1/license, which stays open, as the license routes do), and then a gateway is created and an account
// deleted; the admin UI, which the license does not gate, shows neither change happened. A refusal is a 403 with code
// LicenseRequired; a request without a token is still a 401 and invalid input a 400. Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';

let instance: Instance;

before(async () => {
    instance = await startInstance();
    const smtp = { host: '127.0.0.1', port: 9, secure: false };
    const created = await instance.api('POST', '/v1/account', { account: 'kept', name: 'Kept', email: 'kept@example.com', smtp });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    // without a license to remove, the removal only clears the record; the precondition is checked again at once
    assert.equal((await instance.api('DELETE', '/v1/license')).status, 200);
});

after(async () => {
    await instance?.stop();
});

const adminPage = async (path: string) => (await fetch(instance.baseUrl + path)).text();

test('a write the precondition refuses is not carried out', async () => {
    const gateway = await instance.api('POST', '/v1/gateway', { gateway: 'refused', name: 'Refused gateway', host: '127.0.0.1', port: 9, secure: false });
    assert.equal(gateway.status, 403, JSON.stringify(gateway.body));
    assert.equal((gateway.body as { code: string }).code, 'LicenseRequired');
    assert.match((gateway.body as { message: string }).message, /license/i);
    assert.doesNotMatch(await adminPage('/admin/gateways'), /Refused gateway/, 'no gateway was created');

    const deleted = await instance.api('DELETE', '/v1/account/kept');
    assert.equal(deleted.status, 403, JSON.stringify(deleted.body));
    assert.match(await adminPage('/admin/accounts'), /kept@example\.com/, 'the account is still there');
});

test('a missing token is still a 401 and invalid input a 400', async () => {
    const anonymous = await fetch(`${instance.baseUrl}/v1/accounts`);
    await anonymous.arrayBuffer();
    assert.equal(anonymous.status, 401);
    const invalid = await instance.api('POST', '/v1/account', {});
    assert.equal(invalid.status, 400, JSON.stringify(invalid.body));
});

test('the license routes stay open, so a key can still be registered', async () => {
    const res = await instance.api('GET', '/v1/license');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((res.body as { active: boolean }).active, false);
});
