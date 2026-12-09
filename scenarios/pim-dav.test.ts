// Calendars, contacts and tasks of an IMAP account over CalDAV and CardDAV, against ImapKit's emulator (the `dav`
// option, ImapKit 6.4): every calendar, contacts and tasks route of the API on one account, the webhooks a change made
// on the server's side (another device of the user) announces, scheduling between two users of the server, a meeting
// invitation received by email, and the admin pages of the account's calendars, contacts and tasks. Needs running
// workers, so a run without a license skips it.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startInstance, type ApiResponse, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { startWebhookReceiver, type Webhook, type WebhookReceiver } from '../src/fixtures/webhooks.ts';
import { waitForMessage, waitUntil } from '../src/fixtures/poll.ts';
import { openAdminBrowser } from '../src/fixtures/browser.ts';
import { waitForFirstRound } from '../src/fixtures/pim.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';
const ACCOUNT = 'pim-dav';
// a sync round runs at least every 60 s (the smallest interval the settings take), with jitter
const ROUND = 150000;

let imapkit: ImapKit;
let webhooks: WebhookReceiver;
let instance: Instance;
let owner: string;
let peer: string;

// the JSON of an answer, read field by field as each assertion needs
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fields = Record<string, any>;

interface Collection {
    id: string;
    name: string;
    primary?: boolean;
    components?: string[];
}

const ok = (res: ApiResponse, what: string) => {
    assert.equal(res.status, 200, `${what}: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body as Fields;
};
const path = (...parts: string[]) => `/v1/account/${ACCOUNT}/${parts.map(encodeURIComponent).join('/')}`;
const mentions = (text: string) => (hook: Webhook) => JSON.stringify(hook.data || {}).includes(text);

/** A request to the emulator's DAV server as a user of it, the way that user's other devices would write */
function dav(user: string, method: string, target: string, body?: string, headers: Record<string, string> = {}) {
    return fetch(new URL(target, imapkit.davUrl!), {
        method,
        headers: { Authorization: 'Basic ' + Buffer.from(`${user}:${user === owner ? 'pass1' : 'pass2'}`).toString('base64'), ...headers },
        body
    });
}

/** The emulator's collections of a user, as the provider keeps them */
const providerCollections = async (user: string, kind: string) =>
    (await imapkit.rest('GET', `/v1/accounts/${encodeURIComponent(user)}/pim/collections?kind=${kind}`)) as Collection[];

const ICS = (uid: string, lines: string[]) =>
    [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Conformance//EN',
        'BEGIN:VEVENT',
        `UID:${uid}`,
        'DTSTAMP:20270101T000000Z',
        ...lines,
        'END:VEVENT',
        'END:VCALENDAR',
        ''
    ].join('\r\n');

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 2, userPattern: 'user{n}@example.com', options: { dav: { port: 0, host: '127.0.0.1' } } });
    owner = imapkit.user(1).user;
    peer = imapkit.user(2).user;
    webhooks = await startWebhookReceiver();
    instance = await startInstance({
        settings: {
            webhooksEnabled: true,
            webhooks: webhooks.url,
            webhookEvents: ['*'],
            calendarSyncInterval: 60,
            contactSyncInterval: 60
        },
        env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate }
    });
    const created = await instance.api('POST', '/v1/account', {
        ...imapkit.account(1),
        account: ACCOUNT,
        name: 'PIM over DAV',
        calendarSync: true,
        contactSync: true,
        taskSync: true,
        dav: { caldavUrl: imapkit.davUrl + '/dav/', carddavUrl: imapkit.davUrl + '/dav/' }
    });
    ok(created, 'account');
    await webhooks.waitFor('accountInitialized', ACCOUNT, undefined, 90000);
    await waitForFirstRound(instance, ACCOUNT);
});

after(async () => {
    await Promise.allSettled([instance?.stop(), webhooks?.close(), imapkit?.stop()]);
});

test('the sync settings are stored and read back', { skip }, async () => {
    ok(
        await instance.api('POST', '/v1/settings', { calendarSyncDefault: false, contactSyncDefault: false, taskSyncDefault: false, pimIndexLimit: 50000 }),
        'settings'
    );
    const read = ok(
        await instance.api(
            'GET',
            '/v1/settings?calendarSyncDefault=true&contactSyncDefault=true&taskSyncDefault=true&calendarSyncInterval=true&contactSyncInterval=true&pimIndexLimit=true'
        ),
        'settings'
    );
    assert.deepEqual(read, {
        calendarSyncDefault: false,
        contactSyncDefault: false,
        taskSyncDefault: false,
        calendarSyncInterval: 60,
        contactSyncInterval: 60,
        pimIndexLimit: 50000
    });
    // the smallest interval is a minute
    assert.equal((await instance.api('POST', '/v1/settings', { calendarSyncInterval: 5 })).status, 400);
});

test('the account reports its calendars, contacts and tasks status', { skip, timeout: 120000 }, async () => {
    const status = await waitUntil(async () => {
        const res = await instance.api('GET', path('calendar-contacts'));
        return res.status === 200 ? (res.body as Fields) : null;
    }, 'the calendar and contacts status');
    assert.ok(status && typeof status === 'object');
    assert.match(JSON.stringify(status), /calendar/);
});

test('calendars and events are created, read, changed, listed and deleted', { skip, timeout: 240000 }, async () => {
    const calendars = ok(await instance.api('GET', path('calendars')), 'calendars').calendars as Collection[];
    const primary = calendars.find(entry => entry.primary && entry.components?.includes('event')) || calendars[0];
    assert.ok(primary, JSON.stringify(calendars));

    const made = ok(await instance.api('POST', path('calendars'), { name: 'Projects', description: 'Work', timeZone: 'Europe/Tallinn' }), 'create calendar');
    assert.equal(made.name, 'Projects');
    assert.equal(ok(await instance.api('GET', path('calendar', made.id)), 'calendar').name, 'Projects');
    assert.equal(ok(await instance.api('PUT', path('calendar', made.id), { name: 'Projects 2027' }), 'rename').name, 'Projects 2027');

    const event = ok(
        await instance.api('POST', path('calendar', made.id, 'event'), {
            title: 'Kickoff',
            location: 'Room 1',
            start: { dateTime: '2027-03-10T09:00:00', timeZone: 'Europe/Tallinn' },
            end: { dateTime: '2027-03-10T10:00:00', timeZone: 'Europe/Tallinn' },
            recurrence: ['RRULE:FREQ=WEEKLY;COUNT=3']
        }),
        'create event'
    );
    assert.equal(event.title, 'Kickoff');
    assert.equal(event.start.dateTime.slice(0, 19), '2027-03-10T07:00:00', 'responses give the instant in UTC');
    assert.equal(ok(await instance.api('GET', path('calendar', made.id, 'event', event.id)), 'event').location, 'Room 1');
    assert.equal(
        ok(await instance.api('PUT', path('calendar', made.id, 'event', event.id) + '?scope=series', { location: 'Room 2' }), 'update').location,
        'Room 2'
    );

    // the series expanded into its occurrences, the third after the change to summer time at the same wall time
    const listed = ok(
        await instance.api('GET', path('calendar', made.id, 'events') + '?start=2027-03-01T00:00:00Z&end=2027-04-01T00:00:00Z&expand=true'),
        'events'
    );
    assert.deepEqual(
        (listed.events as { start: { dateTime: string } }[]).map(entry => entry.start.dateTime.slice(0, 16)),
        ['2027-03-10T07:00', '2027-03-17T07:00', '2027-03-24T07:00']
    );
    const everywhere = ok(await instance.api('GET', path('events') + '?start=2027-03-01T00:00:00Z&end=2027-04-01T00:00:00Z'), 'events of every calendar');
    assert.ok((everywhere.events as { title: string }[]).some(entry => entry.title === 'Kickoff'));

    const ics = await instance.api('GET', path('calendar', made.id, 'event', event.id, 'ics'));
    assert.equal(ics.status, 200);
    assert.match(String(ics.text ?? ics.body), /BEGIN:VCALENDAR[\s\S]*SUMMARY:Kickoff/);

    // the server keeps the files of an event itself (RFC 8607)
    const file = ok(
        await instance.api('POST', path('calendar', made.id, 'event', event.id, 'attachments'), {
            filename: 'agenda.txt',
            contentType: 'text/plain',
            content: Buffer.from('1. Budget').toString('base64')
        }),
        'add attachment'
    );
    const files = ok(await instance.api('GET', path('calendar', made.id, 'event', event.id, 'attachments')), 'attachments').attachments as {
        id: string;
        filename: string;
    }[];
    assert.deepEqual(
        files.map(entry => [entry.id, entry.filename]),
        [[file.id, 'agenda.txt']]
    );
    const read = await instance.api('GET', path('calendar', made.id, 'event', event.id, 'attachment', file.id));
    assert.equal(read.status, 200);
    assert.match(String(read.text ?? JSON.stringify(read.body)), /1\. Budget|MS4gQnVkZ2V0/);
    ok(await instance.api('DELETE', path('calendar', made.id, 'event', event.id, 'attachment', file.id)), 'delete attachment');
    assert.deepEqual(ok(await instance.api('GET', path('calendar', made.id, 'event', event.id, 'attachments')), 'attachments').attachments, []);

    const imported = ok(
        await instance.api('POST', path('calendar', made.id, 'event', 'import'), {
            content: Buffer.from(ICS('imported@conformance', ['DTSTART:20270315T120000Z', 'DTEND:20270315T130000Z', 'SUMMARY:Imported'])).toString('base64')
        }),
        'import'
    );
    assert.equal(imported.title, 'Imported');

    const busy = ok(
        await instance.api('POST', path('freebusy'), { start: '2027-03-10T00:00:00Z', end: '2027-03-11T00:00:00Z', addresses: [owner] }),
        'freebusy'
    );
    assert.match(JSON.stringify(busy.schedules), /2027-03-10T07:00/);

    ok(await instance.api('DELETE', path('calendar', made.id, 'event', imported.id)), 'delete event');
    assert.equal((await instance.api('GET', path('calendar', made.id, 'event', imported.id))).status, 404);
    ok(await instance.api('DELETE', path('calendar', made.id)), 'delete calendar');
    assert.equal((await instance.api('GET', path('calendar', made.id))).status, 404);
});

test('a meeting another user of the server schedules is announced, answered, changed and cancelled', { skip, timeout: 4 * ROUND }, async () => {
    // the other user invites the account from a device of its own; the server delivers the invitation
    const peerCalendar = (await providerCollections(peer, 'calendar'))[0];
    const target = `/dav/calendars/${peer}/${peerCalendar.id}/review.ics`;
    const meeting = (summary: string, extra: string[] = []) =>
        ICS('review@conformance', [
            'DTSTART:20270320T090000Z',
            'DTEND:20270320T100000Z',
            `SUMMARY:${summary}`,
            `ORGANIZER:mailto:${peer}`,
            `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${peer}`,
            `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${owner}`,
            ...extra
        ]);
    assert.equal((await dav(peer, 'PUT', target, meeting('Review'), { 'Content-Type': 'text/calendar' })).status, 201);
    const announced = await webhooks.waitFor('calendarEventNew', ACCOUNT, mentions('Review'), ROUND);
    const calendar = String((announced.data as Record<string, unknown>).calendar);
    const id = String((announced.data as Record<string, unknown>).id);

    const answered = ok(await instance.api('POST', path('calendar', calendar, 'event', id, 'rsvp'), { status: 'accepted' }), 'rsvp');
    assert.equal(answered.self?.status, 'accepted');
    // the server carried the answer to the organizer's copy
    const peerCopy = (
        (await imapkit.rest('GET', `/v1/accounts/${encodeURIComponent(peer)}/pim/collections/${peerCalendar.id}/items`)) as { data: Fields }[]
    ).find(entry => entry.data.uid === 'review@conformance')!;
    assert.equal(peerCopy.data.attendees.find((entry: { address: string }) => entry.address === owner).response, 'accepted');

    // the organizer changes it, then deletes it, which cancels the account's copy
    const current = await (await dav(peer, 'GET', target)).text();
    assert.equal((await dav(peer, 'PUT', target, current.replace('SUMMARY:Review', 'SUMMARY:Review moved'), { 'Content-Type': 'text/calendar' })).status, 204);
    await webhooks.waitFor('calendarEventUpdated', ACCOUNT, hook => mentions(id)(hook) && mentions('Review moved')(hook), ROUND);
    // a cancelled meeting is gone from the account's calendar as far as the API tells
    assert.equal((await dav(peer, 'DELETE', target)).status, 204);
    await webhooks.waitFor('calendarEventDeleted', ACCOUNT, mentions(id), ROUND);
});

test('calendars, address books and task lists made and removed on the server are announced', { skip, timeout: 3 * ROUND }, async () => {
    const base = `/v1/accounts/${encodeURIComponent(owner)}/pim/collections`;
    const calendar = (await imapkit.rest('POST', base, { kind: 'calendar', name: 'Shared later' })) as Collection;
    const book = (await imapkit.rest('POST', base, { kind: 'addressbook', name: 'Suppliers' })) as Collection;
    const list = (await imapkit.rest('POST', base, { kind: 'tasklist', name: 'Errands' })) as Collection;
    await webhooks.waitFor('calendarNew', ACCOUNT, mentions('Shared later'), ROUND);
    await webhooks.waitFor('addressBookNew', ACCOUNT, mentions('Suppliers'), ROUND);
    await webhooks.waitFor('taskListNew', ACCOUNT, mentions('Errands'), ROUND);
    // the provider removes them (over DAV, which names a collection by its path)
    assert.equal((await dav(owner, 'DELETE', `/dav/calendars/${owner}/${calendar.id}/`)).status, 204);
    assert.equal((await dav(owner, 'DELETE', `/dav/addressbooks/${owner}/${book.id}/`)).status, 204);
    assert.equal((await dav(owner, 'DELETE', `/dav/calendars/${owner}/${list.id}/`)).status, 204);
    await webhooks.waitFor('calendarDeleted', ACCOUNT, undefined, ROUND);
    await webhooks.waitFor('addressBookDeleted', ACCOUNT, undefined, ROUND);
    await webhooks.waitFor('taskListDeleted', ACCOUNT, undefined, ROUND);
});

test('address books and contacts are created, read, changed, searched and deleted', { skip, timeout: 3 * ROUND }, async () => {
    const books = ok(await instance.api('GET', path('addressbooks')), 'address books').addressBooks as Collection[];
    assert.ok(books.length >= 1);
    const book = ok(await instance.api('POST', path('addressbooks'), { name: 'Partners' }), 'create address book');
    assert.equal(ok(await instance.api('GET', path('addressbook', book.id)), 'address book').name, 'Partners');
    assert.equal(ok(await instance.api('PUT', path('addressbook', book.id), { name: 'Partners 2027' }), 'rename').name, 'Partners 2027');

    const contact = ok(
        await instance.api('POST', path('addressbook', book.id, 'contact'), {
            name: { given: 'Ada', family: 'Lovelace' },
            emails: [{ address: 'ada@example.org' }],
            notes: 'Analyst'
        }),
        'create contact'
    );
    assert.equal(ok(await instance.api('GET', path('addressbook', book.id, 'contact', contact.id)), 'contact').name.given, 'Ada');
    assert.equal(ok(await instance.api('PUT', path('addressbook', book.id, 'contact', contact.id), { notes: 'Engine' }), 'update').notes, 'Engine');
    const vcf = await instance.api('GET', path('addressbook', book.id, 'contact', contact.id, 'vcf'));
    assert.equal(vcf.status, 200);
    assert.match(String(vcf.text ?? vcf.body), /BEGIN:VCARD[\s\S]*ada@example\.org/i);

    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    ok(
        await instance.api('PUT', path('addressbook', book.id, 'contact', contact.id, 'photo'), { contentType: 'image/png', content: png.toString('base64') }),
        'photo'
    );
    assert.equal((await instance.api('GET', path('addressbook', book.id, 'contact', contact.id, 'photo'))).status, 200);
    ok(await instance.api('DELETE', path('addressbook', book.id, 'contact', contact.id, 'photo')), 'delete photo');

    const imported = (
        ok(
            await instance.api('POST', path('addressbook', book.id, 'contacts', 'import'), {
                content: Buffer.from('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Grace Hopper\r\nN:Hopper;Grace;;;\r\nEMAIL:grace@example.org\r\nEND:VCARD\r\n').toString(
                    'base64'
                )
            }),
            'import contact'
        ).contacts as Fields[]
    )[0];
    const listed = ok(await instance.api('GET', path('addressbook', book.id, 'contacts')), 'contacts').contacts as { id: string }[];
    assert.deepEqual(listed.map(entry => entry.id).sort(), [contact.id, imported.id].sort());
    const found = ok(await instance.api('GET', path('contacts', 'search') + '?q=grace'), 'search').contacts as { id: string }[];
    assert.ok(found.some(entry => entry.id === imported.id));

    ok(await instance.api('DELETE', path('addressbook', book.id, 'contact', imported.id)), 'delete contact');
    assert.equal((await instance.api('GET', path('addressbook', book.id, 'contact', imported.id))).status, 404);

    // a contact made, changed and removed on another device of the user is announced
    const providerBook = (await providerCollections(owner, 'addressbook'))[0];
    const added = (await imapkit.rest('POST', `/v1/accounts/${encodeURIComponent(owner)}/pim/collections/${providerBook.id}/items`, {
        displayName: 'Katherine Johnson',
        givenName: 'Katherine',
        surname: 'Johnson'
    })) as { id: string };
    await webhooks.waitFor('contactNew', ACCOUNT, mentions('Katherine'), ROUND);
    await imapkit.rest('PUT', `/v1/accounts/${encodeURIComponent(owner)}/pim/items/${added.id}`, { jobTitle: 'Mathematician' });
    await webhooks.waitFor('contactUpdated', ACCOUNT, undefined, ROUND);
    await imapkit.rest('DELETE', `/v1/accounts/${encodeURIComponent(owner)}/pim/items/${added.id}`);
    await webhooks.waitFor('contactDeleted', ACCOUNT, undefined, ROUND);

    ok(await instance.api('DELETE', path('addressbook', book.id)), 'delete address book');
});

test('task lists and tasks are created, read, changed, listed and deleted', { skip, timeout: 3 * ROUND }, async () => {
    const lists = ok(await instance.api('GET', path('tasklists')), 'task lists').taskLists as Collection[];
    assert.ok(lists.length >= 1);
    const list = ok(await instance.api('POST', path('tasklists'), { name: 'Release' }), 'create task list');
    assert.equal(ok(await instance.api('GET', path('tasklist', list.id)), 'task list').name, 'Release');
    assert.equal(ok(await instance.api('PUT', path('tasklist', list.id), { name: 'Release 2027' }), 'rename').name, 'Release 2027');

    const task = ok(
        await instance.api('POST', path('tasklist', list.id, 'task'), { title: 'Tag the build', due: { date: '2027-03-12' }, priority: 'high' }),
        'create task'
    );
    assert.equal(ok(await instance.api('GET', path('tasklist', list.id, 'task', task.id)), 'task').title, 'Tag the build');
    assert.equal(ok(await instance.api('PUT', path('tasklist', list.id, 'task', task.id), { status: 'completed' }), 'update').status, 'completed');
    const listed = ok(await instance.api('GET', path('tasklist', list.id, 'tasks') + '?showCompleted=true'), 'tasks').tasks as { id: string }[];
    assert.deepEqual(
        listed.map(entry => entry.id),
        [task.id]
    );
    ok(await instance.api('DELETE', path('tasklist', list.id, 'task', task.id)), 'delete task');
    assert.equal((await instance.api('GET', path('tasklist', list.id, 'task', task.id))).status, 404);
    ok(await instance.api('DELETE', path('tasklist', list.id)), 'delete task list');

    // a task made, changed and removed on another device of the user is announced
    const providerList = (await providerCollections(owner, 'tasklist'))[0];
    const added = (await imapkit.rest('POST', `/v1/accounts/${encodeURIComponent(owner)}/pim/collections/${providerList.id}/items`, {
        title: 'Water the plants',
        status: 'notStarted'
    })) as { id: string };
    await webhooks.waitFor('taskNew', ACCOUNT, mentions('Water the plants'), ROUND);
    await imapkit.rest('PUT', `/v1/accounts/${encodeURIComponent(owner)}/pim/items/${added.id}`, { status: 'completed' });
    await webhooks.waitFor('taskUpdated', ACCOUNT, undefined, ROUND);
    await imapkit.rest('DELETE', `/v1/accounts/${encodeURIComponent(owner)}/pim/items/${added.id}`);
    await webhooks.waitFor('taskDeleted', ACCOUNT, undefined, ROUND);
});

test('a meeting invitation received by email is read and answered', { skip, timeout: 180000 }, async () => {
    const invitation = ICS('emailed@conformance', [
        'DTSTART:20270401T090000Z',
        'DTEND:20270401T100000Z',
        'SUMMARY:Emailed meeting',
        'ORGANIZER:mailto:boss@example.net',
        `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${owner}`
    ]).replace('VERSION:2.0', 'VERSION:2.0\r\nMETHOD:REQUEST');
    const raw = [
        'From: Boss <boss@example.net>',
        `To: ${owner}`,
        'Subject: Invitation: Emailed meeting',
        'Message-ID: <emailed-invitation@conformance>',
        'MIME-Version: 1.0',
        'Content-Type: text/calendar; method=REQUEST; charset=utf-8',
        '',
        invitation
    ].join('\r\n');
    await imapkit.deliver(owner, 'INBOX', raw);
    const message = await waitForMessage(instance, ACCOUNT, 'INBOX', entry => entry.subject === 'Invitation: Emailed meeting', 120000);
    const read = ok(await instance.api('GET', path('message', message.id, 'invitations')), 'invitations').invitations as Fields[];
    assert.equal(read.length, 1);
    assert.match(JSON.stringify(read[0]), /emailed@conformance/);
    const answer = ok(await instance.api('POST', path('message', message.id, 'rsvp'), { status: 'tentative' }), 'rsvp by email');
    assert.equal(answer.uid, 'emailed@conformance');
    assert.equal(answer.status, 'tentative');
    // with calendar access the account's calendar answers (the server schedules), so no email is queued
    assert.equal(answer.calendarUpdated, true, JSON.stringify(answer));
});

test('the admin pages show the calendars, contacts and tasks of the account', { skip, timeout: 120000 }, async () => {
    const calendar = ((ok(await instance.api('GET', path('calendars')), 'calendars').calendars as Collection[]) || [])[0];
    const event = ok(
        await instance.api('POST', path('calendar', calendar.id, 'event'), {
            title: 'Shown in the admin',
            start: { dateTime: '2027-05-03T09:00:00Z' },
            end: { dateTime: '2027-05-03T10:00:00Z' }
        }),
        'event'
    );
    const book = (ok(await instance.api('GET', path('addressbooks')), 'address books').addressBooks as Collection[])[0];
    const contact = ok(await instance.api('POST', path('addressbook', book.id, 'contact'), { name: { given: 'Shown', family: 'Admin' } }), 'contact');

    const browser = await openAdminBrowser(instance.baseUrl);
    try {
        const page = await browser.page();
        for (const [target, text] of [
            [`/admin/accounts/${ACCOUNT}/calendars`, calendar.name],
            [`/admin/accounts/${ACCOUNT}/calendar/${encodeURIComponent(calendar.id)}/event/${encodeURIComponent(event.id)}`, 'Shown in the admin'],
            [`/admin/accounts/${ACCOUNT}/contacts`, book.name],
            [`/admin/accounts/${ACCOUNT}/addressbook/${encodeURIComponent(book.id)}/contact/${encodeURIComponent(contact.id)}`, 'Shown'],
            [`/admin/accounts/${ACCOUNT}/tasks`, 'Tasks']
        ]) {
            const res = await page.goto(target);
            assert.equal(res?.status(), 200, target);
            await page.getByText(text, { exact: false }).first().waitFor();
        }
        assert.deepEqual(browser.takeErrors(), []);
    } finally {
        await browser.close();
    }
});

test('a collection whose changes the server can no longer report is synced again and announced', { skip, timeout: 8 * ROUND }, async () => {
    // the emulator's change log keeps 10000 entries: changing one item more often than that leaves every sync token of
    // the account older than the log, so each collection answers that its token is no longer valid
    const calendar = (await providerCollections(owner, 'calendar'))[0];
    const churn = (await imapkit.rest('POST', `/v1/accounts/${encodeURIComponent(owner)}/pim/collections/${calendar.id}/items`, {
        title: 'Churn',
        start: '2027-06-01T09:00:00.000Z',
        end: '2027-06-01T10:00:00.000Z',
        timeZone: 'UTC',
        allDay: false
    })) as { id: string };
    // a round that runs during a burst gets a token the rest of that burst may not push out of the log, so the bursts
    // go on until every feature has been reset; the burst after any round leaves that round's token behind
    const RESETS = ['calendarReset', 'addressBookReset', 'taskListReset'];
    const missing = () => RESETS.filter(event => !webhooks.received().some(hook => hook.account === ACCOUNT && hook.event === event));
    for (let burst = 0; burst < 4 && missing().length; burst++) {
        let next = 0;
        const worker = async () => {
            while (next < 10001) {
                const i = next++;
                await imapkit.rest('PUT', `/v1/accounts/${encodeURIComponent(owner)}/pim/items/${churn.id}`, { location: `Room ${burst}-${i}` });
            }
        };
        await Promise.all(Array.from({ length: 16 }, worker));
        await waitUntil(async () => !missing().length, 'every feature reset', ROUND).catch(() => undefined);
    }
    assert.deepEqual(missing(), []);
});

test('an account past the index limit stops syncing that feature and says so', { skip, timeout: 2 * ROUND }, async () => {
    ok(await instance.api('POST', '/v1/settings', { pimIndexLimit: 100 }), 'settings');
    try {
        const book = (await providerCollections(owner, 'addressbook'))[0];
        for (let i = 0; i < 101; i++) {
            await imapkit.rest('POST', `/v1/accounts/${encodeURIComponent(owner)}/pim/collections/${book.id}/items`, { displayName: `Bulk ${i}` });
        }
        const stopped = await webhooks.waitFor('pimSyncError', ACCOUNT, undefined, ROUND);
        assert.equal((stopped.data as Fields).feature, 'contacts');
        assert.equal((stopped.data as Fields).code, 'IndexLimitExceeded');
    } finally {
        await instance.api('POST', '/v1/settings', { pimIndexLimit: 50000 });
    }
});
