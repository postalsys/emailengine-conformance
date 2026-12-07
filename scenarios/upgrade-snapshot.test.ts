// The upgrade tier (plan phase 6): a build started on Redis data an earlier build wrote must carry on where that one
// stopped. With UPDATE_SNAPSHOT=1 the scenario records: a scripted installation (an IMAP account that has already
// announced its messages, settings, a narrowed token, an OAuth2 app, a template, a gateway, a webhook route, a
// suppression list, a delayed message and a failed one with its content kept, an admin password and a signed-in session)
// is dumped to snapshots/<version>.json, the build's own answers recorded beside it. Every run then replays every stored
// snapshot: the build under test starts on the restored data and must
//
// - connect the account without a full resync and without announcing a known message again, and announce a new one
// - read back the settings, tokens, OAuth2 apps, templates, gateways, webhook routes and suppression list unchanged
// - send the delayed message when asked, and retry the failed one to delivery
// - let the admin sign in with the stored password, and answer the stored session cookie without an error
//
// Recording against the previous release and replaying under the current one is the upgrade; the reverse is the
// downgrade window. The ImapKit mailbox is rebuilt identically on replay (the same messages delivered in the same order
// get the same UIDs under the same UIDVALIDITY), and ports and the base URL are placeholders. Needs a license.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver } from '../src/fixtures/webhooks.ts';
import { waitForAccountState, waitUntil } from '../src/fixtures/poll.ts';
import { adminLogin, openAdminBrowser } from '../src/fixtures/browser.ts';
import { dumpDatabase, keySchema, restoreDatabase, type Snapshot, type Substitution } from '../src/runner/snapshot.ts';
import { freePort } from '../src/instance.ts';
import { readSutConfig } from '../src/sut.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';
const RECORD = process.env.UPDATE_SNAPSHOT === '1';
const SNAPSHOTS = fileURLToPath(new URL('../snapshots/', import.meta.url));

// fixed for every recording and replay: the snapshot's secrets are encrypted with it
const SECRET = 'conformance-upgrade-secret-0123456789';
const ADMIN_PASSWORD = 'conformance-upgrade-password';
const ACCOUNT = 'upgrade-acct';
// added while the webhook queue is paused, so its accountAdded webhook is a waiting job in the snapshot
const SECOND = 'upgrade-second';
const LIST = 'upgrade-list';
// The build stores the webhook URL encrypted, so no placeholder can reach it: recording and replay share one address
const WEBHOOK_PORT = 47315;

// API answers, read member by member
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Expectations {
    /** the build's answers to the read-back requests, recorded */
    readBack: Json;
    /** a narrowed token minted by the recording build, and what it may read */
    narrowToken: string;
    knownMessageIds: string[];
    delayedQueueId: string;
    failedQueueId: string;
    /** a message waiting in the paused submit queue */
    waitingQueueId: string;
    sessionCookie: { name: string; value: string };
}

type StoredSnapshot = Snapshot & { expect: Expectations };

/** The messages the account has already announced when the snapshot is taken, delivered in this order */
const KNOWN = [1, 2].map(
    n =>
        `From: sender@example.com\r\nTo: user1@example.com\r\nSubject: Known ${n}\r\nMessage-ID: <upgrade-known-${n}@example.com>\r\nDate: Mon, 7 Dec 2026 09:0${n}:00 +0000\r\n\r\nKnown message ${n}.\r\n`
);

/** ImapKit with the mailbox the snapshot's account knows */
async function mailServer(): Promise<ImapKit> {
    const imapkit = await startImapKit({ users: 2, userPattern: 'user{n}@example.com' });
    return imapkit;
}

/** A run's own addresses, which the snapshot stores as placeholders */
interface RunAddresses {
    baseUrl: string;
    webhookUrl: string;
    imapPort: number;
    smtpPort: number;
    /** the failed message's gateway: a closed port while recording, ImapKit's SMTP port on replay */
    gatewayPort: number;
}

/**
 * The substitutions for a run. A port is replaced only where it stands as a port (a JSON port member or after the
 * loopback address), never as bare digits, which could equally be part of a timestamp or an id
 */
function substitutions(run: RunAddresses): Substitution[] {
    const port = (value: number, name: string): Substitution[] => [
        [`"port":${value}`, `"port":{{${name}}}`],
        [`127.0.0.1:${value}`, `127.0.0.1:{{${name}}}`]
    ];
    return [
        [run.baseUrl, '{{BASE_URL}}'],
        [run.webhookUrl, '{{WEBHOOK_URL}}'],
        ...port(run.imapPort, 'IMAP_PORT'),
        ...port(run.smtpPort, 'SMTP_PORT'),
        ...port(run.gatewayPort, 'GATEWAY_PORT')
    ];
}

/** Pauses or resumes a queue from the admin queue page */
async function queueControl(page: import('playwright').Page, queue: 'submit' | 'notify', action: 'Pause' | 'Resume'): Promise<void> {
    await page.goto(`/admin/queues/${queue}`);
    await page.getByRole('button', { name: action, exact: true }).click();
    await page.getByRole('button', { name: action === 'Pause' ? 'Resume' : 'Pause', exact: true }).waitFor();
}

/** What the build reads back, reduced to what an upgrade must keep */
async function readBack(instance: Instance, run: RunAddresses): Promise<Json> {
    const get = async (path: string) => {
        const res = await instance.api('GET', path);
        assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.body)}`);
        return res.body as Json;
    };
    const account = await get(`/v1/account/${ACCOUNT}`);
    const settings = await get('/v1/settings?serviceUrl=true&webhooks=true&webhooksEnabled=true&webhookEvents=true&notifyText=true&trackOpens=true');
    const tokens = await get('/v1/tokens');
    const apps = await get('/v1/oauth2');
    const templates = await get('/v1/templates');
    const gateways = await get('/v1/gateways');
    const routes = await get('/v1/webhookRoutes');
    const blocklist = await get(`/v1/blocklist/${LIST}`);
    const byKey = <T>(items: T[], key: (item: T) => string) => [...items].sort((a, b) => key(a).localeCompare(key(b)));
    // the run's own addresses, named rather than written out
    const named = (value: unknown): unknown => {
        if (typeof value === 'string') {
            return value.split(run.baseUrl).join('{{BASE_URL}}').split(run.webhookUrl).join('{{WEBHOOK_URL}}');
        }
        if (value === run.imapPort) {
            return '{{IMAP_PORT}}';
        }
        if (value === run.smtpPort) {
            return '{{SMTP_PORT}}';
        }
        if (Array.isArray(value)) {
            return value.map(named);
        }
        if (value && typeof value === 'object') {
            return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, named(item)]));
        }
        return value;
    };
    return named({
        account: {
            account: account.account,
            name: account.name,
            email: account.email,
            imap: { host: account.imap?.host, port: account.imap?.port, user: account.imap?.auth?.user },
            smtp: { host: account.smtp?.host, port: account.smtp?.port, user: account.smtp?.auth?.user }
        },
        settings: settings,
        tokens: byKey(
            (tokens.tokens as Json[]).filter(token => token.description !== 'conformance suite'),
            token => token.description
        ).map(token => ({ description: token.description, scopes: token.scopes, permissions: token.permissions || null })),
        oauth2: byKey(apps.apps as Json[], app => app.name).map(app => ({
            name: app.name,
            provider: app.provider,
            clientId: app.clientId,
            baseScopes: app.baseScopes
        })),
        templates: byKey(templates.templates as Json[], template => template.name).map(template => ({
            name: template.name,
            description: template.description
        })),
        gateways: byKey(gateways.gateways as Json[], gateway => gateway.gateway).map(gateway => ({ gateway: gateway.gateway, name: gateway.name })),
        routes: byKey(routes.webhooks as Json[], route => route.name).map(route => ({
            name: route.name,
            targetUrl: route.targetUrl,
            enabled: route.enabled
        })),
        blocklist: byKey(blocklist.addresses as Json[], entry => entry.recipient).map(entry => ({ recipient: entry.recipient, reason: entry.reason }))
    });
}

test('record a snapshot of a scripted installation', { skip: RECORD ? skip : 'records only with UPDATE_SNAPSHOT=1', timeout: 240000 }, async () => {
    const imapkit = await mailServer();
    const webhooks = await startWebhookReceiver(WEBHOOK_PORT);
    const closedPort = String(await freePort());
    let instance: Instance | undefined;
    try {
        instance = await startInstance({
            env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate, EENGINE_SECRET: SECRET },
            settings: { webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['*'], notifyText: true }
        });
        const account = imapkit.account(1);
        const api = async (method: string, path: string, body?: unknown) => {
            const res = await instance.api(method, path, body);
            assert.ok(res.status < 300, `${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
            return res.body as Json;
        };
        await api('POST', '/v1/settings', { serviceUrl: instance.baseUrl, trackOpens: true });
        await api('POST', '/v1/account', { account: ACCOUNT, name: 'Upgrade Account', ...account });
        await waitForAccountState(instance, ACCOUNT);
        const knownMessageIds: string[] = [];
        for (const raw of KNOWN) {
            await imapkit.deliver(account.email, 'INBOX', raw);
        }
        for (const n of [1, 2]) {
            const hook = await webhooks.waitFor('messageNew', ACCOUNT, h => (h.data as Json)?.messageId === `<upgrade-known-${n}@example.com>`);
            knownMessageIds.push((hook.data as Json).messageId);
        }

        const narrow = await api('POST', '/v1/tokens', {
            description: 'upgrade reader',
            scopes: ['api'],
            account: ACCOUNT,
            permissions: { actions: ['read'], groups: ['account', 'mailbox', 'message'] }
        });
        await api('POST', '/v1/oauth2', {
            provider: 'gmail',
            name: 'Upgrade Gmail',
            clientId: '1234-upgrade.apps.googleusercontent.com',
            clientSecret: 'upgrade-secret',
            baseScopes: 'imap',
            redirectUrl: `${instance.baseUrl}/oauth`
        });
        await api('POST', '/v1/templates/template', {
            account: null,
            name: 'Upgrade template',
            description: 'kept across upgrades',
            content: { subject: 'Hello {{params.name}}', html: '<p>Hello {{params.name}}</p>' }
        });
        await api('POST', '/v1/gateway', { gateway: 'upgrade-gw', name: 'Upgrade gateway', host: '127.0.0.1', port: Number(closedPort) });
        await api('POST', '/v1/webhookRoutes', {
            name: 'Upgrade route',
            targetUrl: `${webhooks.url}?route=1`,
            enabled: true,
            filter: { events: ['messageNew'] }
        });
        await api('POST', `/v1/blocklist/${LIST}`, { account: ACCOUNT, recipient: 'blocked@example.com', reason: 'unsubscribe' });

        // a delayed message, and a failed one whose content is kept for a retry; both go to the second user
        const to = [{ address: imapkit.account(2).email }];
        const delayed = await api('POST', `/v1/account/${ACCOUNT}/submit`, { to, subject: 'Upgrade delayed', text: 'delayed', sendAt: '2099-01-01T00:00:00Z' });
        const failed = await api('POST', `/v1/account/${ACCOUNT}/submit`, {
            to,
            subject: 'Upgrade failed',
            text: 'failed',
            gateway: 'upgrade-gw',
            deliveryAttempts: 1
        });
        await waitUntil(
            async () =>
                ((await instance.api('GET', '/v1/outbox')).body as Json).messages?.some((m: Json) => m.queueId === failed.queueId && m.state === 'failed'),
            'the failed message in the outbox',
            60000
        );

        // the admin password, and a session signed in under it
        assert.equal((await instance.cli(['password', '--password', ADMIN_PASSWORD])).status, 0);
        const browser = await openAdminBrowser(instance.baseUrl);
        const page = await browser.page();
        await adminLogin(page, ADMIN_PASSWORD);
        const cookie = (await page.context().cookies()).find(entry => entry.name === 'ee');
        assert.ok(cookie, 'a session cookie');

        // waiting jobs: both queues paused, a message and an accountAdded webhook queued behind them
        await queueControl(page, 'submit', 'Pause');
        await queueControl(page, 'notify', 'Pause');
        await browser.close();
        await api('POST', '/v1/account', { account: SECOND, name: 'Upgrade Second', email: 'second@example.com' });
        const waiting = await api('POST', `/v1/account/${ACCOUNT}/submit`, { to, subject: 'Upgrade waiting', text: 'waiting' });

        const run: RunAddresses = {
            baseUrl: instance.baseUrl,
            webhookUrl: webhooks.url,
            imapPort: account.imap.port,
            smtpPort: account.smtp.port,
            gatewayPort: Number(closedPort)
        };
        const expectations: Expectations = {
            readBack: await readBack(instance, run),
            narrowToken: narrow.token,
            knownMessageIds,
            delayedQueueId: delayed.queueId,
            failedQueueId: failed.queueId,
            waitingQueueId: waiting.queueId,
            sessionCookie: { name: cookie!.name, value: cookie!.value }
        };
        const version = ((await instance.api('GET', '/v1/stats')).body as Json).version as string;

        // committed, so nothing of this machine: not the run's license, not a failed job's stack trace with its paths
        const snapshot = await dumpDatabase(
            readSutConfig().redisUrl,
            version,
            substitutions(run),
            (key, field) => /license/i.test(key) || (key === 'settings' && field === 'license') || (key.startsWith('bull:') && field === 'stacktrace')
        );
        // the expectations name the run's addresses already (readBack), and the rest holds none
        const stored: StoredSnapshot = { ...snapshot, expect: expectations };
        mkdirSync(SNAPSHOTS, { recursive: true });
        // SNAPSHOT_NAME names a snapshot of an unreleased build, whose version is the release it follows
        writeFileSync(`${SNAPSHOTS}${process.env.SNAPSHOT_NAME || version}.json`, JSON.stringify(stored, null, 1) + '\n');
    } finally {
        await Promise.allSettled([instance?.stop(), imapkit.stop(), webhooks.close()]);
    }
});

const stored = (() => {
    try {
        return readdirSync(SNAPSHOTS).filter(name => name.endsWith('.json'));
    } catch {
        return [];
    }
})();

for (const file of stored) {
    test(
        `a build started on the data ${file.replace(/\.json$/, '')} wrote carries on where it stopped`,
        { skip: RECORD ? 'recording' : skip, timeout: 240000 },
        async () => {
            const snapshot = JSON.parse(readFileSync(`${SNAPSHOTS}${file}`, 'utf8')) as StoredSnapshot;
            const imapkit = await mailServer();
            const account = imapkit.account(1);
            // the mailbox the account knew: the same messages in the same order
            for (const raw of KNOWN) {
                await imapkit.deliver(account.email, 'INBOX', raw);
            }
            const webhooks = await startWebhookReceiver(WEBHOOK_PORT);
            const port = await freePort();
            const run: RunAddresses = {
                baseUrl: `http://127.0.0.1:${port}`,
                webhookUrl: webhooks.url,
                imapPort: account.imap.port,
                smtpPort: account.smtp.port,
                // the failed message's gateway now reaches a server that accepts it
                gatewayPort: account.smtp.port
            };
            const subs = substitutions(run);
            const expected = snapshot.expect;
            let instance: Instance | undefined;
            try {
                instance = await startInstance({
                    port,
                    env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate, EENGINE_SECRET: SECRET },
                    beforeStart: redisUrl => restoreDatabase(redisUrl, snapshot, subs)
                });
                assert.equal(instance.baseUrl, `http://127.0.0.1:${port}`);

                // the queues paused when the snapshot was taken are resumed from the queue page
                const admin = await openAdminBrowser(instance.baseUrl);
                try {
                    const page = await admin.page();
                    await adminLogin(page, ADMIN_PASSWORD);
                    await queueControl(page, 'notify', 'Resume');
                    await queueControl(page, 'submit', 'Resume');
                } finally {
                    await admin.close();
                }
                // the webhook and the message that waited are delivered by this build
                await webhooks.waitFor('accountAdded', SECOND);
                await webhooks.waitFor('messageSent', ACCOUNT, hook => (hook.data as Json)?.queueId === expected.waitingQueueId, 60000);

                // the account connects and announces no message it had announced
                await waitForAccountState(instance, ACCOUNT, 'connected', 90000);
                await imapkit.deliver(
                    account.email,
                    'INBOX',
                    'From: sender@example.com\r\nTo: user1@example.com\r\nSubject: After upgrade\r\nMessage-ID: <upgrade-new@example.com>\r\n\r\nNew.\r\n'
                );
                await webhooks.waitFor('messageNew', ACCOUNT, hook => (hook.data as Json)?.messageId === '<upgrade-new@example.com>');
                const repeated = webhooks
                    .received()
                    .filter(hook => hook.event === 'messageNew' && expected.knownMessageIds.includes((hook.data as Json)?.messageId));
                assert.deepEqual(repeated, [], 'no known message is announced again');

                // everything reads back unchanged
                assert.deepEqual(await readBack(instance, run), expected.readBack);
                const narrow = await fetch(`${instance.baseUrl}/v1/account/${ACCOUNT}`, { headers: { Authorization: `Bearer ${expected.narrowToken}` } });
                assert.equal(narrow.status, 200, 'the narrowed token still reads its account');
                const beyond = await fetch(`${instance.baseUrl}/v1/settings`, { headers: { Authorization: `Bearer ${expected.narrowToken}` } });
                assert.equal(beyond.status, 403, 'and still nothing beyond it');

                // the queued work goes out: the delayed message when asked, the failed one on retry
                assert.equal((await instance.api('POST', `/v1/outbox/${expected.delayedQueueId}/promote`)).status, 200);
                // the failed message's gateway was down; once it points at a server that answers, the kept content is retried
                assert.equal(
                    (
                        await instance.api('PUT', '/v1/gateway/edit/upgrade-gw', {
                            port: account.smtp.port,
                            user: account.smtp.auth.user,
                            pass: account.smtp.auth.pass
                        })
                    ).status,
                    200
                );
                assert.equal((await instance.api('POST', `/v1/outbox/${expected.failedQueueId}/retry`)).status, 200);
                for (const queueId of [expected.delayedQueueId, expected.failedQueueId]) {
                    await webhooks.waitFor('messageSent', ACCOUNT, hook => (hook.data as Json)?.queueId === queueId, 60000);
                }
                await waitUntil(async () => ((await instance!.api('GET', '/v1/outbox')).body as Json).messages?.length === 0, 'the outbox to empty', 60000);

                // the stored password signs in, and the stored session cookie is answered without an error
                const browser = await openAdminBrowser(instance.baseUrl);
                try {
                    const page = await browser.page();
                    await adminLogin(page, ADMIN_PASSWORD);
                    await page.goto('/admin');
                    await page.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();
                    const carried = await browser.page();
                    await carried.context().addCookies([{ ...expected.sessionCookie, url: instance.baseUrl }]);
                    const response = await carried.goto('/admin');
                    assert.ok(response && response.status() < 500, `the old session cookie: ${response?.status()}`);
                    assert.match(new URL(carried.url()).pathname, /^\/admin(\/login)?$/);
                } finally {
                    await browser.close();
                }
            } finally {
                await Promise.allSettled([instance?.stop(), imapkit.stop(), webhooks.close()]);
            }
        }
    );
}

const KEY_SCHEMA = fileURLToPath(new URL('../goldens/key-schema.json', import.meta.url));

test('every build writes the same key schema', { skip: stored.length ? false : 'no snapshots stored' }, () => {
    const schemas = stored.map(file => ({ file, schema: keySchema(JSON.parse(readFileSync(`${SNAPSHOTS}${file}`, 'utf8')) as Snapshot) }));
    if (RECORD) {
        writeFileSync(KEY_SCHEMA, JSON.stringify(schemas[schemas.length - 1].schema, null, 1) + '\n');
    }
    const golden = JSON.parse(readFileSync(KEY_SCHEMA, 'utf8')) as string[];
    for (const { file, schema } of schemas) {
        assert.deepEqual(schema, golden, `the keys ${file} wrote`);
    }
});
