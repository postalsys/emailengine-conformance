// Calendars, contacts and tasks of a Gmail API account against ImapKit's Google Calendar, People and Tasks emulators
// (ImapKit 6.4): a Gmail OAuth app that asks for calendar, contacts and tasks access, an account whose authorization
// carries those scopes, the routes on that account, and a change made in the provider (another device of the user)
// announced by webhook. A second account authorized for mail only, with calendar sync switched on, reports the access
// it lacks. Needs running workers, so a run without a license skips it.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type ApiResponse, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver, type Webhook, type WebhookReceiver } from '../src/fixtures/webhooks.ts';
import { waitForFirstRound } from '../src/fixtures/pim.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const CLIENT_ID = 'emailengine-conformance';
const CLIENT_SECRET = 'conformance-secret';
const REDIRECT = 'http://127.0.0.1:3000/oauth';
const GOOGLE = 'https://www.googleapis.com/auth/';
const MAIL_SCOPES = ['email', 'offline_access', 'https://mail.google.com/'];
const PIM_SCOPES = [`${GOOGLE}calendar`, `${GOOGLE}contacts`, `${GOOGLE}tasks`];
const ACCOUNT = 'pim-google';
const MAIL_ONLY = 'pim-google-mail';
// without push channels the build finds provider changes in sync rounds
const ROUND = 150000;

const GMAIL_STORAGE = {
    INBOX: {},
    '': {
        folders: {
            '[Gmail]': {
                flags: ['\\Noselect'],
                folders: {
                    'All Mail': { 'special-use': '\\All' },
                    Sent: { 'special-use': '\\Sent' },
                    Drafts: { 'special-use': '\\Drafts' },
                    Trash: { 'special-use': '\\Trash' },
                    Spam: { 'special-use': '\\Junk' }
                }
            }
        }
    }
};

// the JSON of an answer, read field by field as each assertion needs
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fields = Record<string, any>;

let imapkit: ImapKit;
let webhooks: WebhookReceiver;
let instance: Instance;

const ok = (res: ApiResponse, what: string): Fields => {
    assert.equal(res.status, 200, `${what}: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body as Fields;
};
const path = (...parts: string[]) => `/v1/account/${ACCOUNT}/${parts.map(encodeURIComponent).join('/')}`;
const mentions = (text: string) => (hook: Webhook) => JSON.stringify(hook.data || {}).includes(text);

/** The authorization code flow of a confidential client, for the scopes given */
async function refreshTokenFor(user: string, scopes: string[]): Promise<string> {
    const authorize = new URL('/o/oauth2/v2/auth', imapkit.oauthUrl!);
    authorize.search = new URLSearchParams({
        response_type: 'code',
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT,
        scope: ['openid', ...scopes].join(' '),
        access_type: 'offline',
        login_hint: user
    }).toString();
    const consent = await fetch(authorize, { redirect: 'manual' });
    const code = new URL(consent.headers.get('location') || 'http://invalid/').searchParams.get('code');
    assert.ok(code, `no code: ${consent.status} ${await consent.text()}`);
    const tokens = await fetch(new URL('/token', imapkit.oauthUrl!), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: CLIENT_ID, client_secret: CLIENT_SECRET })
    });
    const body = (await tokens.json()) as { refresh_token?: string };
    assert.ok(body.refresh_token, JSON.stringify(body));
    return body.refresh_token;
}

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({
        users: 2,
        userPattern: 'user{n}@example.com',
        options: {
            storage: GMAIL_STORAGE,
            oauth: { google: true, consent: 'approve', clients: { [CLIENT_ID]: { secret: CLIENT_SECRET, redirectUris: [REDIRECT] } } }
        }
    });
    webhooks = await startWebhookReceiver();
    instance = await startInstance({
        settings: { webhooksEnabled: true, webhooks: webhooks.url, webhookEvents: ['*'], calendarSyncInterval: 60, contactSyncInterval: 60 },
        env: { EENGINE_GOOGLE_API_URL: imapkit.oauthUrl!, EENGINE_GMAIL_FALLBACK_POLL_INTERVAL: '10s' }
    });

    const app = ok(
        await instance.api('POST', '/v1/oauth2', {
            provider: 'gmail',
            name: 'Google emulator',
            baseScopes: 'api',
            clientId: CLIENT_ID,
            clientSecret: CLIENT_SECRET,
            redirectUrl: REDIRECT,
            calendarAccess: 'write',
            contactsAccess: 'write',
            tasksAccess: 'write'
        }),
        'app'
    );
    const add = async (account: string, n: number, scopes: string[]) => {
        const { user } = imapkit.user(n);
        ok(
            await instance.api('POST', '/v1/account', {
                account,
                name: account,
                email: user,
                calendarSync: true,
                contactSync: true,
                taskSync: true,
                oauth2: { provider: app.id, auth: { user }, refreshToken: await refreshTokenFor(user, scopes) }
            }),
            account
        );
        await webhooks.waitFor('accountInitialized', account, undefined, 90000);
    };
    await add(ACCOUNT, 1, [...MAIL_SCOPES, ...PIM_SCOPES]);
    await add(MAIL_ONLY, 2, MAIL_SCOPES);
    await waitForFirstRound(instance, ACCOUNT);
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

test('an account authorized for mail only reports the calendar access it lacks', { skip, timeout: ROUND }, async () => {
    const hook = await webhooks.waitFor('accountScopesMissing', MAIL_ONLY, undefined, ROUND);
    assert.match(JSON.stringify(hook.data), /calendar|contacts|tasks/);
});

test('calendars and events of a Google account are made, changed, listed and deleted', { skip, timeout: 120000 }, async () => {
    const calendars = ok(await instance.api('GET', path('calendars')), 'calendars').calendars as Fields[];
    assert.ok(
        calendars.some(entry => entry.primary),
        JSON.stringify(calendars)
    );
    const made = ok(await instance.api('POST', path('calendars'), { name: 'Google projects' }), 'create calendar');
    assert.equal(ok(await instance.api('PUT', path('calendar', made.id), { name: 'Google projects 2027' }), 'rename').name, 'Google projects 2027');

    const event = ok(
        await instance.api('POST', path('calendar', made.id, 'event'), {
            title: 'Google standup',
            start: { dateTime: '2027-03-22T09:00:00', timeZone: 'Europe/Tallinn' },
            end: { dateTime: '2027-03-22T09:15:00', timeZone: 'Europe/Tallinn' },
            recurrence: ['RRULE:FREQ=DAILY;COUNT=10']
        }),
        'create event'
    );
    assert.equal(
        ok(await instance.api('PUT', path('calendar', made.id, 'event', event.id) + '?scope=series', { location: 'Meet' }), 'update').location,
        'Meet'
    );
    // a daily 09:00 in Tallinn: 07:00Z until the change to summer time on 2027-03-28, 06:00Z after it
    const listed = ok(
        await instance.api('GET', path('calendar', made.id, 'events') + '?start=2027-03-27T00:00:00Z&end=2027-03-30T00:00:00Z&expand=true'),
        'events'
    );
    assert.deepEqual(
        (listed.events as Fields[]).map(entry => entry.start.dateTime.slice(0, 16)),
        ['2027-03-27T07:00', '2027-03-28T06:00', '2027-03-29T06:00']
    );
    // free-busy reads the default calendar
    const primary = calendars.find(entry => entry.primary)!;
    const meeting = ok(
        await instance.api('POST', path('calendar', primary.id, 'event'), {
            title: 'Busy',
            start: { dateTime: '2027-03-22T07:00:00Z' },
            end: { dateTime: '2027-03-22T07:30:00Z' }
        }),
        'busy event'
    );
    const busy = ok(
        await instance.api('POST', path('freebusy'), { start: '2027-03-22T00:00:00Z', end: '2027-03-23T00:00:00Z', addresses: [imapkit.user(1).user] }),
        'freebusy'
    );
    assert.match(JSON.stringify(busy.schedules), /2027-03-22T07:00/);
    ok(await instance.api('DELETE', path('calendar', primary.id, 'event', meeting.id)), 'delete busy event');
    ok(await instance.api('DELETE', path('calendar', made.id, 'event', event.id) + '?scope=series'), 'delete event');
    ok(await instance.api('DELETE', path('calendar', made.id)), 'delete calendar');
});

test('contacts and tasks of a Google account are made, changed and deleted', { skip, timeout: 120000 }, async () => {
    const book = (ok(await instance.api('GET', path('addressbooks')), 'address books').addressBooks as Fields[])[0];
    const contact = ok(
        await instance.api('POST', path('addressbook', book.id, 'contact'), {
            name: { given: 'Grace', family: 'Hopper' },
            emails: [{ address: 'grace@example.org' }]
        }),
        'contact'
    );
    assert.equal(ok(await instance.api('PUT', path('addressbook', book.id, 'contact', contact.id), { notes: 'Compilers' }), 'update').notes, 'Compilers');
    ok(await instance.api('DELETE', path('addressbook', book.id, 'contact', contact.id)), 'delete contact');

    const list = (ok(await instance.api('GET', path('tasklists')), 'task lists').taskLists as Fields[])[0];
    const task = ok(await instance.api('POST', path('tasklist', list.id, 'task'), { title: 'Google task', due: { date: '2027-03-30' } }), 'task');
    assert.equal(ok(await instance.api('PUT', path('tasklist', list.id, 'task', task.id), { status: 'completed' }), 'update').status, 'completed');
    ok(await instance.api('DELETE', path('tasklist', list.id, 'task', task.id)), 'delete task');
});

test('an event made in the provider is announced', { skip, timeout: ROUND }, async () => {
    const owner = encodeURIComponent(imapkit.user(1).user);
    const calendar = ((await imapkit.rest('GET', `/v1/accounts/${owner}/pim/collections?kind=calendar`)) as Fields[])[0];
    await imapkit.rest('POST', `/v1/accounts/${owner}/pim/collections/${calendar.id}/items`, {
        title: 'Made in Google Calendar',
        start: '2027-04-05T10:00:00.000Z',
        end: '2027-04-05T11:00:00.000Z',
        timeZone: 'UTC',
        allDay: false
    });
    await webhooks.waitFor('calendarEventNew', ACCOUNT, mentions('Made in Google Calendar'), ROUND);
});
