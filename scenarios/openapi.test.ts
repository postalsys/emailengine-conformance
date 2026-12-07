// The OpenAPI document a build serves at /swagger.json, compared with EmailEngine's own golden
// (test/fixtures/openapi-golden.json, copied into fixtures/emailengine/openapi.json by
// `npm run sync-surface`). The document is a published surface: the README points at it, it is mirrored on
// emailengine.dev and it feeds Postman and code generators, so a schema name, a field or an operation that
// changes is a change for every consumer.
//
// Comparison rule, the golden's own: everything but `info` and `servers` must be identical, member order aside.
// `info` carries the version and the instance's description, `servers` the address it was reached at. A schema
// example that echoes the running version (StatsResponse.version) reads 0.0.0 in the golden, as EmailEngine's
// build-openapi-spec.js pins it, so the served one is pinned the same way. A mismatch is reported as the JSON
// pointers that differ, not as two documents. Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { startInstance, type Instance } from '../src/instance.ts';

const GOLDEN = JSON.parse(readFileSync(new URL('../fixtures/emailengine/openapi.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const IGNORED = new Set(['info', 'servers']);
const PINNED_VERSION = '0.0.0';
// a mismatch report this long is a different document, not a drift
const MAX_REPORTED = 40;

let instance: Instance;

before(async () => {
    // EmailEngine records its golden with the calendar and contacts routes registered, which a build serves only with
    // the switch on (off by default); a build that does not know the variable ignores it
    instance = await startInstance({ env: { EENGINE_CALENDAR_CONTACTS_ENABLED: 'true' } });
});

after(async () => {
    await instance?.stop();
});

const escape = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1');

/** A copy with every `example` that echoes the running version pinned to PINNED_VERSION */
function pinVersion(value: unknown, version: string): unknown {
    if (Array.isArray(value)) {
        return value.map(entry => pinVersion(entry, version));
    }
    if (value && typeof value === 'object') {
        return Object.fromEntries(
            Object.entries(value).map(([key, entry]) => [key, key === 'example' && entry === version ? PINNED_VERSION : pinVersion(entry, version)])
        );
    }
    return value;
}

/** The JSON pointers at which two values differ; objects compare by member, arrays by position */
function differences(expected: unknown, actual: unknown, pointer: string, out: string[]): void {
    if (out.length >= MAX_REPORTED) {
        return;
    }
    const kind = (value: unknown) => (Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value);
    if (kind(expected) !== kind(actual)) {
        out.push(`${pointer || '/'}: ${kind(expected)} in the golden, ${kind(actual)} served`);
        return;
    }
    if (Array.isArray(expected)) {
        const served = actual as unknown[];
        if (expected.length !== served.length) {
            out.push(`${pointer}: ${expected.length} entries in the golden, ${served.length} served`);
        }
        for (let i = 0; i < Math.min(expected.length, served.length); i++) {
            differences(expected[i], served[i], `${pointer}/${i}`, out);
        }
        return;
    }
    if (expected && typeof expected === 'object') {
        const golden = expected as Record<string, unknown>;
        const served = actual as Record<string, unknown>;
        for (const key of new Set([...Object.keys(golden), ...Object.keys(served)])) {
            const at = `${pointer}/${escape(key)}`;
            if (!(key in served)) {
                out.push(`${at}: missing`);
            } else if (!(key in golden)) {
                out.push(`${at}: not in the golden`);
            } else {
                differences(golden[key], served[key], at, out);
            }
        }
        return;
    }
    if (expected !== actual) {
        out.push(`${pointer}: ${JSON.stringify(expected)} in the golden, ${JSON.stringify(actual)} served`);
    }
}

test('the served document matches the golden, info and servers aside', async () => {
    const res = await fetch(`${instance.baseUrl}/swagger.json`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /application\/json/);
    const served = (await res.json()) as Record<string, unknown>;

    const strip = (document: Record<string, unknown>) => Object.fromEntries(Object.entries(document).filter(([key]) => !IGNORED.has(key)));
    const found: string[] = [];
    const version = (served.info as { version?: string } | undefined)?.version || '';
    differences(strip(GOLDEN), pinVersion(strip(served), version), '', found);
    assert.deepEqual(found, [], `the served document differs from the golden at:\n  ${found.join('\n  ')}`);
});

test('the served document names this build and is reachable without a token', async () => {
    // fetch() above sent no credential; the document is public on purpose
    const served = (await (await fetch(`${instance.baseUrl}/swagger.json`)).json()) as { openapi?: string; info?: { title?: string; version?: string } };
    assert.match(served.openapi || '', /^3\./);
    assert.ok(served.info?.title, 'info.title');
    assert.match(served.info?.version || '', /^\d+\.\d+\.\d+/);
});
