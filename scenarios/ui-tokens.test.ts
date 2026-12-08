// The access token form and listing in a browser, ported from EmailEngine's pages-tokens e2e spec and rewritten on roles
// and accessible names: the permission editor stays out of the way until switched on, says in words what its two axes
// add up to and refuses an empty choice; presets select exactly what they name; a restricted, account-bound or MCP token
// is labelled on the listing; the account picker searches, shows and clears; a restriction that contradicts a scope is
// warned about; MCP scopes are provisioned by access level with a tool count; the send safeguards follow what the token
// can send and reach the minted token; a token without a scope or a custom expiry without a date is refused. Needs a
// license: accounts are created and tokens used over the REST API.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import type { Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { adminLogin, dialogOpened, openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the REST API';

const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');
const PICKER = 'tokens-picker';
const BOUND = 'tokens-bound';

let instance: Instance;
let browser: AdminBrowser;
let page: Page;

before(async () => {
    if (skip) {
        return;
    }
    instance = await startInstance();
    for (const [account, name] of [
        [PICKER, 'Picker Account'],
        [BOUND, 'Token Binding']
    ]) {
        const created = await instance.api('POST', '/v1/account', { account, name, email: `${account}@example.com` });
        assert.equal(created.status, 200, JSON.stringify(created.body));
    }
    const set = await instance.cli(['password', '--password', ADMIN_PASSWORD]);
    assert.equal(set.status, 0, set.stderr || set.stdout);
    browser = await openAdminBrowser(instance.baseUrl);
    page = await browser.page();
    await adminLogin(page, ADMIN_PASSWORD);
});

after(async () => {
    await browser?.close();
    await instance?.stop();
});

const box = (name: string) => page.getByRole('checkbox', { name, exact: true });
const radio = (name: string) => page.getByRole('radio', { name, exact: true });
// The form puts every MCP level in one group named "Access level", so the email and the calendar sections both offer
// "Read-only" and "Full access" with nothing to tell them apart by role and name. Until each section is a named group
// (as on the MCP settings page), the email level is the first of the two in page order and the calendar level the last.
const mailLevel = (name: string) => radio(name).first();
const calendarLevel = (name: string) => radio(name).last();
const restrict = () => box('Restrict what this token can do');
const create = () => page.getByRole('button', { name: 'Create access token' }).click();
const ACTIONS = ['Read', 'Create and modify', 'Send email', 'Delete'];

async function openForm(query = ''): Promise<void> {
    await page.goto(`/admin/tokens/new${query}`);
    await page.getByRole('textbox', { name: 'Description' }).waitFor();
}

/** The scope boxes as an operator would leave them: only the ones named ticked */
async function scopes(...names: string[]): Promise<void> {
    await box('All scopes').uncheck();
    for (const name of ['API', 'SMTP', 'IMAP Proxy', 'Metrics', 'MCP management', 'MCP mail']) {
        await box(name).setChecked(names.includes(name));
    }
}

/** The section checkboxes under "What it can reach", with whether each is ticked and shown */
async function sections(): Promise<{ name: string; checked: boolean; visible: boolean }[]> {
    return page.getByRole('heading', { name: 'What it can reach' }).evaluate(heading => {
        const out: { name: string; checked: boolean; visible: boolean }[] = [];
        const boxes = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
        const end = Array.from(document.querySelectorAll('h6')).find(h => h.textContent?.trim() === 'Sending safeguards');
        for (const input of boxes) {
            const after = heading.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING;
            const before = !end || end.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_PRECEDING;
            if (after && before) {
                out.push({ name: input.labels?.[0]?.textContent?.trim() || '', checked: input.checked, visible: input.getClientRects().length > 0 });
            }
        }
        return out;
    });
}

/** The tool count line under the access level: "N of M MCP tools available" */
async function toolCount(): Promise<{ available: number; offered: number }> {
    const text =
        (await page
            .getByText(/\d+ of \d+ MCP tools available/)
            .first()
            .textContent()) || '';
    const match = /(\d+) of (\d+) MCP tools available/.exec(text)!;
    return { available: Number(match[1]), offered: Number(match[2]) };
}

/** Mints what the form holds and returns the token the reveal dialog shows */
async function mintShown(): Promise<string> {
    await create();
    const reveal = page.getByRole('dialog', { name: 'Your access token' });
    await dialogOpened(reveal, 15000);
    const field = reveal.getByRole('textbox', { name: 'Access token' });
    const token = await field.inputValue();
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.ok(await field.evaluate(el => el.scrollWidth <= el.clientWidth), 'the whole token fits its field');
    await reveal.getByRole('button', { name: 'Done' }).click();
    await page.waitForURL(url => url.pathname === '/admin/tokens');
    return token;
}

/** Submits what the form holds and returns the refusal the dialog shows */
async function refusal(): Promise<string> {
    await create();
    const dialog = page.getByRole('dialog', { name: 'Token not created' });
    await dialogOpened(dialog, 15000);
    const text = (await dialog.textContent()) || '';
    await dialog.getByRole('button', { name: 'Done' }).click();
    return text;
}

async function listingRow(description: string) {
    await page.goto(`/admin/tokens?query=${encodeURIComponent(description)}`);
    const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: description, exact: true }) });
    await row.waitFor();
    return row;
}

async function pickAccount(search: string, account: string): Promise<void> {
    await page.getByRole('combobox', { name: 'Account (optional)' }).fill(search);
    await page.getByRole('option', { name: new RegExp(account) }).click();
}

test('the permission editor stays out of the way until it is switched on', { skip, timeout: 30000 }, async () => {
    await openForm();
    assert.equal(await restrict().isChecked(), false);
    assert.equal(await box('Read').isVisible(), false, 'the actions are hidden');
    await restrict().check();
    for (const action of ACTIONS) {
        assert.equal(await box(action).isChecked(), true, `${action} starts ticked`);
    }
    const reach = await sections();
    // the count grows with EmailEngine's sections (calendar and contacts added two), so the rule is checked, not a number
    assert.ok(reach.length >= 20, `the sections are listed: ${reach.length}`);
    assert.deepEqual(
        reach.filter(section => !section.checked).map(section => section.name),
        [],
        'every section starts ticked'
    );
    // the admin group is shown as refused rather than left out
    await page.getByText('never available to a restricted token').waitFor();
    await restrict().uncheck();
    assert.equal(await box('Read').isVisible(), false);
    assert.deepEqual(browser.takeErrors(), []);
});

test('the editor says in words what the two axes add up to, and a preset selects exactly what it names', { skip, timeout: 30000 }, async () => {
    await openForm();
    await restrict().check();
    await page.getByRole('button', { name: 'Read only' }).click();
    const outcome = page.getByText(/This token can read in/).first();
    await outcome.waitFor();
    const said = (await outcome.locator('xpath=..').textContent()) || '';
    assert.match(said, /Messages/);
    assert.match(said, /It cannot/);
    assert.match(said, /delete/);
    assert.equal(await box('Read').isChecked(), true);
    for (const action of ['Create and modify', 'Delete', 'Send email']) {
        assert.equal(await box(action).isChecked(), false, `Read only leaves ${action} off`);
    }
    await page.getByRole('button', { name: 'Send only' }).click();
    assert.equal(await box('Send email').isChecked(), true);
    assert.equal(await box('Sending').isChecked(), true);
    assert.equal(await box('Messages').isChecked(), false);

    for (const action of ACTIONS) {
        await box(action).uncheck();
    }
    await page.getByText('would not be able to do anything').waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('a token minted with a restriction is labelled on the listing', { skip, timeout: 60000 }, async () => {
    const description = `restricted ${Date.now()}`;
    await openForm();
    await page.getByRole('textbox', { name: 'Description' }).fill(description);
    await restrict().check();
    await page.getByRole('button', { name: 'Read only' }).click();
    for (const section of ['Accounts', 'Sending queue', 'Statistics and status']) {
        await box(section).uncheck();
    }
    await mintShown();
    const row = await listingRow(description);
    const text = (await row.textContent()) || '';
    for (const expected of ['Restricted', 'All accounts', 'Can read in', 'Messages', 'Folders']) {
        assert.ok(text.includes(expected), `the row says ${expected}`);
    }
    assert.deepEqual(browser.takeErrors(), []);
});

test('the account picker searches, shows what was picked, clears, and preselects from the address', { skip, timeout: 60000 }, async () => {
    await openForm();
    const search = page.getByRole('combobox', { name: 'Account (optional)' });
    await search.fill(`${PICKER}@example.com`);
    const option = page.getByRole('option', { name: new RegExp(PICKER) });
    await option.waitFor();
    assert.match((await option.textContent()) || '', /Picker Account/);
    await option.click();
    await page.getByText('Picker Account').first().waitFor();
    assert.equal(await search.isVisible(), false, 'the search box gives way to the picked account');
    await page.getByRole('button', { name: 'Clear the selected account' }).click();
    await search.waitFor();
    assert.equal(await search.inputValue(), '');
    await search.fill('no-account-matches-this-string');
    await page.getByText('No account matches that.').waitFor();

    await openForm(`?account=${PICKER}`);
    await page.getByRole('button', { name: 'Clear the selected account' }).waitFor();
    await page.getByText('Picker Account').first().waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('a token bound on the form reaches its account, and stops authenticating when the account goes', { skip, timeout: 60000 }, async () => {
    const description = `bound ${Date.now()}`;
    await openForm();
    await page.getByRole('textbox', { name: 'Description' }).fill(description);
    await pickAccount('Token Binding', BOUND);
    const token = await mintShown();
    // back on the listing of that account's tokens
    assert.equal(new URL(page.url()).searchParams.get('account'), BOUND);
    await page.getByRole('link', { name: description, exact: true }).waitFor();
    assert.match((await (await listingRow(description)).textContent()) || '', new RegExp(BOUND));

    const read = () => fetch(`${instance.baseUrl}/v1/account/${BOUND}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal((await read()).status, 200);
    assert.equal((await instance.api('DELETE', `/v1/account/${BOUND}`)).status, 200);
    assert.equal((await read()).status, 401, 'a token bound to a deleted account no longer authenticates');
    assert.deepEqual(browser.takeErrors(), []);
});

test('an account deleted after it was picked is refused, and named', { skip, timeout: 30000 }, async () => {
    const vanishing = 'tokens-vanishing';
    assert.equal((await instance.api('POST', '/v1/account', { account: vanishing, name: 'Vanishing', email: 'vanishing@example.com' })).status, 200);
    await openForm();
    await page.getByRole('textbox', { name: 'Description' }).fill(`vanished account ${Date.now()}`);
    await pickAccount('Vanishing', vanishing);
    assert.equal((await instance.api('DELETE', `/v1/account/${vanishing}`)).status, 200);
    assert.match(await refusal(), new RegExp(vanishing));
    assert.deepEqual(browser.takeErrors(), []);
});

test('a restriction that contradicts one of the scopes is warned about', { skip, timeout: 30000 }, async () => {
    await openForm();
    await scopes('API', 'SMTP');
    await restrict().check();
    const warning = page.getByText(/send over SMTP/);
    assert.equal(await warning.isVisible(), false);
    await page.getByRole('button', { name: 'Read only' }).click();
    await warning.waitFor();
    await box('Send email').check();
    await box('Sending').check();
    await warning.waitFor({ state: 'hidden' });
});

test('the access editor names the scopes it affects, and leaves with the API scope', { skip, timeout: 30000 }, async () => {
    await openForm();
    assert.equal(await box('API').isChecked(), true);
    assert.equal(await box('All scopes').isChecked(), false);
    const applies = () =>
        page
            .getByText(/^Applies to /)
            .first()
            .textContent();
    assert.equal(await applies(), 'Applies to REST API requests.');
    await box('All scopes').check();
    assert.match((await applies()) || '', /REST API requests and MCP tool calls/);
    await scopes('SMTP');
    assert.equal(await page.getByRole('heading', { name: 'Access level' }).isVisible(), false);
    await box('API').check();
    await page.getByRole('heading', { name: 'Access level' }).waitFor();
    assert.equal(await applies(), 'Applies to REST API requests.');
});

test('an MCP mail token is provisioned by access level, with a tool count', { skip, timeout: 30000 }, async () => {
    await openForm();
    await scopes('MCP mail');
    assert.equal(
        await page
            .getByText(/^Applies to /)
            .first()
            .textContent(),
        'Applies to MCP tool calls.'
    );
    assert.equal(await mailLevel('Read-only').isChecked(), true);
    assert.equal(await radio('Observe').isVisible(), false, 'no management level without that scope');
    assert.equal(await box('Read').isVisible(), false, 'no API matrix');
    await page.getByText('Email access (Read-only)').waitFor();
    const readOnly = await toolCount();
    // the MCP mail scope covers calendars, contacts and tasks too: only both at Full access reach every tool
    await mailLevel('Full access').check();
    await calendarLevel('Full access').check();
    await page.getByText(/(\d+) of \1 MCP tools available/).waitFor();
    assert.notDeepEqual(await toolCount(), readOnly);
    assert.deepEqual(browser.takeErrors(), []);
});

test('a management token has its own level, with the mail tools out of reach until mail is added', { skip, timeout: 30000 }, async () => {
    await openForm();
    await scopes('MCP management');
    assert.equal(await radio('Observe').isChecked(), true);
    assert.equal(await radio('Read-only').filter({ visible: true }).count(), 0, 'no mail or calendar level without the mail scope');
    await page.getByText('Instance management (Observe)').waitFor();
    await page.getByText('Show tool names').first().click();
    await page.getByText('get_instance_stats').first().waitFor();
    assert.equal(await page.getByText('list_messages').count(), 0);
    await box('MCP mail').check();
    await page.getByText('Email access (Read-only)').waitFor();
    await page.getByText('list_messages').first().waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('binding a token to an account takes the instance-wide tools out of the count', { skip, timeout: 30000 }, async () => {
    await openForm();
    await scopes('MCP mail');
    const unbound = await toolCount();
    await pickAccount(PICKER, PICKER);
    await page.getByText('the instance-wide tools are not offered').waitFor();
    const bound = await toolCount();
    assert.ok(bound.available < unbound.available && bound.offered < unbound.offered, JSON.stringify({ bound, unbound }));
    await page.getByRole('button', { name: 'Clear the selected account' }).click();
    await page.getByText(`${unbound.available} of ${unbound.offered} MCP tools available`).waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('the custom level lists only the sections MCP can reach', { skip, timeout: 30000 }, async () => {
    await openForm();
    await scopes('MCP mail');
    await box('Custom permissions').check();
    await box('Read').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Read only' }).isVisible(), false, 'no presets');
    const reach = new Map((await sections()).map(section => [section.name, section]));
    assert.equal(reach.get('Messages')?.visible, true);
    for (const unreachable of ['Webhook routes', 'SMTP gateways', 'Instance settings', 'Statistics and status']) {
        assert.equal(reach.get(unreachable)?.visible, false, `${unreachable} is not offered`);
    }
    assert.equal(await box('Read').isChecked(), true);
    assert.equal(await box('Delete').isChecked(), false);
    for (const section of ['Accounts', 'Folders', 'Sending queue', 'Templates']) {
        await box(section).uncheck();
    }
    await page
        .getByText(/MCP tools available/)
        .first()
        .waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('an MCP token minted at a named level is listed with it', { skip, timeout: 60000 }, async () => {
    const description = `mcp level ${Date.now()}`;
    await openForm();
    await page.getByRole('textbox', { name: 'Description' }).fill(description);
    await scopes('MCP mail');
    await radio('Mail agent').check();
    await mintShown();
    const text = (await (await listingRow(description)).textContent()) || '';
    assert.match(text, /MCP mail/);
    assert.match(text, /Email access: Mail agent/);
});

test('a token without a scope, or with nothing it may do, is refused rather than minted', { skip, timeout: 60000 }, async () => {
    await openForm();
    await page.getByRole('textbox', { name: 'Description' }).fill(`no scope ${Date.now()}`);
    await scopes();
    assert.match(await refusal(), /Select at least one scope/);

    await openForm();
    await page.getByRole('textbox', { name: 'Description' }).fill(`empty axes ${Date.now()}`);
    await restrict().check();
    for (const action of ACTIONS) {
        await box(action).uncheck();
    }
    assert.match(await refusal(), /Select at least one action/);
    await page.getByText('would not be able to do anything').waitFor();
});

test('the send safeguards follow what the token can send, and reach the minted token', { skip, timeout: 60000 }, async () => {
    const description = `send safeguards ${Date.now()}`;
    await openForm();
    const replyOnly = box('Reply-only');
    const max = page.getByRole('spinbutton', { name: 'Maximum number of messages' });
    await replyOnly.waitFor();
    assert.equal(await max.isVisible(), false, 'the limit fields wait for their box');
    // a token that cannot send is offered no send safeguards
    await restrict().check();
    await page.getByRole('button', { name: 'Read only' }).click();
    await replyOnly.waitFor({ state: 'hidden' });
    await restrict().uncheck();
    await replyOnly.waitFor();
    // the SMTP scope lets a client choose its own recipients, so reply-only cannot apply
    await box('SMTP').check();
    assert.equal(await replyOnly.isDisabled(), true);
    await page.getByText(/Not available with the SMTP scope/).waitFor();
    await box('SMTP').uncheck();
    assert.equal(await replyOnly.isEnabled(), true);

    await replyOnly.check();
    await box('Limit how much it can send').check();
    assert.equal(await max.inputValue(), '20');
    assert.equal(await page.getByRole('combobox', { name: 'Time window' }).inputValue(), '3600');
    await max.fill('5');
    await page.getByRole('combobox', { name: 'Expires' }).selectOption({ label: '30 days' });
    await page.getByRole('textbox', { name: 'Description' }).fill(description);
    const token = await mintShown();

    const row = await listingRow(description);
    const listed = (await row.textContent()) || '';
    assert.match(listed, /Replies only; at most 5 messages per hour/);
    assert.match(listed, /Expires/);
    await row.getByRole('link', { name: description, exact: true }).click();
    await page.waitForURL(/\/admin\/tokens\/token\/[0-9a-f]{64}$/);
    await page
        .getByText(/5 messages per hour/)
        .first()
        .waitFor();
    await page
        .getByText(/Can only send replies/)
        .first()
        .waitFor();
    await page.getByText('Webhook routes created by this token').waitFor();

    const res = await fetch(`${instance.baseUrl}/v1/account/no-such-account/submit`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: [{ address: 'someone@example.com' }], subject: 'x', text: 'x' })
    });
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { code: string }).code, 'ReplyOnly');
    assert.deepEqual(browser.takeErrors(), []);
});

test('a custom expiry needs a date', { skip, timeout: 30000 }, async () => {
    await openForm();
    await page.getByRole('textbox', { name: 'Description' }).fill(`expiry ${Date.now()}`);
    const date = page.locator('input[type="date"]');
    assert.equal(await date.isVisible(), false);
    await page.getByRole('combobox', { name: 'Expires' }).selectOption({ label: 'Custom date' });
    await date.waitFor();
    assert.match(await refusal(), /Choose the date the token should expire on/);
});
