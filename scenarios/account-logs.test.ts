// The stored log actions of the account page, ported from EmailEngine's account-logs-download integration test. The
// original seeded a log line into Redis; here the account logs for real: logging is switched on, a reconnect to
// ImapKit writes the IMAP traffic into the account's log, and logging is switched off again, which keeps the entries.
// The page offers Download and Clear only while entries are stored, whatever the logging switch says; the download
// carries them, and clearing them makes both entries inert again. Needs running workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the IMAP workers';

const ACCOUNT = 'stored-logs';

let imapkit: ImapKit;
let instance: Instance;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 1 });
    instance = await startInstance({ env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate } });
    const { user, password } = imapkit.user(1);
    const created = await instance.api('POST', '/v1/account', {
        account: ACCOUNT,
        name: 'Stored logs',
        email: `${user}@example.com`,
        imap: { host: imapkit.host, port: imapkit.imapPort, secure: false, auth: { user, pass: password } }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
});

after(async () => {
    await Promise.allSettled([instance?.stop(), imapkit?.stop()]);
});

const entryOf = (html: string, id: string) => (new RegExp(`<a[^>]*id="${id}"[^>]*>`).exec(html) || [])[0] || '';
const noteShown = (html: string) => {
    const note = (/<li[^>]*id="no-stored-logs"[^>]*>/.exec(html) || [])[0];
    assert.ok(note, 'the note is rendered in both states');
    return !/\bhidden\b/.test(note);
};

const assertInert = (html: string, why: string) => {
    for (const id of ['download-logs', 'flush-logs']) {
        const entry = entryOf(html, id);
        assert.ok(entry, `${id} is rendered ${why}`);
        assert.match(entry, /dropdown-disabled/, `${id} is disabled ${why}`);
        assert.match(entry, /aria-disabled="true"/, `${id} is marked disabled for assistive tech ${why}`);
        assert.doesNotMatch(entry, /href=/, `${id} is not clickable ${why}`);
    }
    assert.ok(noteShown(html), `the menu says why ${why}`);
};

async function page() {
    const res = await fetch(`${instance.baseUrl}/admin/accounts/${ACCOUNT}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    const crumb = /name="crumb"[^>]*value="([^"]+)"/.exec(html)?.[1] as string;
    const cookie = res.headers
        .getSetCookie()
        .map(value => value.split(';')[0])
        .join('; ');
    return { html, crumb, cookie };
}

const download = async () => (await fetch(`${instance.baseUrl}/admin/accounts/${ACCOUNT}/logs.txt`)).text();

test('a fresh account offers neither download nor clear', { skip }, async () => {
    assertInert((await page()).html, 'on an account that never logged anything');
});

test('stored entries enable both, even with logging switched off, and the download carries them', { skip, timeout: 90000 }, async () => {
    assert.equal((await instance.api('PUT', `/v1/account/${ACCOUNT}`, { logs: true })).status, 200);
    assert.equal((await instance.api('PUT', `/v1/account/${ACCOUNT}/reconnect`, { reconnect: true })).status, 200);
    const deadline = Date.now() + 60000;
    while (!/CAPABILITY|LOGIN|\* OK/.test(await download())) {
        assert.ok(Date.now() < deadline, 'the reconnect was logged within 60 s');
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.equal((await instance.api('PUT', `/v1/account/${ACCOUNT}`, { logs: false })).status, 200);

    const { html } = await page();
    assert.match(html, /id="toggle-logs"[^>]*>Enable logging</, 'logging is switched off');
    assert.doesNotMatch(entryOf(html, 'download-logs'), /dropdown-disabled/);
    assert.match(entryOf(html, 'download-logs'), new RegExp(`href="/admin/accounts/${ACCOUNT}/logs\\.txt"`));
    assert.doesNotMatch(entryOf(html, 'flush-logs'), /dropdown-disabled/);
    assert.ok(!noteShown(html), 'the note is hidden');
});

test('clearing the logs makes both entries inert again', { skip, timeout: 30000 }, async () => {
    // switching logging off reaches the IMAP worker asynchronously, so the reconnect session can still store a line
    // or two after the setting was saved: clear only once the stored log has stopped growing
    let previous = await download();
    for (;;) {
        await new Promise(resolve => setTimeout(resolve, 1500));
        const current = await download();
        if (current === previous) {
            break;
        }
        previous = current;
    }
    const { crumb, cookie } = await page();
    const flushed = await fetch(`${instance.baseUrl}/admin/accounts/${ACCOUNT}/logs-flush`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ crumb })
    });
    assert.equal(((await flushed.json()) as { success: boolean }).success, true);
    assertInert((await page()).html, 'once the stored entries are cleared');
});
