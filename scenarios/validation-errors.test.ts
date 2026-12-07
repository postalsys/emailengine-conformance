// How every /v1 route answers input it does not take. Each route gets one probe: an unknown member, in the JSON body
// for POST, PUT and PATCH and in the query string for GET and DELETE, with every path parameter set to one stand-in
// value. The answer shows whether the route validates at all, which member it refuses, which fields it requires and
// whether the stand-in passes its path rules, and it has to stay the same: a client reads `fields` to show a person
// what to fix.
//
// Comparison rule: the status, and for a 400 its `error`, `message` and the set of field paths, must match the golden
// (goldens/validation-errors.json). The text of each field message is not compared: it is the wording of EmailEngine's
// validation library, which a rewrite is not expected to reproduce word for word. Any other answer is compared by its
// status alone. Record the golden from a Node build with UPDATE_GOLDENS=1. Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { startInstance, type Instance } from '../src/instance.ts';
import { goldenUrl } from '../src/goldens.ts';

interface Route {
    method: string;
    path: string;
}

interface Answer {
    status: number;
    error?: string;
    message?: string;
    fields?: string[];
}

const SURFACE = JSON.parse(readFileSync(new URL('../fixtures/emailengine/surface.json', import.meta.url), 'utf8')) as { routes: Route[] };
const GOLDEN_URL = goldenUrl('validation-errors.json');
const UNKNOWN = '__conformance_unknown__';
const STAND_IN = 'conformance-missing';
// Routes the probe must not call, with the reason. DELETE /v1/license takes no query rules, so the probe would
// remove the license, and an instance without one refuses every later /v1 request
const NOT_PROBED: Record<string, string> = {
    'DELETE /v1/license': 'the probe would remove the license and with it every later answer'
};
const ROUTES = SURFACE.routes
    .filter(route => route.path.startsWith('/v1/') && !(`${route.method} ${route.path}` in NOT_PROBED))
    .sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));

let instance: Instance;

before(async () => {
    instance = await startInstance();
});

after(async () => {
    await instance?.stop();
});

async function probe(route: Route): Promise<Answer> {
    const path = route.path.replace(/\{[^}]+\}/g, STAND_IN);
    // a route that takes any method (the unknown-path catch-all) is probed with GET
    const method = route.method === '*' ? 'GET' : route.method;
    const withBody = ['POST', 'PUT', 'PATCH'].includes(method);
    const res = await fetch(`${instance.baseUrl}${path}${withBody ? '' : `?${UNKNOWN}=1`}`, {
        method,
        headers: { Authorization: `Bearer ${instance.token}`, ...(withBody ? { 'Content-Type': 'application/json' } : {}) },
        ...(withBody ? { body: JSON.stringify({ [UNKNOWN]: 1 }) } : {}),
        signal: AbortSignal.timeout(10000)
    });
    if (res.status !== 400) {
        // an event stream (GET /v1/changes) stays open: its status is the answer
        await res.body?.cancel();
        return { status: res.status };
    }
    const text = await res.text();
    const body = JSON.parse(text) as { error?: string; message?: string; fields?: { path?: string }[] };
    return {
        status: 400,
        error: body.error,
        message: body.message,
        fields: [...new Set((body.fields || []).map(field => field.path ?? ''))].sort()
    };
}

test('every /v1 route answers an unknown member as the golden records', { timeout: 120000 }, async () => {
    const answers: Record<string, Answer> = {};
    for (const route of ROUTES) {
        answers[`${route.method} ${route.path}`] = await probe(route);
    }

    if (process.env.UPDATE_GOLDENS === '1') {
        writeFileSync(GOLDEN_URL, JSON.stringify(answers, null, 4) + '\n');
        return;
    }
    assert.ok(existsSync(GOLDEN_URL), 'goldens/validation-errors.json exists (record it with UPDATE_GOLDENS=1)');
    const golden = JSON.parse(readFileSync(GOLDEN_URL, 'utf8')) as Record<string, Answer>;
    const differences: string[] = [];
    for (const key of new Set([...Object.keys(golden), ...Object.keys(answers)])) {
        if (!(key in answers)) {
            differences.push(`${key}: in the golden, not a route of this build's surface`);
        } else if (!(key in golden)) {
            differences.push(`${key}: not in the golden (answered ${JSON.stringify(answers[key])})`);
        } else if (JSON.stringify(golden[key]) !== JSON.stringify(answers[key])) {
            differences.push(`${key}: ${JSON.stringify(golden[key])} in the golden, ${JSON.stringify(answers[key])} served`);
        }
    }
    assert.deepEqual(differences, [], `routes that answer differently:\n  ${differences.join('\n  ')}`);
});

test('every 400 carries the error shape a client reads', async () => {
    // one route stands for the shape; the golden pins which routes answer 400
    const res = await fetch(`${instance.baseUrl}/v1/account`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${instance.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ [UNKNOWN]: 1 })
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { statusCode: number; error: string; message: string; fields: { message: string; key?: string; path: string }[] };
    assert.equal(body.statusCode, 400);
    assert.equal(body.error, 'Bad Request');
    assert.equal(body.message, 'Invalid input');
    const unknown = body.fields.find(field => field.path === UNKNOWN);
    assert.ok(unknown, 'the unknown member is named');
    assert.equal(unknown.key, UNKNOWN);
    assert.equal(typeof unknown.message, 'string');
});
