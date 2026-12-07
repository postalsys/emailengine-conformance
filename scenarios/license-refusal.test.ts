// An instance without a working license refuses its API, but a refused request must have no effect: a write it
// refuses is not carried out, so a client that retries the refusal does not repeat it. The license is removed over the
// API (DELETE /v1/license, which stays open, as the license routes do), and then a gateway is created and an account
// deleted; the admin UI, which the license does not gate, shows neither change happened. The refusal's status is not
// pinned here. Runs without a license.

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
    assert.ok(gateway.status >= 400, `the create is refused (${gateway.status})`);
    assert.doesNotMatch(await adminPage('/admin/gateways'), /Refused gateway/, 'no gateway was created');

    const deleted = await instance.api('DELETE', '/v1/account/kept');
    assert.ok(deleted.status >= 400, `the delete is refused (${deleted.status})`);
    assert.match(await adminPage('/admin/accounts'), /kept@example\.com/, 'the account is still there');
});

test('the license routes stay open, so a key can still be registered', async () => {
    const res = await instance.api('GET', '/v1/license');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((res.body as { active: boolean }).active, false);
});
