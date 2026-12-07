// API authentication, ported from the first half of EmailEngine's api-routes-smoke integration test and widened to
// every route: each route the committed route list (fixtures/emailengine/surface.json) records as needing an API token
// refuses a request without one, and one with a token the instance never issued, with 401, whatever its method and
// path parameters. The read and list endpoints of the original answer 200 with the instance token. Runs without a
// license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { startInstance, type Instance } from '../src/instance.ts';

interface SurfaceRoute {
    method: string;
    path: string;
    auth: string;
    surface: string;
    conditional?: string;
}

const surface = JSON.parse(readFileSync(new URL('../fixtures/emailengine/surface.json', import.meta.url), 'utf8')) as { routes: SurfaceRoute[] };
const PROTECTED = surface.routes.filter(route => route.auth === 'api-token/required' && !route.conditional);

const LIST_ENDPOINTS = [
    '/v1/settings',
    '/v1/tokens',
    '/v1/outbox',
    '/v1/outbox?state=failed',
    '/v1/webhooks/failed',
    '/v1/webhookRoutes',
    '/v1/webhookRoutes?query=nothing-matches',
    '/v1/oauth2',
    '/v1/oauth2?query=nothing-matches',
    '/v1/gateways',
    '/v1/gateways?query=nothing-matches',
    '/v1/templates?query=nothing-matches',
    '/v1/blocklists',
    '/v1/pubsub/status',
    '/v1/stats'
];

let instance: Instance;

before(async () => {
    instance = await startInstance();
});

after(async () => {
    await instance?.stop();
});

const request = async (method: string, path: string, token?: string) => {
    const res = await fetch(instance.baseUrl + path.replace(/\{[^}]+\}/g, 'probe'), {
        method,
        headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(method === 'GET' || method === 'DELETE' ? {} : { 'Content-Type': 'application/json' })
        },
        ...(method === 'GET' || method === 'DELETE' ? {} : { body: '{}' })
    });
    await res.arrayBuffer();
    return res.status;
};

test('every route that needs an API token refuses a request without one', async () => {
    assert.ok(PROTECTED.length > 100, `the route list names the protected routes (${PROTECTED.length})`);
    const failures: string[] = [];
    for (const route of PROTECTED) {
        const status = await request(route.method, route.path);
        if (status !== 401) {
            failures.push(`${route.method} ${route.path}: ${status}`);
        }
    }
    assert.deepEqual(failures, []);
});

test('a token the instance never issued is refused the same way', async () => {
    const unknown = 'f'.repeat(64);
    const failures: string[] = [];
    for (const route of PROTECTED) {
        const status = await request(route.method, route.path, unknown);
        if (status !== 401) {
            failures.push(`${route.method} ${route.path}: ${status}`);
        }
    }
    assert.deepEqual(failures, []);
});

test('the read and list endpoints answer with the instance token', async () => {
    for (const path of LIST_ENDPOINTS) {
        assert.equal(await request('GET', path, instance.token), 200, path);
    }
});
