// The MCP consent prompt (/admin/mcp/authorize) and the MCP config page's token generator in a browser, ported from
// EmailEngine's pages-mcp e2e spec and rewritten on roles and accessible names. The consent prompt is the one MCP surface
// a person reaches from outside the admin app, so its starting position is what an operator who reads nothing else
// approves: management at Observe, mail declined (or the reverse for a client asking for the mail scope). The tool count
// follows both sections; approving sends the client a code and declining everything does not; the generator mints a
// token whose scopes and grants are the sections chosen, with the send safeguards it offers; a signed-out admin is told
// why the sign-in stands before the prompt. Needs a license: the generator and the checks use the REST API.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import type { Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { adminLogin, openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';
import { waitUntil } from '../src/fixtures/poll.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the REST API';

const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');
const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';
// a PKCE challenge of the right shape; the code is never exchanged here
const CODE_CHALLENGE = 'a'.repeat(43);
// an account to limit a client to; it never needs to connect
const LIMITED = 'mcp-limited';

// token listings, read member by member
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

let instance: Instance;
let browser: AdminBrowser;
let page: Page;
let clientId: string;

before(async () => {
    if (skip) {
        return;
    }
    instance = await startInstance({ settings: { mcpEnabled: true, mcpOAuthEnabled: true } });
    const settings = await instance.api('POST', '/v1/settings', { serviceUrl: instance.baseUrl });
    assert.equal(settings.status, 200, JSON.stringify(settings.body));
    const account = await instance.api('POST', '/v1/account', {
        account: LIMITED,
        name: 'Limited',
        email: 'limited@example.com',
        imap: { host: '127.0.0.1', port: 1, secure: false, auth: { user: 'limited', pass: 'x' } },
        smtp: false
    });
    assert.equal(account.status, 200, JSON.stringify(account.body));
    const set = await instance.cli(['password', '--password', ADMIN_PASSWORD]);
    assert.equal(set.status, 0, set.stderr || set.stdout);

    const registration = await fetch(`${instance.baseUrl}/mcp/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [REDIRECT_URI], client_name: 'Conformance consent client' })
    });
    assert.equal(registration.status, 201);
    clientId = ((await registration.json()) as Json).client_id;

    browser = await openAdminBrowser(instance.baseUrl);
    page = await browser.page();
    await adminLogin(page, ADMIN_PASSWORD);
});

after(async () => {
    await browser?.close();
    await instance?.stop();
});

const authorizeUrl = (extra: Record<string, string> = {}) =>
    `/admin/mcp/authorize?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        state: 'conformance-state',
        code_challenge: CODE_CHALLENGE,
        code_challenge_method: 'S256',
        ...extra
    })}`;

const radio = (group: string, name: string) => page.getByRole('group', { name: group }).getByRole('radio', { name, exact: true });
const manage = (name: string) => radio('Instance management', name);
const mail = (name: string) => radio('Email access', name);
const calendar = (name: string) => radio('Calendars, contacts and tasks', name);

/** "N of M MCP tools available", read off the count; null when it says there are none */
async function toolCount(): Promise<{ available: number; offered: number; text: string } | null> {
    const text =
        (await page
            .getByText(/MCP tools available/)
            .first()
            .textContent()) || '';
    const match = /(\d+) of (\d+) MCP tools available/.exec(text);
    return match ? { available: Number(match[1]), offered: Number(match[2]), text } : null;
}

/** The count once it has settled on something other than the value it showed before */
async function toolCountChange(previous: number): Promise<{ available: number; offered: number }> {
    for (let attempt = 0; attempt < 50; attempt++) {
        const count = await toolCount();
        if (count && count.available !== previous) {
            return count;
        }
        await page.waitForTimeout(100);
    }
    throw new Error(`the tool count stayed at ${previous}`);
}

async function mintedToken(description: string): Promise<Json> {
    const listing = await instance.api('GET', `/v1/tokens?query=${encodeURIComponent(description)}`);
    assert.equal(listing.status, 200);
    const minted = (listing.body as Json).tokens.find((entry: Json) => entry.description === `MCP: ${description}`);
    assert.ok(minted, `a token described "MCP: ${description}"`);
    return minted;
}

test('the consent prompt starts with management at Observe and mail declined', { skip, timeout: 60000 }, async () => {
    await page.goto(authorizeUrl());
    await page.getByRole('heading', { name: 'An MCP client wants to connect' }).waitFor();
    // the verified return address leads; the name the client gave itself is marked unverified
    await page.getByText('https://claude.ai', { exact: true }).waitFor();
    await page.getByText('Conformance consent client').waitFor();
    await page.getByText('Unverified').waitFor();
    assert.equal(await manage('Observe').isChecked(), true);
    assert.equal(await mail('No mail access').isChecked(), true);
    // one grant sentence per section with access, and only that one
    const sentence = (section: string) => page.getByText(`Through the ${section} tools the client will be able to`).filter({ visible: true });
    await sentence('management').waitFor();
    assert.equal(await sentence('management').count(), 1, 'one management sentence');
    assert.equal(await sentence('mail').count(), 0, 'no mail sentence');

    const observeOnly = (await toolCount())!;
    assert.ok(observeOnly.available > 0 && observeOnly.available < observeOnly.offered);
    await page.getByText('Show tool names').click();
    await page.getByText('get_instance_stats').first().waitFor();
    assert.equal(await page.getByText('list_messages').count(), 0, 'no mail tool without mail access');

    // a mail level brings its sentence and the mail tools in
    await mail('Read-only').check();
    await sentence('mail').waitFor();
    assert.equal(await sentence('mail').count(), 1, 'one mail sentence');
    const withMail = await toolCountChange(observeOnly.available);
    assert.ok(withMail.available > observeOnly.available && withMail.offered > observeOnly.offered);
    await page.getByText('list_messages').first().waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('a client asking for the mail scope starts with mail on and no management', { skip, timeout: 30000 }, async () => {
    await page.goto(authorizeUrl({ scope: 'mcp' }));
    assert.equal(await mail('Read-only').isChecked(), true);
    assert.equal(await manage('No management access').isChecked(), true);
});

test('approving sends the client a code, and declining everything does not', { skip, timeout: 60000 }, async () => {
    // Approving answers with a redirect to the client's callback, which is a real site. The prompt's own POST is
    // intercepted instead: EmailEngine's answer is fetched without following it, the redirect target is recorded, and
    // the browser gets an empty 204, which keeps it on the prompt. (A route on the callback itself would not do: a route
    // does not apply to the request a redirect leads to, so the browser would reach the real callback.)
    let callback: URL | undefined;
    const isPrompt = (url: URL) => url.pathname === '/admin/mcp/authorize';
    await page.route(isPrompt, async route => {
        if (route.request().method() !== 'POST') {
            return route.continue();
        }
        const response = await route.fetch({ maxRedirects: 0 });
        const location = response.headers().location || '';
        if (location.startsWith(REDIRECT_URI)) {
            callback = new URL(location);
            return route.fulfill({ status: 204, body: '' });
        }
        return route.fulfill({ response });
    });
    try {
        await page.goto(authorizeUrl());
        await manage('No management access').check();
        await page.getByRole('button', { name: 'Approve' }).click();
        await page.getByText('Choose at least one kind of access').waitFor();
        assert.equal(callback, undefined, 'nothing is sent to the client');
        // the count says there is nothing, rather than "0 of 0"
        await page.getByText('No MCP tools available').waitFor();

        await manage('Operate').check();
        await mail('Read-only').check();
        await page.getByRole('button', { name: 'Approve' }).click();
        await waitUntil(() => callback, 'the redirect to the client', 15000);
        assert.match(callback!.searchParams.get('code') || '', /^[A-Za-z0-9_-]{20,}$/);
        assert.equal(callback!.searchParams.get('state'), 'conformance-state');
        assert.equal(callback!.searchParams.get('iss'), instance.baseUrl);
    } finally {
        await page.unroute(isPrompt);
    }
    assert.deepEqual(browser.takeErrors(), []);
});

test('the send safeguards are offered beside a mail level that can send', { skip, timeout: 30000 }, async () => {
    await page.goto(authorizeUrl());
    const replyOnly = page.getByRole('checkbox', { name: 'Reply-only' });
    assert.equal(await replyOnly.isVisible(), false);
    await mail('Read-only').check();
    assert.equal(await replyOnly.isVisible(), false);
    // drafts only saves drafts and sends nothing
    await mail('Drafts only').check();
    await page.getByText('cannot send email').filter({ visible: true }).waitFor();
    assert.equal(await replyOnly.isVisible(), false);
    await mail('Mail agent').check();
    await replyOnly.waitFor();
    assert.equal(await replyOnly.isChecked(), false);
    const limit = page.getByRole('checkbox', { name: 'Limit how much it can send' });
    assert.equal(await limit.isChecked(), false);
    await limit.check();
    assert.equal(await page.getByRole('spinbutton').filter({ visible: true }).inputValue(), '20', 'the limit starts at 20 messages');
    assert.deepEqual(browser.takeErrors(), []);
});

/** The generator on the MCP config page */
async function openGenerator(): Promise<void> {
    await page.goto('/admin/config/mcp');
    await page.getByRole('tab', { name: 'Connect an agent' }).click();
    await manage('Observe').waitFor();
}

test('the generator counts the tools the chosen sections leave', { skip, timeout: 60000 }, async () => {
    await openGenerator();
    const observe = (await toolCount())!;
    assert.ok(observe.available > 0 && observe.available < observe.offered);
    await mail('Read-only').check();
    const withMail = await toolCountChange(observe.available);
    assert.ok(withMail.available > observe.available);
    // the widest choice of both sections leaves out nothing the page offers
    await manage('Administer').check();
    await mail('Full access').check();
    await calendar('Full access').check();
    const everything = await toolCountChange(withMail.available);
    assert.equal(everything.available, everything.offered);
    // limiting the client to one account takes the instance-wide tools away
    await page.getByRole('combobox', { name: 'Limit to one account' }).fill(LIMITED);
    await page.getByRole('option', { name: new RegExp(LIMITED) }).click();
    await page.getByText('the instance-wide tools are not offered').waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('the generator mints a token for the sections chosen, with the client setups', { skip, timeout: 60000 }, async () => {
    await openGenerator();
    assert.equal(await manage('Observe').isChecked(), true);
    assert.equal(await mail('No mail access').isChecked(), true);
    const description = `generator ${Date.now()}`;
    await page.getByRole('textbox', { name: 'What is this token for?' }).fill(description);
    await mail('Read-only').check();
    await manage('Operate').check();
    await page.getByRole('button', { name: 'Generate connection command' }).click();

    const command = page.getByText(/claude mcp add --transport http emailengine/).first();
    await command.waitFor({ timeout: 15000 });
    const token = /Bearer ([0-9a-f]{64})/.exec((await command.textContent()) || '')?.[1];
    assert.ok(token, 'the command carries the minted token');
    // a second press mints another token, and the button says so
    await page.getByRole('button', { name: 'Generate another token' }).waitFor();
    // the manual setup shows a placeholder, never a real token
    assert.ok(await page.getByText(/Bearer <access token>/).count(), 'the manual setup uses a placeholder');

    const minted = await mintedToken(description);
    assert.deepEqual(minted.scopes, ['mcp-manage', 'mcp']);
    const grants = minted.permissions.grants as { action: string; group: string }[];
    assert.ok(
        grants.some(grant => grant.action === 'write' && grant.group === 'settings'),
        'Operate writes settings'
    );
    assert.ok(
        grants.some(grant => grant.action === 'read' && grant.group === 'message'),
        'Read-only reads messages'
    );
    assert.ok(!grants.some(grant => grant.action === 'write' && grant.group === 'message'), 'and writes none');
    assert.deepEqual(browser.takeErrors(), []);
});

test('the generator mints the send safeguards it offers', { skip, timeout: 60000 }, async () => {
    await openGenerator();
    const replyOnly = page.getByRole('checkbox', { name: 'Reply-only' });
    assert.equal(await replyOnly.isVisible(), false);
    await mail('Mail agent').check();
    await replyOnly.check();
    await page.getByRole('checkbox', { name: 'Limit how much it can send' }).check();
    await page.getByRole('combobox', { name: /window|per/i }).selectOption('86400');
    const description = `generator safeguards ${Date.now()}`;
    await page.getByRole('textbox', { name: 'What is this token for?' }).fill(description);
    await page.getByRole('button', { name: 'Generate connection command' }).click();
    await page.getByRole('button', { name: 'Generate another token' }).waitFor({ timeout: 15000 });

    const minted = await mintedToken(description);
    assert.equal(minted.restrictions.replyOnly, true);
    assert.deepEqual(minted.restrictions.sendRateLimit, { maxMessages: 20, timeWindow: 86400 });
    assert.deepEqual(browser.takeErrors(), []);
});

test('a signed-out admin is told why the sign-in stands before the consent prompt', { skip, timeout: 30000 }, async () => {
    const signedOut = await browser.page();
    const next = authorizeUrl();
    await signedOut.goto(`/admin/login?next=${encodeURIComponent(next)}`);
    await signedOut.getByText('Sign in to continue authorizing an MCP client').waitFor();
    await signedOut.goto(`/admin/login?next=${encodeURIComponent('/admin/accounts')}`);
    await signedOut.getByRole('button', { name: /^(sign in|log in)$/i }).waitFor();
    assert.equal(await signedOut.getByText('Sign in to continue authorizing an MCP client').count(), 0);
});
