// Access tokens minted through the admin form, then used over the REST API, ported from EmailEngine's
// pages-token-matrix e2e spec and rewritten on roles and accessible names. The form is checked by what it mints: every
// choice it offers gets a request the token must be allowed to make and the smallest step past the choice that it must
// be refused. scenarios/token-matrix.test.ts covers the same axes minted over the API. Requests are chosen to change
// nothing when allowed (a malformed payload, which is validated after authentication, an id that does not exist, or a
// read). The send safeguards send real mail through ImapKit. Needs a license: the REST API and the submit worker.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import type { Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { adminLogin, dialogOpened, openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';
import { waitForAccountState, waitForMessage } from '../src/fixtures/poll.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the REST API';

const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');
const BOUND = 'matrix-bound';
const OTHER = 'matrix-other';
const MAIL = 'matrix-mail';

// the form's labels for the permission actions and groups the probes use
const ACTION = { read: 'Read', write: 'Create and modify', send: 'Send email', destructive: 'Delete' } as const;
const GROUP = { template: 'Templates', diagnostics: 'Statistics and status', submit: 'Sending', account: 'Accounts' } as const;
const SCOPE = { api: 'API', smtp: 'SMTP', 'imap-proxy': 'IMAP Proxy' } as const;

// The template section: one probe per action, each harmless when allowed
const TEMPLATE_PROBES: Record<'read' | 'write' | 'destructive', [string, string, unknown?]> = {
    read: ['GET', '/v1/templates'],
    write: ['POST', '/v1/templates/template', {}],
    destructive: ['DELETE', '/v1/templates/template/no-such-template']
};

// API responses, read member by member
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

let imapkit: ImapKit;
let instance: Instance;
let browser: AdminBrowser;
let page: Page;
let ownAddress: string;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 1, userPattern: 'user{n}@example.com' });
    instance = await startInstance({ env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate } });
    for (const account of [BOUND, OTHER]) {
        const created = await instance.api('POST', '/v1/account', { account, name: account, email: `${account}@example.com` });
        assert.equal(created.status, 200, JSON.stringify(created.body));
    }
    ownAddress = imapkit.account(1).email;
    const mail = await instance.api('POST', '/v1/account', { account: MAIL, name: 'Matrix mail', ...imapkit.account(1) });
    assert.equal(mail.status, 200, JSON.stringify(mail.body));
    await waitForAccountState(instance, MAIL);
    const set = await instance.cli(['password', '--password', ADMIN_PASSWORD]);
    assert.equal(set.status, 0, set.stderr || set.stdout);
    browser = await openAdminBrowser(instance.baseUrl);
    page = await browser.page();
    await adminLogin(page, ADMIN_PASSWORD);
});

after(async () => {
    await browser?.close();
    await Promise.allSettled([instance?.stop(), imapkit?.stop()]);
});

interface MintOptions {
    label: string;
    scopes?: (keyof typeof SCOPE)[];
    account?: string;
    actions?: (keyof typeof ACTION)[];
    groups?: (keyof typeof GROUP)[];
    preset?: string;
    replyOnly?: boolean;
    sendLimit?: number;
    expires?: string;
    expiresAt?: string;
}

/** Fills the form as asked, mints, and returns the token the reveal dialog shows */
async function mint(options: MintOptions): Promise<string> {
    await page.goto('/admin/tokens/new');
    await page.getByRole('textbox', { name: 'Description' }).fill(`matrix ${options.label}`);
    if (options.scopes) {
        for (const [scope, name] of Object.entries(SCOPE)) {
            await page.getByRole('checkbox', { name, exact: true }).setChecked(options.scopes.includes(scope as keyof typeof SCOPE));
        }
    }
    if (options.account) {
        await page.getByRole('combobox', { name: 'Account (optional)' }).fill(options.account);
        await page.getByRole('option', { name: new RegExp(options.account) }).click();
    }
    if (options.actions || options.groups || options.preset) {
        await page.getByRole('checkbox', { name: 'Restrict what this token can do' }).check();
    }
    if (options.preset) {
        await page.getByRole('button', { name: options.preset }).click();
    }
    if (options.actions || options.groups) {
        for (const name of [...Object.values(ACTION), ...allGroups]) {
            await page.getByRole('checkbox', { name, exact: true }).setChecked(false);
        }
        for (const action of options.actions || []) {
            await page.getByRole('checkbox', { name: ACTION[action], exact: true }).check();
        }
        for (const group of options.groups || []) {
            await page.getByRole('checkbox', { name: GROUP[group], exact: true }).check();
        }
    }
    if (options.replyOnly) {
        await page.getByRole('checkbox', { name: 'Reply-only' }).check();
    }
    if (options.sendLimit) {
        await page.getByRole('checkbox', { name: 'Limit how much it can send' }).check();
        await page.getByRole('spinbutton', { name: 'Maximum number of messages' }).fill(String(options.sendLimit));
    }
    if (options.expires) {
        await page.getByRole('combobox', { name: 'Expires' }).selectOption({ label: options.expires });
    }
    if (options.expiresAt) {
        await page.getByRole('combobox', { name: 'Expires' }).selectOption({ label: 'Custom date' });
        await page.locator('input[type="date"]').fill(options.expiresAt);
    }
    await page.getByRole('button', { name: 'Create access token' }).click();
    const reveal = page.getByRole('dialog').filter({ hasText: /token/i });
    await dialogOpened(reveal, 15000);
    const token = await reveal.getByRole('textbox').first().inputValue();
    assert.match(token, /^[0-9a-f]{64}$/, 'the dialog shows the token');
    await reveal.getByRole('button', { name: 'Done' }).click();
    await page.waitForURL(url => url.pathname === '/admin/tokens');
    return token;
}

// every group box on the form, read once
let allGroups: string[] = [];

async function call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> {
    const res = await fetch(`${instance.baseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
}

function allowed(res: { status: number; body: Json }, label: string): void {
    assert.ok(![401, 403, 429].includes(res.status), `${label}: ${res.status} ${JSON.stringify(res.body)}`);
}

function refused(res: { status: number; body: Json }, label: string, message: string): void {
    assert.equal(res.status, 403, `${label}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.message, message, label);
}

test('the form offers every permission group, read once for the narrowing tests', { skip, timeout: 30000 }, async () => {
    await page.goto('/admin/tokens/new');
    await page.getByRole('checkbox', { name: 'Restrict what this token can do' }).check();
    const reach = page.getByRole('heading', { name: 'What it can reach' }).locator('xpath=following::*[@role="checkbox" or @type="checkbox"]');
    const actionNames = new Set<string>(Object.values(ACTION));
    allGroups = (await reach.evaluateAll(boxes => boxes.map(box => (box as HTMLInputElement).labels?.[0]?.textContent?.trim() || ''))).filter(
        name => name && !actionNames.has(name) && !/^(Reply-only|Limit how much it can send)$/.test(name)
    );
    for (const group of Object.values(GROUP)) {
        assert.ok(allGroups.includes(group), `the form offers ${group}`);
    }
    assert.deepEqual(browser.takeErrors(), []);
});

for (const action of ['read', 'write', 'destructive'] as const) {
    test(`"${ACTION[action]}" on Templates reaches that one action, and nothing beside it`, { skip, timeout: 60000 }, async () => {
        const token = await mint({ label: action, actions: [action], groups: ['template'] });
        for (const probe of ['read', 'write', 'destructive'] as const) {
            const [method, path, body] = TEMPLATE_PROBES[probe];
            const res = await call(token, method, path, body);
            if (probe === action) {
                allowed(res, `${probe} with ${action}`);
            } else {
                refused(res, `${probe} with ${action}`, 'Unauthorized permission');
            }
        }
        // the neighbouring sections on the same form
        refused(await call(token, 'GET', '/v1/settings'), 'settings', 'Unauthorized permission');
        refused(await call(token, 'GET', '/v1/stats'), 'diagnostics', 'Unauthorized permission');
        assert.deepEqual(browser.takeErrors(), []);
    });
}

test('"Send email" on Sending reaches the submit route, and reading mail stays out of reach', { skip, timeout: 60000 }, async () => {
    const token = await mint({ label: 'send', actions: ['send'], groups: ['submit'] });
    allowed(await call(token, 'POST', `/v1/account/${BOUND}/submit`, { to: 'not a list' }), 'submit');
    refused(await call(token, 'GET', `/v1/account/${BOUND}/messages?path=INBOX`), 'messages', 'Unauthorized permission');
    refused(await call(token, 'GET', '/v1/templates'), 'templates', 'Unauthorized permission');
});

test('two sections with one action: each section, and still only that action', { skip, timeout: 60000 }, async () => {
    const token = await mint({ label: 'read two', actions: ['read'], groups: ['template', 'diagnostics'] });
    allowed(await call(token, 'GET', '/v1/templates'), 'templates');
    allowed(await call(token, 'GET', '/v1/stats'), 'diagnostics');
    refused(await call(token, 'POST', '/v1/templates/template', {}), 'template write', 'Unauthorized permission');
    refused(await call(token, 'GET', '/v1/outbox'), 'outbox', 'Unauthorized permission');
});

test('the Read only preset mints a token that reads and does not change', { skip, timeout: 60000 }, async () => {
    const token = await mint({ label: 'preset', preset: 'Read only' });
    allowed(await call(token, 'GET', '/v1/accounts'), 'account list');
    refused(await call(token, 'POST', `/v1/account/${BOUND}/mailbox`, {}), 'folder create', 'Unauthorized permission');
    refused(await call(token, 'PUT', `/v1/account/${BOUND}/messages/delete`, {}), 'bulk delete', 'Unauthorized permission');
    refused(await call(token, 'POST', `/v1/account/${BOUND}/submit`, {}), 'send', 'Unauthorized permission');
});

test('scopes: API reaches the REST API, SMTP or IMAP proxy alone do not', { skip, timeout: 90000 }, async () => {
    allowed(await call(await mint({ label: 'api', scopes: ['api'] }), 'GET', '/v1/stats'), 'api scope');
    for (const scope of ['smtp', 'imap-proxy'] as const) {
        refused(await call(await mint({ label: scope, scopes: [scope] }), 'GET', '/v1/stats'), `${scope} scope`, 'Unauthorized scope');
    }
});

test('an account picked on the form: that account, no other, nothing instance-wide', { skip, timeout: 90000 }, async () => {
    const token = await mint({ label: 'bound', account: BOUND });
    allowed(await call(token, 'GET', `/v1/account/${BOUND}`), 'own account');
    refused(await call(token, 'GET', `/v1/account/${OTHER}`), 'another account', 'Unauthorized account');
    refused(await call(token, 'GET', '/v1/accounts'), 'account list', 'Unauthorized account');
    refused(await call(token, 'GET', '/v1/stats'), 'instance stats', 'Unauthorized account');
    // bound and narrowed together
    const reader = await mint({ label: 'bound reader', account: BOUND, actions: ['read'], groups: ['account'] });
    allowed(await call(reader, 'GET', `/v1/account/${BOUND}`), 'bound reader, own account');
    refused(await call(reader, 'GET', `/v1/account/${OTHER}`), 'bound reader, other account', 'Unauthorized account');
    refused(await call(reader, 'GET', `/v1/account/${BOUND}/mailboxes`), 'bound reader, folders', 'Unauthorized permission');
});

test('expiry: the date the form names is the date on the token', { skip, timeout: 90000 }, async () => {
    const tokenId = (token: string) => crypto.createHash('sha256').update(Buffer.from(token, 'hex')).digest('hex');
    const record = async (token: string) => (await instance.api('GET', `/v1/tokens/${tokenId(token)}`)).body as Json;

    const day = new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const custom = await record(await mint({ label: 'custom expiry', expiresAt: day }));
    assert.ok(custom.expires, JSON.stringify(custom));
    // the end of that day in UTC, the form says
    assert.ok(Math.abs(new Date(custom.expires).getTime() - new Date(`${day}T00:00:00Z`).getTime()) <= 48 * 3600 * 1000);

    const thirty = await record(await mint({ label: '30d expiry', expires: '30 days' }));
    const days = (new Date(thirty.expires).getTime() - Date.now()) / (24 * 3600 * 1000);
    assert.ok(days > 29 && days <= 30.01, `${days} days`);

    assert.ok(!(await record(await mint({ label: 'no expiry' }))).expires, 'Never is no expiry');
});

test('a send limit of one: one message, then 429, and reads still work', { skip, timeout: 90000 }, async () => {
    const token = await mint({ label: 'send limit', account: MAIL, sendLimit: 1 });
    const message = (n: number) => ({ to: [{ address: ownAddress }], subject: `matrix limit ${n}`, text: 'send limit' });
    // refused by validation: spends nothing
    assert.equal((await call(token, 'POST', `/v1/account/${MAIL}/submit`, { to: 'not a list' })).status, 400);
    const first = await call(token, 'POST', `/v1/account/${MAIL}/submit`, message(1));
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.ok(first.body.queueId);
    const second = await call(token, 'POST', `/v1/account/${MAIL}/submit`, message(2));
    assert.equal(second.status, 429, JSON.stringify(second.body));
    assert.equal(second.body.code, 'SendRateLimited');
    allowed(await call(token, 'GET', `/v1/account/${MAIL}`), 'a read');
});

test('reply-only: a reply goes out, a new message, a forward or an added recipient does not', { skip, timeout: 120000 }, async () => {
    await imapkit.deliver(
        ownAddress,
        'INBOX',
        `From: sender@example.com\r\nTo: ${ownAddress}\r\nSubject: Matrix reply target\r\nMessage-ID: <matrix-target@example.com>\r\n\r\nReply to me.\r\n`
    );
    const stored = await waitForMessage(instance, MAIL, 'INBOX', message => message.subject === 'Matrix reply target', 60000);
    const token = await mint({ label: 'reply only', account: MAIL, replyOnly: true });
    const submit = (body: unknown) => call(token, 'POST', `/v1/account/${MAIL}/submit`, body);
    const reply = { reference: { message: stored.id, action: 'reply' }, text: 'a reply' };
    const sent = await submit(reply);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    for (const [label, body] of Object.entries({
        'a new message': { to: [{ address: ownAddress }], subject: 'x', text: 'x' },
        'a forward': { ...reply, reference: { message: stored.id, action: 'forward' } },
        'a reply with a recipient': { ...reply, cc: [{ address: 'someone@example.com' }] }
    })) {
        const res = await submit(body);
        assert.equal(res.status, 403, `${label}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.code, 'ReplyOnly', label);
    }
});
