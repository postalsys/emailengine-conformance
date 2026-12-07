// MCP authorization (OAuth), ported from the OAuth subtests of EmailEngine's mcp integration test. The original minted
// the authorization code through EmailEngine's internal module; here it comes from the real consent page, approved by
// an admin who logged in (the admin password set through the build's CLI, the way an operator sets it):
//
// - discovery, client registration and the token endpoint stay closed until mcpOAuthEnabled and a Service URL are set;
//   then the metadata documents answer, /mcp challenges with the resource metadata, registration refuses a foreign
//   redirect URI, and a made-up code does not redeem
// - nothing on the consent page redirects off the origin before a person decides; the form offers every level with
//   observe-only management and no mail access preselected; Deny answers the client with access_denied
// - an approval (mail read, no management) redeems into a token that works at /mcp with only the read tools, and not
//   on REST
// - the unauthenticated OAuth endpoints are rate limited per IP
//
// Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { startInstance, type Instance } from '../src/instance.ts';

const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';
const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');
const MODERN = '2026-07-28';

// JSON answers, read field by field by the assertions
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

let instance: Instance;

before(async () => {
    instance = await startInstance();
    const settings = await instance.api('POST', '/v1/settings', { mcpEnabled: true });
    assert.equal(settings.status, 200, JSON.stringify(settings.body));
});

after(async () => {
    await instance?.stop();
});

const enableOAuth = async (on: boolean) => {
    const res = await instance.api('POST', '/v1/settings', { mcpOAuthEnabled: on, serviceUrl: on ? instance.baseUrl : '' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
};

async function json(method: string, path: string, body?: unknown, form = false): Promise<{ status: number; body: Json; headers: Headers }> {
    const res = await fetch(instance.baseUrl + path, {
        method,
        redirect: 'manual',
        headers: body === undefined ? {} : { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
        ...(body === undefined ? {} : { body: form ? new URLSearchParams(body as Record<string, string>) : JSON.stringify(body) })
    });
    const text = await res.text();
    let parsed: Json;
    try {
        parsed = text ? JSON.parse(text) : {};
    } catch {
        parsed = { text };
    }
    return { status: res.status, body: parsed, headers: res.headers };
}

const register = async (name: string) => {
    const res = await json('POST', '/mcp/oauth/register', { redirect_uris: [REDIRECT_URI], client_name: name });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.client_id as string;
};

/** A browser: cookies kept between requests, redirects not followed */
function browser() {
    const jar = new Map<string, string>();
    const send = async (method: string, path: string, form?: Record<string, string>): Promise<{ status: number; location: string | null; text: string }> => {
        const res = await fetch(instance.baseUrl + path, {
            method,
            redirect: 'manual',
            headers: {
                Cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
                ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
            },
            ...(form ? { body: new URLSearchParams(form) } : {})
        });
        for (const cookie of res.headers.getSetCookie()) {
            const [pair] = cookie.split(';');
            const eq = pair.indexOf('=');
            jar.set(pair.slice(0, eq), pair.slice(eq + 1));
        }
        const location = res.headers.get('location');
        const text = await res.text();
        // a 307 repeats the same request, as a browser does (EmailEngine answers the first admin request after a
        // password was set that way, once it starts asking for a login)
        if (res.status === 307 && location) {
            return send(method, location, form);
        }
        return { status: res.status, location, text };
    };
    return { send, crumb: (html: string) => /name="crumb"[^>]*value="([^"]+)"/.exec(html)?.[1] as string };
}

function pkce() {
    const verifier = crypto.randomBytes(48).toString('base64url');
    return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

test('discovery, registration and redemption are closed until enabled, then strict', async () => {
    assert.equal((await json('GET', '/.well-known/oauth-authorization-server')).status, 404);
    await enableOAuth(true);
    try {
        const meta = await json('GET', '/.well-known/oauth-authorization-server');
        assert.equal(meta.status, 200);
        assert.equal(meta.body.issuer, instance.baseUrl);
        assert.deepEqual(meta.body.code_challenge_methods_supported, ['S256']);
        const resource = await json('GET', '/.well-known/oauth-protected-resource/mcp');
        assert.equal(resource.body.resource, `${instance.baseUrl}/mcp`);
        assert.deepEqual(resource.body.authorization_servers, [instance.baseUrl]);

        const challenge = await fetch(`${instance.baseUrl}/mcp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-06-18' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} })
        });
        await challenge.arrayBuffer();
        assert.equal(challenge.status, 401);
        assert.match(challenge.headers.get('www-authenticate') || '', /resource_metadata=/);

        const foreign = await json('POST', '/mcp/oauth/register', { redirect_uris: [REDIRECT_URI, 'http://evil.example.com/cb'], client_name: 'foreign' });
        assert.equal(foreign.status, 400);
        assert.equal(foreign.body.error, 'invalid_redirect_uri');
        assert.match(foreign.body.error_description, /evil\.example\.com/);

        const clientId = await register('Registration client');
        const madeUp = await json(
            'POST',
            '/mcp/oauth/token',
            {
                grant_type: 'authorization_code',
                code: crypto.randomBytes(32).toString('base64url'),
                client_id: clientId,
                redirect_uri: REDIRECT_URI,
                code_verifier: crypto.randomBytes(48).toString('base64url'),
                resource: `${instance.baseUrl}/mcp`
            },
            true
        );
        assert.equal(madeUp.status, 400);
        assert.equal(madeUp.body.error, 'invalid_grant');
    } finally {
        await enableOAuth(false);
    }
});

test('the consent page redirects nowhere before a person decides, and Deny answers the client', async () => {
    await enableOAuth(true);
    try {
        const clientId = await register('Consent client');
        const { send, crumb } = browser();
        const params = new URLSearchParams({
            client_id: clientId,
            redirect_uri: REDIRECT_URI,
            response_type: 'code',
            state: 'test-state',
            code_challenge: 'a'.repeat(43),
            code_challenge_method: 'S256'
        });
        for (const [key, value] of [
            ['response_type', 'token'],
            ['code_challenge_method', 'plain'],
            ['resource', 'https://elsewhere.example.com/mcp']
        ]) {
            const probe = new URLSearchParams(params);
            probe.set(key, value);
            const page = await send('GET', `/admin/mcp/authorize?${probe}`);
            assert.equal(page.status, 200, `${key}=${value} renders`);
            assert.equal(page.location, null, `${key}=${value} does not redirect`);
            assert.ok(!page.text.includes(REDIRECT_URI), `${key}=${value} does not link the client`);
        }
        const consent = await send('GET', `/admin/mcp/authorize?${params}`);
        for (const [section, levels] of [
            ['manage', ['none', 'observe', 'operate', 'administer']],
            ['mail', ['none', 'read', 'mail', 'full']]
        ] as const) {
            for (const level of levels) {
                assert.match(consent.text, new RegExp(`name="${section}" value="${level}"`), `${section} ${level} is offered`);
            }
        }
        assert.match(consent.text, /name="manage" value="observe"\s+checked/);
        assert.match(consent.text, /name="mail" value="none"\s+checked/);
        const denied = await send('POST', '/admin/mcp/authorize', {
            crumb: crumb(consent.text),
            client_id: clientId,
            redirect_uri: REDIRECT_URI,
            state: 'test-state',
            code_challenge: 'a'.repeat(43),
            decision: 'deny'
        });
        assert.equal(denied.status, 302);
        assert.match(denied.location || '', /error=access_denied/);
        assert.match(denied.location || '', /state=test-state/);
    } finally {
        await enableOAuth(false);
    }
});

test('an approval redeems into a token that works at /mcp with the read tools only', async () => {
    const set = await instance.cli(['password', '--password', ADMIN_PASSWORD]);
    assert.equal(set.status, 0, set.stderr);
    await enableOAuth(true);
    try {
        const clientId = await register('Redeem client');
        const { verifier, challenge } = pkce();
        const { send, crumb } = browser();
        const login = await send('GET', '/admin/login');
        const loggedIn = await send('POST', '/admin/login', { crumb: crumb(login.text), username: 'admin', password: ADMIN_PASSWORD, next: '/admin' });
        assert.equal(loggedIn.status, 302, 'the admin logged in');

        const params = new URLSearchParams({
            client_id: clientId,
            redirect_uri: REDIRECT_URI,
            response_type: 'code',
            state: 'redeem-state',
            code_challenge: challenge,
            code_challenge_method: 'S256',
            resource: `${instance.baseUrl}/mcp`
        });
        const consent = await send('GET', `/admin/mcp/authorize?${params}`);
        const approved = await send('POST', '/admin/mcp/authorize', {
            crumb: crumb(consent.text),
            client_id: clientId,
            redirect_uri: REDIRECT_URI,
            state: 'redeem-state',
            code_challenge: challenge,
            resource: `${instance.baseUrl}/mcp`,
            manage: 'none',
            mail: 'read',
            decision: 'approve'
        });
        assert.equal(approved.status, 302, approved.text.slice(0, 300));
        const location = new URL(approved.location as string);
        assert.equal(location.origin + location.pathname, REDIRECT_URI);
        const code = location.searchParams.get('code') as string;
        assert.ok(code);

        const redeemed = await json(
            'POST',
            '/mcp/oauth/token',
            {
                grant_type: 'authorization_code',
                code,
                client_id: clientId,
                redirect_uri: REDIRECT_URI,
                code_verifier: verifier,
                resource: `${instance.baseUrl}/mcp`
            },
            true
        );
        assert.equal(redeemed.status, 200, JSON.stringify(redeemed.body));
        assert.equal(redeemed.body.token_type, 'Bearer');
        assert.equal(redeemed.body.scope, 'mcp');
        assert.match(redeemed.headers.get('cache-control') || '', /no-store/);
        const token = redeemed.body.access_token as string;

        let id = 0;
        const rpc = (method: string, params: Json = {}) =>
            fetch(`${instance.baseUrl}/mcp`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${token}`,
                    'Content-Type': 'application/json',
                    Accept: 'application/json, text/event-stream',
                    'MCP-Protocol-Version': MODERN,
                    'Mcp-Method': method,
                    ...(params.name ? { 'Mcp-Name': params.name } : {})
                },
                body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN } } })
            }).then(async res => ({ status: res.status, body: (await res.json()) as Json }));

        const accounts = await rpc('tools/call', { name: 'list_accounts', arguments: {} });
        assert.ok(!accounts.body.result.isError, JSON.stringify(accounts.body).slice(0, 400));
        const names: string[] = (await rpc('tools/list')).body.result.tools.map((tool: { name: string }) => tool.name);
        assert.ok(names.includes('list_messages') && names.includes('search_messages'));
        for (const hidden of [
            'send_message',
            'delete_message',
            'update_message',
            'move_message',
            'create_draft',
            'get_settings',
            'list_tokens',
            'update_account'
        ]) {
            assert.ok(!names.includes(hidden), `${hidden} is hidden from a read-only mail credential`);
        }
        for (const [name, args] of [
            ['send_message', { account: 'redeem-flow-account' }],
            ['delete_message', { account: 'redeem-flow-account', message: 'AAAAAQAACnA' }],
            ['get_settings', {}]
        ] as const) {
            const refused = await rpc('tools/call', { name, arguments: args });
            assert.equal(refused.body.result.isError, true, name);
            assert.match(refused.body.result.content[0].text, /permission|scope|not found|unknown/i, name);
        }
        const rest = await fetch(`${instance.baseUrl}/v1/accounts`, { headers: { Authorization: `Bearer ${token}` } });
        await rest.arrayBuffer();
        assert.equal(rest.status, 403, 'not a REST credential');
    } finally {
        await enableOAuth(false);
    }
});

test('the unauthenticated OAuth endpoints are rate limited per IP', async () => {
    await enableOAuth(true);
    try {
        let refused: { status: number; body: Json; headers: Headers } | null = null;
        for (let i = 0; i < 25 && !refused; i++) {
            const res = await json('POST', '/mcp/oauth/register', { redirect_uris: ['https://claude.ai/cb'], client_name: `probe ${i}` });
            if (res.status === 429) {
                refused = res;
            }
        }
        assert.ok(refused, 'the per-IP registration budget runs out');
        assert.ok(refused.body.ttl > 0);
        assert.ok(Number(refused.headers.get('retry-after')) > 0);
    } finally {
        await enableOAuth(false);
    }
});
