// A build that is set up before its first start, with `setup` and its options:
//
// - the settings, the admin password and the access token that `setup` has stored are there when the build runs for the
//   first time, and the build does not replace them with defaults
// - the admin UI asks for the password from the first request on
// - `setup` refuses a database that a build has been started on, and changes nothing there

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type Instance } from '../src/instance.ts';
import { runCli } from '../src/runner/process.ts';
import { readSutConfig } from '../src/sut.ts';

const WEBHOOKS = 'https://hooks.example.com/mail';

type Written = { password: string; token: string };

let instance: Instance;
let written: Written;

before(async () => {
    instance = await startInstance({
        beforeStart: async redisUrl => {
            const args = ['--service-url', 'https://mail.example.com/some/path', '--timezone', 'Europe/Tallinn', '--webhooks', WEBHOOKS];
            const { status, stdout, stderr } = await runCli(readSutConfig().command, ['setup', ...args, '--random-password', '--token', '--json'], {
                EENGINE_REDIS: redisUrl
            });
            assert.equal(status, 0, stderr || stdout);
            written = JSON.parse(stdout) as Written;
        }
    });
});

after(async () => {
    await instance?.stop();
});

const cookiesOf = (res: Response): string[] => res.headers.getSetCookie().map(cookie => cookie.split(';')[0]);

test('a build that was set up before its first start keeps every answer, and asks for the password', { timeout: 60000 }, async () => {
    const keys = ['serviceUrl', 'timezone', 'webhooks', 'webhooksEnabled', 'webhookEvents'];
    const res = await fetch(`${instance.baseUrl}/v1/settings?${keys.map(key => `${key}=true`).join('&')}`, {
        headers: { Authorization: `Bearer ${written.token}` }
    });
    assert.equal(res.status, 200, 'the access token works');
    assert.deepEqual(await res.json(), {
        serviceUrl: 'https://mail.example.com',
        timezone: 'Europe/Tallinn',
        webhooks: WEBHOOKS,
        webhooksEnabled: true,
        webhookEvents: ['*']
    });

    const page = await fetch(`${instance.baseUrl}/admin/config/service`, { redirect: 'manual' });
    assert.equal(page.status, 302);
    assert.match(page.headers.get('location') ?? '', /\/admin\/login/);

    const cookies = cookiesOf(await fetch(`${instance.baseUrl}/admin/login`));
    const crumb = cookies.find(cookie => cookie.startsWith('crumb='))?.slice('crumb='.length) ?? '';
    const signIn = (password: string) =>
        fetch(`${instance.baseUrl}/admin/login`, {
            method: 'POST',
            headers: { cookie: cookies.join('; ') },
            body: new URLSearchParams({ crumb, username: 'admin', password }),
            redirect: 'manual'
        });
    assert.notEqual((await signIn('not the password')).status, 302);
    assert.equal((await signIn(written.password)).status, 302);
});

test('a build that has been started is not set up again', { timeout: 60000 }, async () => {
    const { status } = await instance.cli(['setup', '--service-url', 'https://other.example.com', '--random-password']);
    assert.equal(status, 1);
    const { body } = await instance.api('GET', '/v1/settings?serviceUrl=true');
    assert.deepEqual(body, { serviceUrl: 'https://mail.example.com' });
});
