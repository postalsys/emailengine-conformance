// The security headers of each response profile: static files, the API and machine routes, the admin UI, public pages
// and health, and the error answers of each, since an error page carries them too. A path of each kind is fetched and
// its security headers compared with goldens/security-headers.json (recorded from a Node build with UPDATE_GOLDENS=1).
//
// Comparison rule: the exact value of every header in HEADERS, or its absence, per path. The CSP nonce differs per
// response by design, so it is compared as `nonce-{nonce}`, and a separate test checks that it does differ and that the
// page's scripts carry it. Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { startInstance, type Instance } from '../src/instance.ts';
import { goldenUrl } from '../src/goldens.ts';

const HEADERS = [
    'content-security-policy',
    'content-security-policy-report-only',
    'x-frame-options',
    'x-content-type-options',
    'referrer-policy',
    'permissions-policy',
    'cross-origin-opener-policy',
    'cross-origin-resource-policy',
    'strict-transport-security',
    'cache-control'
];

// path, and whether the instance token goes with it
const PATHS: [string, boolean][] = [
    ['/static/js/ui.js', false],
    ['/v1/accounts', true],
    ['/v1/no-such-route', true],
    ['/v1/accounts', false],
    ['/metrics', true],
    ['/swagger.json', false],
    ['/health', false],
    ['/admin', false],
    ['/admin/login', false],
    ['/admin/no-such-page', false],
    ['/unsubscribe', false],
    ['/accounts/new', false]
];

const GOLDEN_URL = goldenUrl('security-headers.json');
const NONCE = /'nonce-[^']+'/g;

let instance: Instance;

before(async () => {
    instance = await startInstance();
});

after(async () => {
    await instance?.stop();
});

async function headersOf(path: string, withToken: boolean): Promise<{ status: number; headers: Record<string, string | null>; body: string }> {
    const res = await fetch(instance.baseUrl + path, { headers: withToken ? { Authorization: `Bearer ${instance.token}` } : {}, redirect: 'manual' });
    const body = await res.text();
    const headers = Object.fromEntries(HEADERS.map(name => [name, res.headers.get(name)?.replace(NONCE, "'nonce-{nonce}'") ?? null]));
    return { status: res.status, headers, body };
}

test('every profile sends the security headers the golden records', async () => {
    const answers: Record<string, { status: number; headers: Record<string, string | null> }> = {};
    for (const [path, withToken] of PATHS) {
        const { status, headers } = await headersOf(path, withToken);
        answers[`GET ${path}${withToken ? ' (token)' : ''}`] = { status, headers };
    }

    if (process.env.UPDATE_GOLDENS === '1') {
        writeFileSync(GOLDEN_URL, JSON.stringify(answers, null, 4) + '\n');
        return;
    }
    assert.ok(existsSync(GOLDEN_URL), 'goldens/security-headers.json exists (record it with UPDATE_GOLDENS=1)');
    const golden = JSON.parse(readFileSync(GOLDEN_URL, 'utf8')) as typeof answers;
    const differences: string[] = [];
    for (const key of Object.keys(golden)) {
        if (golden[key].status !== answers[key]?.status) {
            differences.push(`${key}: status ${golden[key].status} in the golden, ${answers[key]?.status} served`);
        }
        for (const name of HEADERS) {
            const expected = golden[key].headers[name];
            const actual = answers[key]?.headers[name] ?? null;
            if (expected !== actual) {
                differences.push(`${key} ${name}: ${JSON.stringify(expected)} in the golden, ${JSON.stringify(actual)} served`);
            }
        }
    }
    assert.deepEqual(differences, [], `headers that differ:\n  ${differences.join('\n  ')}`);
});

test('the admin nonce is fresh on every response and carried by every inline script', async () => {
    const nonceOf = async () => {
        const res = await fetch(`${instance.baseUrl}/admin/login`);
        const csp = res.headers.get('content-security-policy') || '';
        const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
        return { nonce, html: await res.text() };
    };
    const first = await nonceOf();
    const second = await nonceOf();
    assert.ok(first.nonce && second.nonce, 'the admin CSP carries a nonce');
    assert.notEqual(first.nonce, second.nonce, 'a new nonce per response');
    const inline = [...first.html.matchAll(/<script(?![^>]*\ssrc=)([^>]*)>/g)].map(match => match[1]);
    assert.ok(inline.length > 0, 'the login page has inline scripts');
    for (const attributes of inline) {
        assert.match(attributes, new RegExp(`nonce="${first.nonce}"`), `an inline script carries the nonce: <script${attributes}>`);
    }
});
