// The upgrade tier (plan phase 6): a build started on Redis data an earlier build wrote must carry on where that one
// stopped. With UPDATE_SNAPSHOT=1 the scenario records: a scripted installation (an IMAP account that has already
// announced its messages, settings, a narrowed token, an OAuth2 app, a template, a gateway, a webhook route, a
// suppression list, a delayed message, a failed one with its content kept, one cut off mid-delivery, completed queue
// entries, a finished export with its encrypted file, an admin password with TOTP and a passkey, and a signed-in session)
// is dumped to snapshots/<version>.json, the build's own answers recorded beside it. Every run then replays every stored
// snapshot: the build under test starts on the restored data and must
//
// - connect the account without a full resync and without announcing a known message again, and announce a new one
// - read back the settings, tokens, OAuth2 apps, templates, gateways, webhook routes and suppression list unchanged
// - send the delayed message when asked, retry the failed one to delivery, and pick up the one cut off mid-delivery
// - keep the completed queue entries, and serve the stored export, decrypted, with the messages it held
// - let the admin sign in with the stored password and TOTP seed, and with the stored passkey on its own, and answer the
//   stored session cookie without an error
// A snapshot recorded before a part of this existed has no expectation for it, and its replay skips that part.
//
// Recording against the previous release and replaying under the current one is the upgrade; the reverse is the
// downgrade window. The ImapKit mailbox is rebuilt identically on replay (the same messages delivered in the same order
// get the same UIDs under the same UIDVALIDITY), and ports and the base URL are placeholders. Needs a license.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import type { Page } from 'playwright';

import { freePort, startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver } from '../src/fixtures/webhooks.ts';
import { waitForAccountState, waitUntil } from '../src/fixtures/poll.ts';
import { adminLogin, dialogOpened, openAdminBrowser, registerPasskey, virtualAuthenticator } from '../src/fixtures/browser.ts';
import { decryptValue, totpCode } from '../src/fixtures/at-rest.ts';
import { connectRedis } from '../src/runner/redis-client.ts';
import { listenLoopback } from '../src/runner/net.ts';
import { dumpDatabase, keySchema, restoreDatabase, shiftQueueTimes, type Snapshot, type Substitution } from '../src/runner/snapshot.ts';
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
    /** a message whose delivery the recording cut off: active, its lock gone with the build */
    stalledQueueId?: string;
    /** a completed webhook entry, kept by the queueKeep setting */
    completedNotifyJob?: string;
    /** a finished export, and the messages its file holds */
    exportId?: string;
    exportedMessageIds?: string[];
    /** the admin signs in with a TOTP code as well as the password */
    totp?: boolean;
    /** a passkey registered by the recording build, as the virtual authenticator holds it */
    passkey?: Json;
}

/** A snapshot, its expectations and the files of its exports (base64, by file name) */
type StoredSnapshot = Snapshot & { expect: Expectations; files?: Record<string, string> };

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
    /** the Service URL and the admin pages: localhost, because WebAuthn refuses an IP address as the relying party */
    baseUrl: string;
    /** the API as the build serves it */
    apiUrl: string;
    /** the export directory of the run */
    exportDir: string;
    /** the gateway of the message cut off mid-delivery: a server that never answers while recording */
    tarpitPort: number;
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
        [run.exportDir, '{{EXPORT_DIR}}'],
        [run.apiUrl, '{{API_URL}}'],
        [run.baseUrl, '{{BASE_URL}}'],
        [run.webhookUrl, '{{WEBHOOK_URL}}'],
        ...port(run.imapPort, 'IMAP_PORT'),
        ...port(run.smtpPort, 'SMTP_PORT'),
        ...port(run.gatewayPort, 'GATEWAY_PORT'),
        ...port(run.tarpitPort, 'TARPIT_PORT')
    ];
}

/** An SMTP server that greets and then never answers, so a delivery stays in flight until the snapshot is taken */
async function startTarpit(): Promise<{ port: number; close(): Promise<void> }> {
    const sockets = new Set<Socket>();
    const server = createServer(socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => socket.destroy());
        socket.write('220 tarpit ESMTP\r\n');
    });
    const port = await listenLoopback(server);
    return {
        port,
        close: async () => {
            for (const socket of sockets) {
                socket.destroy();
            }
            await new Promise(resolve => server.close(resolve));
        }
    };
}

/** One command against the build's database */
async function redisCommand(...args: string[]): Promise<unknown> {
    const redis = await connectRedis(readSutConfig().redisUrl);
    try {
        return await redis.command(...args);
    } finally {
        redis.close();
    }
}

/** The TOTP seed the build stores, read from its database */
async function storedTotpSeed(): Promise<string> {
    const stored = (await redisCommand('HGET', 'settings', 'totpSeed')) as Buffer | null;
    assert.ok(stored, 'a TOTP seed is stored');
    return JSON.parse(await decryptValue(stored.toString(), SECRET)) as string;
}

/** Signs the admin in with the stored password, and with a code of the stored seed when TOTP is on */
async function signIn(page: Page, totp: boolean): Promise<void> {
    await adminLogin(page, ADMIN_PASSWORD);
    if (!totp) {
        return;
    }
    await page.waitForURL(url => url.pathname === '/admin/totp');
    await page.getByRole('textbox', { name: 'Enter your 6-digit verification code' }).fill(totpCode(await storedTotpSeed()));
    await page.getByRole('button', { name: 'Verify and sign in' }).click();
    await page.waitForURL(url => url.pathname !== '/admin/totp');
}

/** The message ids of an export, downloaded as the API serves it: decrypted, gzip-compressed NDJSON */
async function exportedMessageIds(instance: Instance, exportId: string): Promise<string[]> {
    const res = await fetch(`${instance.baseUrl}/v1/account/${ACCOUNT}/export/${exportId}/download`, {
        headers: { Authorization: `Bearer ${instance.token}` }
    });
    assert.equal(res.status, 200, `the export download: ${res.status}`);
    return gunzipSync(Buffer.from(await res.arrayBuffer()))
        .toString('utf8')
        .split('\n')
        .filter(line => line.trim())
        .map(line => (JSON.parse(line) as Json).messageId as string)
        .filter(Boolean)
        .sort();
}

/** Pauses or resumes a queue from the admin queue page */
async function queueControl(page: Page, queue: 'submit' | 'notify', action: 'Pause' | 'Resume'): Promise<void> {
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
    const tarpit = await startTarpit();
    let instance: Instance | undefined;
    try {
        instance = await startInstance({
            env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate, EENGINE_SECRET: SECRET },
            // queueKeep keeps completed entries, which the snapshot then holds
            settings: { webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['*'], notifyText: true, queueKeep: 100 }
        });
        const base = instance.baseUrl.replace('127.0.0.1', 'localhost');
        const account = imapkit.account(1);
        const api = async (method: string, path: string, body?: unknown) => {
            const res = await instance.api(method, path, body);
            assert.ok(res.status < 300, `${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`);
            return res.body as Json;
        };
        await api('POST', '/v1/settings', { serviceUrl: base, trackOpens: true });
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

        // a finished export of the known messages; with a secret set, its file is encrypted
        const { exportId } = await api('POST', `/v1/account/${ACCOUNT}/export`, {
            folders: ['INBOX'],
            startDate: '2020-01-01T00:00:00.000Z',
            endDate: '2030-01-01T00:00:00.000Z'
        });
        await waitUntil(
            async () => {
                const state = ((await instance!.api('GET', `/v1/account/${ACCOUNT}/export/${exportId}`)).body as Json).status;
                assert.notEqual(state, 'failed', 'the export failed');
                return state === 'completed';
            },
            'the export to complete',
            90000
        );
        const exported = await exportedMessageIds(instance, exportId);
        assert.deepEqual(exported, [...knownMessageIds].sort(), 'the export holds the known messages');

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
            redirectUrl: `${base}/oauth`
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

        // the admin password with TOTP and a passkey, and a session signed in under them
        assert.equal((await instance.cli(['password', '--password', ADMIN_PASSWORD])).status, 0);
        const browser = await openAdminBrowser(base);
        const page = await browser.page();
        await signIn(page, false);
        await page.goto('/admin/account/security');
        await page.getByRole('button', { name: 'Enable 2FA' }).click();
        // by visibility: builds before 2.92 do not name their dialogs
        const tfa = page.getByRole('dialog').filter({ visible: true });
        await dialogOpened(tfa);
        await tfa.getByRole('textbox', { name: /6-digit verification code/ }).fill(totpCode(await storedTotpSeed()));
        await tfa.getByRole('textbox', { name: 'Current password' }).fill(ADMIN_PASSWORD);
        await tfa.getByRole('button', { name: 'Enable 2FA' }).click();
        await page.getByRole('button', { name: 'Disable 2FA' }).first().waitFor();

        const authenticator = await virtualAuthenticator(page);
        await page.goto('/admin/account/passkeys');
        await registerPasskey(page, 'Upgrade passkey', ADMIN_PASSWORD);
        const { credentials } = await authenticator.cdp.send('WebAuthn.getCredentials', { authenticatorId: authenticator.id });
        assert.equal(credentials.length, 1, 'the passkey is held by the authenticator');
        const cookie = (await page.context().cookies()).find(entry => entry.name === 'ee');
        assert.ok(cookie, 'a session cookie');

        // a delivery in flight: the gateway greets and never answers, so the entry is active when the snapshot is taken
        // and its lock is left out of it, as a build that stopped mid-delivery leaves it once the lock expires
        await api('POST', '/v1/gateway', { gateway: 'upgrade-tarpit', name: 'Upgrade tarpit', host: '127.0.0.1', port: tarpit.port });
        const stalled = await api('POST', `/v1/account/${ACCOUNT}/submit`, { to, subject: 'Upgrade stalled', text: 'stalled', gateway: 'upgrade-tarpit' });
        await waitUntil(
            async () => ((await instance!.api('GET', `/v1/outbox/${stalled.queueId}`)).body as Json).state === 'active',
            'the stalled message in delivery',
            30000
        );

        // waiting jobs: both queues paused, a message and an accountAdded webhook queued behind them
        await queueControl(page, 'submit', 'Pause');
        await queueControl(page, 'notify', 'Pause');
        await browser.close();
        await api('POST', '/v1/account', { account: SECOND, name: 'Upgrade Second', email: 'second@example.com' });
        const waiting = await api('POST', `/v1/account/${ACCOUNT}/submit`, { to, subject: 'Upgrade waiting', text: 'waiting' });

        const completedNotifyJob = (((await redisCommand('ZRANGE', 'bull:notify:completed', '0', '0')) as Buffer[])[0] || '').toString();
        assert.ok(completedNotifyJob, 'a completed webhook entry is kept');

        const run: RunAddresses = {
            baseUrl: base,
            apiUrl: instance.baseUrl,
            exportDir: instance.exportDir,
            tarpitPort: tarpit.port,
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
            sessionCookie: { name: cookie!.name, value: cookie!.value },
            stalledQueueId: stalled.queueId,
            completedNotifyJob,
            exportId,
            exportedMessageIds: exported,
            totp: true,
            passkey: credentials[0]
        };
        const version = ((await instance.api('GET', '/v1/stats')).body as Json).version as string;

        // committed, so nothing of this machine: not the run's license, not a failed job's stack trace with its paths
        const snapshot = await dumpDatabase(
            readSutConfig().redisUrl,
            version,
            substitutions(run),
            (key, field) =>
                /license/i.test(key) ||
                // the license and the record of its key (tract), both of the run's CI license
                (key === 'settings' && (field === 'license' || field === 'tract')) ||
                (key.startsWith('bull:') && field === 'stacktrace') ||
                // a job's lock dies with the build that held it, and the stalled check's throttle lapses long before an upgrade
                (field === undefined && (/^bull:[^:]+:[^:]+:lock$/.test(key) || /^bull:[^:]+:stalled-check$/.test(key)))
        );
        const files = Object.fromEntries(readdirSync(instance.exportDir).map(name => [name, readFileSync(join(instance!.exportDir, name)).toString('base64')]));
        assert.ok(Object.keys(files).length, 'the export file');
        // the expectations name the run's addresses already (readBack), and the rest holds none
        const stored: StoredSnapshot = { ...snapshot, expect: expectations, files };
        mkdirSync(SNAPSHOTS, { recursive: true });
        // SNAPSHOT_NAME names a snapshot of an unreleased build, whose version is the release it follows
        writeFileSync(`${SNAPSHOTS}${process.env.SNAPSHOT_NAME || version}.json`, JSON.stringify(stored, null, 1) + '\n');
    } finally {
        await Promise.allSettled([instance?.stop(), imapkit.stop(), webhooks.close(), tarpit.close()]);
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
        { skip: RECORD ? 'recording' : skip, timeout: 420000 },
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
            const expected = snapshot.expect;
            let instance: Instance | undefined;
            let admin: Awaited<ReturnType<typeof openAdminBrowser>> | undefined;
            try {
                let run: RunAddresses | undefined;
                instance = await startInstance({
                    port,
                    env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate, EENGINE_SECRET: SECRET },
                    beforeStart: async (redisUrl, { exportDir }) => {
                        const apiUrl = `http://127.0.0.1:${port}`;
                        run = {
                            baseUrl: apiUrl.replace('127.0.0.1', 'localhost'),
                            apiUrl,
                            exportDir,
                            webhookUrl: webhooks.url,
                            imapPort: account.imap.port,
                            smtpPort: account.smtp.port,
                            // the gateways that failed and that never answered now reach a server that accepts
                            gatewayPort: account.smtp.port,
                            tarpitPort: account.smtp.port
                        };
                        await restoreDatabase(redisUrl, shiftQueueTimes(snapshot, Date.now() - Date.parse(snapshot.recordedAt)), substitutions(run));
                        for (const [name, content] of Object.entries(snapshot.files || {})) {
                            assert.equal(basename(name), name, `an export file name, not a path: ${name}`);
                            writeFileSync(join(exportDir, name), Buffer.from(content, 'base64'), { mode: 0o600 });
                        }
                    }
                });
                assert.equal(instance.baseUrl, run!.apiUrl);
                const gatewayAuth = { port: account.smtp.port, user: account.smtp.auth.user, pass: account.smtp.auth.pass };
                if (expected.stalledQueueId) {
                    // the gateway the delivery was cut off on takes ImapKit's login too
                    assert.equal((await instance.api('PUT', '/v1/gateway/edit/upgrade-tarpit', gatewayAuth)).status, 200);
                }

                // one admin session for every page: a TOTP code verifies once, so a second sign-in would wait for the next
                admin = await openAdminBrowser(run!.baseUrl);
                const page = await admin.page();
                await signIn(page, !!expected.totp);
                await page.goto('/admin');
                await page.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();

                // the queues paused when the snapshot was taken are resumed from the queue page
                await queueControl(page, 'notify', 'Resume');
                await queueControl(page, 'submit', 'Resume');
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
                assert.deepEqual(await readBack(instance, run!), expected.readBack);
                const narrow = await fetch(`${instance.baseUrl}/v1/account/${ACCOUNT}`, { headers: { Authorization: `Bearer ${expected.narrowToken}` } });
                assert.equal(narrow.status, 200, 'the narrowed token still reads its account');
                const beyond = await fetch(`${instance.baseUrl}/v1/settings`, { headers: { Authorization: `Bearer ${expected.narrowToken}` } });
                assert.equal(beyond.status, 403, 'and still nothing beyond it');

                // the completed entries are kept, and the stored export is served with the messages it held
                if (expected.completedNotifyJob) {
                    const job = await page.goto(`/admin/queues/notify/jobs/${expected.completedNotifyJob}`);
                    assert.equal(job?.status(), 200, 'the completed webhook entry is still listed');
                    await page
                        .getByText(/completed/i)
                        .first()
                        .waitFor();
                }
                if (expected.exportId) {
                    const status = (await instance.api('GET', `/v1/account/${ACCOUNT}/export/${expected.exportId}`)).body as Json;
                    assert.equal(status.status, 'completed');
                    assert.deepEqual(await exportedMessageIds(instance, expected.exportId), expected.exportedMessageIds);
                }

                // the queued work goes out: the delayed message when asked, the failed one on retry, and the one cut off
                // mid-delivery once the stalled check finds it without a lock
                assert.equal((await instance.api('POST', `/v1/outbox/${expected.delayedQueueId}/promote`)).status, 200);
                // the failed message's gateway was down; once it points at a server that answers, the kept content is retried
                assert.equal((await instance.api('PUT', '/v1/gateway/edit/upgrade-gw', gatewayAuth)).status, 200);
                assert.equal((await instance.api('POST', `/v1/outbox/${expected.failedQueueId}/retry`)).status, 200);
                for (const queueId of [expected.delayedQueueId, expected.failedQueueId]) {
                    await webhooks.waitFor('messageSent', ACCOUNT, hook => (hook.data as Json)?.queueId === queueId, 60000);
                }
                if (expected.stalledQueueId) {
                    await webhooks.waitFor('messageSent', ACCOUNT, hook => (hook.data as Json)?.queueId === expected.stalledQueueId, 180000);
                }
                await waitUntil(async () => ((await instance!.api('GET', '/v1/outbox')).body as Json).messages?.length === 0, 'the outbox to empty', 60000);

                // the stored session cookie is answered without an error
                const carried = await admin.page();
                await carried.context().clearCookies();
                await carried.context().addCookies([{ ...expected.sessionCookie, url: run!.baseUrl }]);
                const response = await carried.goto('/admin');
                assert.ok(response && response.status() < 500, `the old session cookie: ${response?.status()}`);
                assert.match(new URL(carried.url()).pathname, /^\/admin(\/login|\/totp)?$/);

                // the stored passkey signs in on its own, from a browser that holds nothing else
                if (expected.passkey) {
                    // a page of its own context holds no session
                    const passkeyPage = await admin.page();
                    const authenticator = await virtualAuthenticator(passkeyPage);
                    await authenticator.cdp.send('WebAuthn.addCredential', { authenticatorId: authenticator.id, credential: expected.passkey });
                    await passkeyPage.goto('/admin/login');
                    await passkeyPage.getByRole('button', { name: /passkey/i }).click();
                    await passkeyPage.waitForURL(url => !url.pathname.startsWith('/admin/login'), { timeout: 15000 });
                    await passkeyPage.goto('/admin');
                    await passkeyPage.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();
                }
            } finally {
                await Promise.allSettled([admin?.close(), instance?.stop(), imapkit.stop(), webhooks.close()]);
            }
        }
    );
}

const KEY_SCHEMA = fileURLToPath(new URL('../goldens/key-schema.json', import.meta.url));

// The newest snapshot writes exactly the golden schema. An older build may lack a key a later release added
// (2.94.0 added ia:created), but never writes one the golden does not know: that would mean the recording changed.
test('every build writes the same key schema', { skip: stored.length ? false : 'no snapshots stored' }, () => {
    const schemas = stored.map(file => ({ file, schema: keySchema(JSON.parse(readFileSync(`${SNAPSHOTS}${file}`, 'utf8')) as Snapshot) }));
    const newest = schemas[schemas.length - 1];
    if (RECORD) {
        writeFileSync(KEY_SCHEMA, JSON.stringify(newest.schema, null, 1) + '\n');
    }
    const golden = JSON.parse(readFileSync(KEY_SCHEMA, 'utf8')) as string[];
    assert.deepEqual(newest.schema, golden, `the keys ${newest.file} wrote`);
    for (const { file, schema } of schemas) {
        assert.deepEqual(
            schema.filter(key => !golden.includes(key)),
            [],
            `the keys ${file} wrote that the newest build does not`
        );
    }
});
