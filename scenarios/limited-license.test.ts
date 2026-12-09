// A limited license (the Developer plan) enforces its limits: the license reports its tier and limits,
// a new account beyond the account cap is refused with EAccountLimit while an existing one can still be
// saved, every worker pool runs one worker, error reporting is locked on, and the admin UI carries the
// Developer plan notice. Needs a CI license of the developer tier from postalsys.com, so a run without
// a token skips it.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) of the developer tier';

const ACCOUNT_CAP = 5;

let instance: Instance;

before(async () => {
    if (skip) {
        return;
    }
    instance = await startInstance({ licenseTier: 'developer' });
});

after(async () => {
    await instance?.stop();
});

const adminPage = async (path: string) => {
    const res = await fetch(instance.baseUrl + path);
    assert.equal(res.status, 200, path);
    return res.text();
};

// a send-only account that never connects anywhere
const account = (id: string) => ({ account: id, name: `Account ${id}`, email: `${id}@example.com`, smtp: { host: '127.0.0.1', port: 9, secure: false } });

interface LicenseInfo {
    active: boolean;
    details: { tier?: string; limits?: Record<string, unknown> };
}

test('the license reports the Developer plan and its limits', { skip }, async () => {
    const res = await instance.api('GET', '/v1/license');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const license = res.body as LicenseInfo;
    assert.equal(license.active, true);
    assert.equal(license.details.tier, 'developer');
    assert.deepEqual(license.details.limits, { accounts: ACCOUNT_CAP, singleWorkers: true, forceSentry: true, forceBeacon: true, notice: true });
});

test('a new account beyond the cap is refused, and an existing one can still be saved', { skip }, async () => {
    for (let i = 1; i <= ACCOUNT_CAP; i++) {
        const created = await instance.api('POST', '/v1/account', account(`capped${i}`));
        assert.equal(created.status, 200, JSON.stringify(created.body));
    }

    const refused = await instance.api('POST', '/v1/account', account('over'));
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    const body = refused.body as { code: string; message: string; upgradeUrl: string };
    assert.equal(body.code, 'EAccountLimit');
    assert.match(body.message, new RegExp(`allows ${ACCOUNT_CAP} accounts`));
    assert.match(body.upgradeUrl, /^https:\/\//);
    assert.ok(body.message.includes(body.upgradeUrl), 'the message names the upgrade link');

    const resaved = await instance.api('POST', '/v1/account', Object.assign(account('capped1'), { name: 'Renamed' }));
    assert.equal(resaved.status, 200, JSON.stringify(resaved.body));
    assert.equal((resaved.body as { state: string }).state, 'existing');

    const listed = await instance.api('GET', '/v1/accounts');
    assert.equal((listed.body as { total: number }).total, ACCOUNT_CAP, 'the refused account was not created');
});

test('every worker pool runs one worker, and the Workers page says the license limits it', { skip }, async () => {
    const page = await adminPage('/admin/internals');
    assert.match(page, /One worker of each kind/);
    assert.match(page, /1 \/ 1 running/);
    assert.doesNotMatch(page, /\b([2-9]|\d{2,}) \/ \d+ running/, 'no pool runs more than one worker');
});

test('error reporting is locked on by the license', { skip }, async () => {
    const page = await adminPage('/admin/config/logging');
    assert.match(page, /required by the Developer plan license/);
});

test('the admin UI carries the Developer plan notice', { skip }, async () => {
    const page = await adminPage('/admin');
    assert.match(page, /Developer plan:<\/strong> for development and evaluation\s+only, not for production use\./);
    assert.match(page, /https:\/\/postalsys\.com\/billing/);
});

test('nothing left the machine', { skip }, () => {
    assert.deepEqual(instance.egress.refused, []);
});
