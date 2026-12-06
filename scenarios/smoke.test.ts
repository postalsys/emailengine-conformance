// The build starts, serves its API and health checks to the token its CLI minted, calls the fake
// license server and nothing outside the machine.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';

let instance: Instance;

before(async () => {
    instance = await startInstance();
});

after(async () => {
    await instance?.stop();
});

test('health: live and ready answer 200', async () => {
    for (const path of ['/health/live', '/health/ready', '/health']) {
        const res = await fetch(`${instance.baseUrl}${path}`);
        assert.equal(res.status, 200, path);
    }
});

test('the API takes the token the CLI minted, and refuses a request without one', async () => {
    const authorized = await instance.api('GET', '/v1/accounts');
    assert.equal(authorized.status, 200);
    assert.ok(Array.isArray((authorized.body as { accounts?: unknown[] }).accounts));

    const anonymous = await fetch(`${instance.baseUrl}/v1/accounts`);
    assert.equal(anonymous.status, 401);
});

test('the license page reports what the run holds', async () => {
    const res = await instance.api('GET', '/v1/license');
    assert.equal(res.status, 200);
    const license = res.body as { active?: boolean };
    assert.equal(license.active, instance.licensed, instance.licensed ? 'a CI license is active' : 'no license without a CI token');
});

test('the swagger document is served', async () => {
    const res = await fetch(`${instance.baseUrl}/swagger.json`);
    assert.equal(res.status, 200);
    const doc = (await res.json()) as { openapi?: string };
    assert.match(doc.openapi || '', /^3\./);
});

test('nothing left the machine', () => {
    assert.deepEqual(instance.egress.refused, []);
});
