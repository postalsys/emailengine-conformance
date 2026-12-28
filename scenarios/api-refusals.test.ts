// What the API answers to requests it can not serve, where a wrong answer sends the client somewhere else: an unknown path is a JSON 404 also when the admin interface asks
// for a sign-in, and a setup link is not made for an OAuth2 application that does not exist. And two answers a client
// has to be able to use as they are: the null of an unset setting is accepted back, and an account reports the last
// error of its own webhook URL. Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';

let instance: Instance;

before(async () => {
    instance = await startInstance({ settings: { serviceUrl: 'https://ee.conformance.invalid' } });
});

after(async () => {
    await instance?.stop();
});

test('null clears a setting, and is what an unset one reads as', async () => {
    const query = '/v1/settings?webhooks=true&notifyAttachmentSize=true&notifyHeaders=true';
    const unset = { webhooks: null, notifyAttachmentSize: null, notifyHeaders: null };
    assert.deepEqual((await instance.api('GET', query)).body, unset);

    const written = await instance.api('POST', '/v1/settings', {
        webhooks: 'https://hooks.example.com/',
        notifyAttachmentSize: 100,
        notifyHeaders: ['List-ID']
    });
    assert.equal(written.status, 200, JSON.stringify(written.body));
    assert.deepEqual((await instance.api('GET', query)).body, {
        webhooks: 'https://hooks.example.com/',
        notifyAttachmentSize: 100,
        notifyHeaders: ['list-id']
    });

    const cleared = await instance.api('POST', '/v1/settings', unset);
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.deepEqual((await instance.api('GET', query)).body, unset);
});

test('a setup link is refused for a type that names no OAuth2 application', async () => {
    const res = await instance.api('POST', '/v1/authentication/form', { redirectUrl: 'https://app.example.com/', type: 'AAABnope' });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.deepEqual(
        (res.body as { fields: { key: string }[] }).fields.map(field => field.key),
        ['type']
    );
});

test('an account reports the last error of its own webhook URL, null when there is none', async () => {
    const smtp = { host: '127.0.0.1', port: 9, secure: false };
    const created = await instance.api('POST', '/v1/account', { account: 'hooked', name: 'Hooked', email: 'hooked@example.com', smtp });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(((await instance.api('GET', '/v1/account/hooked')).body as { webhookErrorFlag: null }).webhookErrorFlag, null);
});

test('an unknown API path is a JSON 404 also when the admin interface asks for a sign-in', async () => {
    const set = await instance.cli(['password', '--password', 'conformance-password-1']);
    assert.equal(set.status, 0, set.stderr);
    const res = await fetch(`${instance.baseUrl}/v1/nope`, { redirect: 'manual' });
    assert.equal(res.status, 404);
    assert.equal(((await res.json()) as { statusCode: number }).statusCode, 404);
});
