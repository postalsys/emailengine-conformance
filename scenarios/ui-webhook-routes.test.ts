// The webhook route form's code-free filter in a browser, ported from EmailEngine's pages-webhook-routes e2e spec and
// rewritten on roles and accessible names: condition rows added and removed, the "what to send" choice and a template
// example, the filter test asking the server and offering the tested body to the target URL, the saved route read back
// over the REST API and summarized on its page, the group that names the condition rows, a form error per section, a
// choice restored by the browser on Back or made before the page script started, and the deprecation notices a script
// route carries. Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import type { Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';

let instance: Instance;
let browser: AdminBrowser;

before(async () => {
    instance = await startInstance();
    browser = await openAdminBrowser(instance.baseUrl);
});

after(async () => {
    await browser?.close();
    await instance?.stop();
});

// every condition row is a group named "Condition n" by its position
const conditionRows = (page: Page) => page.getByRole('group', { name: /^Condition \d+$/ });
const row = (page: Page, n: number) => {
    const group = page.getByRole('group', { name: `Condition ${n + 1}`, exact: true });
    return {
        field: group.getByRole('combobox', { name: 'Field' }),
        test: group.getByRole('combobox', { name: 'Test' }),
        values: group.getByRole('textbox', { name: /^Values/ }),
        letterCase: group.getByRole('combobox', { name: 'Letter case' }),
        remove: group.getByRole('button', { name: 'Remove condition' })
    };
};

const SENT = 'The route sends this event. The receiver gets this body:';

async function runFilterTest(page: Page, payload?: unknown): Promise<string> {
    if (payload !== undefined) {
        await page.getByRole('textbox', { name: 'Event payload' }).fill(JSON.stringify(payload));
    }
    const verdict = page.getByText(/does not hold|The route sends this event\. The receiver gets this body:/);
    const before = (await verdict.count()) ? await verdict.textContent() : null;
    await page.getByRole('button', { name: 'Run test' }).click();
    // the answer replaces the previous one
    const deadline = Date.now() + 10000;
    for (;;) {
        const now = (await verdict.count()) ? await verdict.textContent() : null;
        if (now && now !== before) {
            return now;
        }
        assert.ok(Date.now() < deadline, `the filter test answered (still ${JSON.stringify(now)})`);
        await new Promise(resolve => setTimeout(resolve, 100));
    }
}

test('conditions and a template are built, tested and saved', { timeout: 60000 }, async () => {
    const page = await browser.page();
    await page.goto('/admin/webhooks/new');
    await page.getByRole('textbox', { name: 'Name' }).fill('UI conditions');
    await page.getByRole('textbox', { name: 'Target URL' }).fill('https://hooks.example.com/ui');
    await page.getByRole('group', { name: 'Events' }).getByRole('checkbox', { name: 'New email' }).check();

    // a new route starts with no condition rows
    await page.getByText('No conditions: every event that passes the filters above is sent.').waitFor();
    await page.getByRole('button', { name: 'Add condition' }).click();
    await row(page, 0).field.fill('data.from.address');
    await row(page, 0).test.selectOption({ label: 'ends with' });
    await row(page, 0).values.fill('@ops.example.com');
    await page.getByRole('button', { name: 'Add condition' }).click();
    await row(page, 1).field.fill('data.subject');
    await row(page, 1).test.selectOption({ label: 'contains' });
    await row(page, 1).values.fill('urgent\ncritical');
    await row(page, 1).letterCase.selectOption({ label: 'Must match' });

    // a valueless test hides its values; a third row added and removed again leaves no trace
    await page.getByRole('button', { name: 'Add condition' }).click();
    await row(page, 2).test.selectOption({ label: 'is not set' });
    assert.equal(await row(page, 2).values.isVisible(), false);
    await row(page, 2).remove.click();
    assert.equal(await conditionRows(page).count(), 2);

    await page.getByRole('radio', { name: 'Custom JSON body' }).check();
    const jsonBody = page.getByRole('textbox', { name: 'JSON body' });
    assert.ok(await jsonBody.isVisible());
    await page.getByRole('button', { name: 'Flat JSON', exact: true }).click();
    assert.equal(JSON.parse(await jsonBody.inputValue()).subject, '{{data.subject}}');

    // the filter test: the example event fails the first condition, then passes once edited
    await page.getByText('Test the filter with a sample event').click();
    assert.match(await runFilterTest(page), /condition 1 does not hold: data\.from\.address ends with "@ops\.example\.com"/);
    const payload = JSON.parse(await page.getByRole('textbox', { name: 'Event payload' }).inputValue());
    payload.data.from.address = 'alerts@ops.example.com';
    payload.data.subject = 'URGENT: disk';
    assert.match(await runFilterTest(page, payload), /condition 2 does not hold/);
    payload.data.subject = 'urgent: disk';
    assert.equal((await runFilterTest(page, payload)).trim(), SENT);
    const body = JSON.parse((await page.getByText(SENT).locator('xpath=following::pre[1]').textContent()) || '{}');
    assert.equal(body.event, 'messageNew');
    assert.equal(body.from, 'alerts@ops.example.com');
    assert.equal(body.subject, 'urgent: disk');

    // the tested body can be posted to the target, which needs a target URL first
    const send = page.getByRole('button', { name: 'Send this body to the target URL' });
    const target = page.getByRole('textbox', { name: 'Target URL' });
    await send.waitFor();
    await target.fill('');
    await send.click();
    await page.getByRole('status').filter({ hasText: 'Enter the target URL first.' }).waitFor();
    await target.fill('https://hooks.example.com/ui');
    // and a verdict that sends nothing withdraws the offer made for the previous body
    payload.data.subject = 'calm';
    assert.match(await runFilterTest(page, payload), /condition 2 does not hold/);
    await send.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: 'Create webhook route' }).click();
    await page.waitForURL(/\/admin\/webhooks\/webhook\/[^/]+$/);
    const id = page.url().split('/').pop() as string;

    // the page summarizes the conditions and the body
    await page.getByRole('listitem').filter({ hasText: 'data.from.address ends with @ops.example.com' }).waitFor();
    await page.getByRole('listitem').filter({ hasText: 'data.subject contains urgent or critical (case must match)' }).waitFor();
    await page.getByText('A custom JSON body:').waitFor();

    // stored as the API describes it
    const stored = await instance.api('GET', `/v1/webhookRoutes/webhookRoute/${id}`);
    assert.equal(stored.status, 200);
    const route = stored.body as { filter: { conditions: unknown; template: { messageId: string } } };
    assert.deepEqual(route.filter.conditions, [
        { field: 'data.from.address', op: 'endsWith', values: ['@ops.example.com'] },
        { field: 'data.subject', op: 'contains', values: ['urgent', 'critical'], caseSensitive: true }
    ]);
    assert.equal(route.filter.template.messageId, '{{data.id}}');

    // the edit form opens with the same rows and choice
    await page.goto(`/admin/webhooks/webhook/${id}/edit`);
    assert.equal(await conditionRows(page).count(), 2);
    assert.equal(await row(page, 1).field.inputValue(), 'data.subject');
    assert.equal(await page.getByRole('radio', { name: 'Custom JSON body' }).isChecked(), true);
    assert.deepEqual(browser.takeErrors(), []);
});

test('the condition rows sit in a group named Conditions', async () => {
    const page = await browser.page();
    await page.goto('/admin/webhooks/new');
    await page.getByRole('button', { name: 'Add condition' }).click();
    await row(page, 0).field.waitFor();
    assert.equal(await page.getByRole('group', { name: 'Conditions', exact: true }).getByRole('combobox', { name: 'Field' }).count(), 1);
    assert.deepEqual(browser.takeErrors(), []);
});

test('a choice made before the page script starts still shows its section', async () => {
    const page = await browser.page();
    // the form script starts once the editor script has loaded; holding that back opens the window in which a quick
    // click changes a radio with no listener attached yet
    let release = () => {};
    const held = new Promise<void>(resolve => (release = resolve));
    await page.route('**/static/js/ace/ace.js', async route => {
        await held;
        await route.continue();
    });
    await page.goto('/admin/webhooks/new', { waitUntil: 'commit' });
    await page.getByRole('radio', { name: 'Selected fields' }).check({ force: true });
    release();
    await page.waitForLoadState('load');
    await page.getByRole('textbox', { name: 'Payload fields' }).waitFor();
    assert.equal(await page.getByRole('textbox', { name: 'JSON body' }).isVisible(), false);
    await page.unroute('**/static/js/ace/ace.js');
    assert.deepEqual(browser.takeErrors(), []);
});

test('a choice the browser restores on Back shows its section', async () => {
    const page = await browser.page();
    await page.goto('/admin/webhooks/new');
    await page.getByRole('radio', { name: 'Custom JSON body' }).check();
    await page.goto('/admin/webhooks');
    await page.goBack();
    assert.equal(await page.getByRole('radio', { name: 'Custom JSON body' }).isChecked(), true);
    await page.getByRole('textbox', { name: 'JSON body' }).waitFor();
    assert.equal(await page.getByRole('textbox', { name: 'Payload fields' }).isVisible(), false);
    assert.deepEqual(browser.takeErrors(), []);
});

test('a broken condition and a broken template are both reported, and the values are kept', async () => {
    const page = await browser.page();
    await page.goto('/admin/webhooks/new');
    await page.getByRole('textbox', { name: 'Name' }).fill('UI broken');
    await page.getByRole('group', { name: 'Events' }).getByRole('checkbox', { name: 'New email' }).check();
    await page.getByRole('button', { name: 'Add condition' }).click();
    await row(page, 0).field.fill('data subject');
    await row(page, 0).values.fill('x');
    await page.getByRole('radio', { name: 'Custom JSON body' }).check();
    await page.getByRole('textbox', { name: 'JSON body' }).fill('{"a": "{{data.subject}"');
    await page.getByRole('button', { name: 'Create webhook route' }).click();
    await page.getByText('"data subject" is not a field path').waitFor();
    await page.getByText('This is not valid JSON').waitFor();
    assert.equal(await row(page, 0).field.inputValue(), 'data subject');
    assert.deepEqual(browser.takeErrors(), []);
});

test('a route with scripts is marked deprecated on the list, on its page and in its form', async () => {
    const created = await instance.api('POST', '/v1/webhookRoutes', {
        name: 'UI script route',
        targetUrl: 'https://hooks.example.com/script',
        enabled: false,
        content: { fn: 'return true;' }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = (created.body as { id: string }).id;
    const page = await browser.page();

    await page.goto('/admin/webhooks');
    await page.getByText('JavaScript filter or map functions.').waitFor();
    const scripted = page.getByRole('row').filter({ hasText: 'UI script route' });
    await scripted.getByText('Uses scripts').waitFor();
    // a code-free route carries no badge
    assert.equal(await page.getByRole('row').filter({ hasText: 'UI conditions' }).getByText('Uses scripts').count(), 0);

    await page.goto(`/admin/webhooks/webhook/${id}`);
    await page.getByText('This route runs JavaScript filter and map functions, which are deprecated.').waitFor();

    await page.goto(`/admin/webhooks/webhook/${id}/edit`);
    assert.equal(await page.getByRole('radio', { name: 'Scripts (deprecated)' }).isChecked(), true);
    await page.getByText('Scripts are deprecated and stop running after').waitFor();
    // switching to the event filter shows its section in place of the scripts
    await page.getByRole('radio', { name: 'Event filter' }).check({ force: true });
    await page.getByRole('group', { name: 'Events' }).waitFor();
    assert.equal(await page.getByText('Scripts are deprecated and stop running after').isVisible(), false);
    assert.deepEqual(browser.takeErrors(), []);
});
