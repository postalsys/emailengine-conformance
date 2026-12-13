// The provider contract: read-only checks of the Gmail API, Google Calendar, Tasks and People, and Microsoft Graph mail
// responses EmailEngine depends on,
// run against ImapKit's emulators on every run and against the real APIs in the scheduled live workflow
// (.github/workflows/live.yml, CONTRACT_TARGET=live). The same assertions on both sides are what keep the emulators
// honest: when Google or Microsoft change a shape EmailEngine reads, the live run fails while the emulated scenarios still
// pass, and the emulator is fixed to match.
//
// Live needs GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN and GMAIL_ACCOUNT_EMAIL (a user account with
// at least one message, authorized for read access to its calendar, contacts and tasks as well), and OUTLOOK_CLIENT_ID, OUTLOOK_CLIENT_SECRET, OUTLOOK_TENANT_ID and OUTLOOK_ACCOUNT_EMAIL (an
// app with the Mail.Read, Calendars.Read, Contacts.Read and Tasks.Read.All application permissions). The Graph calendar,
// contacts and tasks checks run through that app and also through OUTLOOK_DELEGATED_CLIENT_ID,
// OUTLOOK_DELEGATED_CLIENT_SECRET and OUTLOOK_DELEGATED_REFRESH_TOKEN (a delegated sign-in of the same mailbox with
// Calendars.Read, Contacts.Read and Tasks.Read). OUTLOOK_SHARED_EMAIL names a shared mailbox both of them can read (the
// delegated sign-in through Full Access and Mail.Read.Shared); ImapKit's Graph emulator grants no other user's mailbox,
// so those checks run live only. Nothing is changed in any mailbox. No EmailEngine build is needed.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';

const LIVE = process.env.CONTRACT_TARGET === 'live';
const LIVE_GMAIL = ['GMAIL_CLIENT_ID', 'GMAIL_CLIENT_SECRET', 'GMAIL_REFRESH_TOKEN', 'GMAIL_ACCOUNT_EMAIL'];
const LIVE_OUTLOOK = ['OUTLOOK_CLIENT_ID', 'OUTLOOK_CLIENT_SECRET', 'OUTLOOK_TENANT_ID', 'OUTLOOK_ACCOUNT_EMAIL'];
const missing = (names: string[]) => names.filter(name => !process.env[name]);
const skipGmail = LIVE && missing(LIVE_GMAIL).length ? `live Gmail needs ${missing(LIVE_GMAIL).join(', ')}` : false;
const skipOutlook = LIVE && missing(LIVE_OUTLOOK).length ? `live Graph needs ${missing(LIVE_OUTLOOK).join(', ')}` : false;
const LIVE_DELEGATED = ['OUTLOOK_TENANT_ID', 'OUTLOOK_DELEGATED_CLIENT_ID', 'OUTLOOK_DELEGATED_CLIENT_SECRET', 'OUTLOOK_DELEGATED_REFRESH_TOKEN'];
const skipDelegated = LIVE && missing(LIVE_DELEGATED).length ? `live Graph calendars need ${missing(LIVE_DELEGATED).join(', ')}` : false;
const skipShared = !LIVE
    ? "ImapKit's Graph emulator grants no other user's mailbox"
    : missing(['OUTLOOK_SHARED_EMAIL']).length
      ? 'live shared mailbox checks need OUTLOOK_SHARED_EMAIL'
      : false;

const CLIENT_ID = 'emailengine-conformance';
const CLIENT_SECRET = 'conformance-secret';
const REDIRECT = 'http://127.0.0.1:3000/oauth';
const USER = 'user1@example.com';

// response bodies, read member by member
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Target {
    gmailBase: string;
    calendarBase: string;
    tasksBase: string;
    peopleBase: string;
    gmailToken: string;
    graphBase: string;
    graphToken: string;
    graphUser: string;
    graphMeToken: string;
}

let imapkit: ImapKit | undefined;
let target: Target;

async function form(url: string | URL, fields: Record<string, string>): Promise<Json> {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    return body;
}

/** An access token through the emulator's authorization code flow */
async function emulatorToken(authorizePath: string, tokenPath: string, scope: string): Promise<string> {
    const authorize = new URL(authorizePath, imapkit!.oauthUrl!);
    authorize.search = new URLSearchParams({ response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT, scope, login_hint: USER }).toString();
    const consent = await fetch(authorize, { redirect: 'manual' });
    const code = new URL(consent.headers.get('location') || 'http://invalid/').searchParams.get('code') || '';
    assert.ok(code, `no authorization code: ${consent.status}`);
    return (
        await form(new URL(tokenPath, imapkit!.oauthUrl!), {
            grant_type: 'authorization_code',
            code,
            redirect_uri: REDIRECT,
            client_id: CLIENT_ID,
            client_secret: CLIENT_SECRET
        })
    ).access_token;
}

before(async () => {
    if (LIVE) {
        target = {
            gmailBase: 'https://gmail.googleapis.com/gmail/v1/users/me/',
            calendarBase: 'https://www.googleapis.com/calendar/v3/',
            tasksBase: 'https://tasks.googleapis.com/tasks/v1/',
            peopleBase: 'https://people.googleapis.com/v1/',
            gmailToken: skipGmail
                ? ''
                : (
                      await form('https://oauth2.googleapis.com/token', {
                          grant_type: 'refresh_token',
                          refresh_token: process.env.GMAIL_REFRESH_TOKEN!,
                          client_id: process.env.GMAIL_CLIENT_ID!,
                          client_secret: process.env.GMAIL_CLIENT_SECRET!
                      })
                  ).access_token,
            graphBase: 'https://graph.microsoft.com/v1.0/',
            graphToken: skipOutlook
                ? ''
                : (
                      await form(`https://login.microsoftonline.com/${process.env.OUTLOOK_TENANT_ID}/oauth2/v2.0/token`, {
                          grant_type: 'client_credentials',
                          client_id: process.env.OUTLOOK_CLIENT_ID!,
                          client_secret: process.env.OUTLOOK_CLIENT_SECRET!,
                          scope: 'https://graph.microsoft.com/.default'
                      })
                  ).access_token,
            graphUser: process.env.OUTLOOK_ACCOUNT_EMAIL || '',
            graphMeToken: skipDelegated
                ? ''
                : (
                      await form(`https://login.microsoftonline.com/${process.env.OUTLOOK_TENANT_ID}/oauth2/v2.0/token`, {
                          grant_type: 'refresh_token',
                          refresh_token: process.env.OUTLOOK_DELEGATED_REFRESH_TOKEN!,
                          client_id: process.env.OUTLOOK_DELEGATED_CLIENT_ID!,
                          client_secret: process.env.OUTLOOK_DELEGATED_CLIENT_SECRET!
                      })
                  ).access_token
        };
        return;
    }
    imapkit = await startImapKit({
        users: 1,
        userPattern: 'user{n}@example.com',
        options: {
            storage: {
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
            },
            oauth: { google: true, microsoft: true, consent: 'approve', clients: { [CLIENT_ID]: { secret: CLIENT_SECRET, redirectUris: [REDIRECT] } } }
        }
    });
    await imapkit.deliver(
        USER,
        'INBOX',
        `From: sender@example.com\r\nTo: ${USER}\r\nSubject: Contract\r\nDate: Mon, 7 Dec 2026 09:00:00 +0000\r\n\r\nHello\r\n`
    );
    target = {
        gmailBase: new URL('/gmail/v1/users/me/', imapkit.oauthUrl!).toString(),
        calendarBase: new URL('/calendar/v3/', imapkit.oauthUrl!).toString(),
        tasksBase: new URL('/tasks/v1/', imapkit.oauthUrl!).toString(),
        peopleBase: new URL('/v1/', imapkit.oauthUrl!).toString(),
        gmailToken: await emulatorToken(
            '/o/oauth2/v2/auth',
            '/token',
            ['openid', 'email', 'gmail.readonly', 'calendar.readonly', 'contacts.readonly', 'tasks.readonly']
                .map(scope => (scope.includes('.') ? `https://www.googleapis.com/auth/${scope}` : scope))
                .join(' ')
        ),
        graphBase: new URL('/v1.0/', imapkit.oauthUrl!).toString(),
        // stands in for the application token: the same mailbox through users/{the user}/
        graphToken: await emulatorToken(
            '/common/oauth2/v2.0/authorize',
            '/common/oauth2/v2.0/token',
            ['openid', 'Mail.Read', 'Calendars.Read', 'Contacts.Read', 'Tasks.Read']
                .map(scope => (scope === 'openid' ? scope : `https://graph.microsoft.com/${scope}`))
                .join(' ')
        ),
        graphUser: USER,
        graphMeToken: await emulatorToken(
            '/common/oauth2/v2.0/authorize',
            '/common/oauth2/v2.0/token',
            ['openid', 'Calendars.Read', 'Contacts.Read', 'Tasks.Read']
                .map(scope => (scope === 'openid' ? scope : `https://graph.microsoft.com/${scope}`))
                .join(' ')
        )
    };
});

after(async () => {
    await imapkit?.stop();
});

async function get(base: string, token: string, path: string): Promise<{ status: number; body: Json }> {
    const res = await fetch(new URL(path, base), { headers: { Authorization: `Bearer ${token}` } });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
}
const gmail = (path: string) => get(target.gmailBase, target.gmailToken, path);
// Calendar, Tasks and People take the Gmail token: the account authorized all of them at once
const calendar = (path: string) => get(target.calendarBase, target.gmailToken, path);
const tasks = (path: string) => get(target.tasksBase, target.gmailToken, path);
const people = (path: string) => get(target.peopleBase, target.gmailToken, path);

/** A Google error object whose code repeats the HTTP status */
function assertGoogleError(response: { status: number; body: Json }, statuses: number[]) {
    assert.ok(statuses.includes(response.status), `status ${response.status}: ${JSON.stringify(response.body)}`);
    assert.equal(response.body.error.code, response.status);
    assert.equal(typeof response.body.error.message, 'string');
}
const graph = (path: string) => get(target.graphBase, target.graphToken, `users/${encodeURIComponent(target.graphUser)}/${path}`);
// Calendars, contacts and tasks of the signed-in user, through the delegated token
const graphMe = (path: string) => get(target.graphBase, target.graphMeToken, `me/${path}`);
// The same requests through the application token, as EmailEngine's application access makes them
const ACCESS: [string, (path: string) => Promise<{ status: number; body: Json }>, string | false][] = [
    ['delegated', graphMe, skipDelegated],
    ['application', graph, skipOutlook]
];
const sharedMailbox = () => encodeURIComponent(process.env.OUTLOOK_SHARED_EMAIL || '');

/** A Graph error object; an id Graph cannot parse is a 400, a well-formed unknown one a 404 */
function assertGraphError(response: { status: number; body: Json }) {
    assert.ok([400, 404].includes(response.status), `status ${response.status}: ${JSON.stringify(response.body)}`);
    assert.equal(typeof response.body.error.code, 'string');
    assert.equal(typeof response.body.error.message, 'string');
}

test('Gmail: the profile carries the address, the counters and a history id', { skip: skipGmail }, async () => {
    const { status, body } = await gmail('profile');
    assert.equal(status, 200);
    assert.match(body.emailAddress, /@/);
    assert.equal(typeof body.messagesTotal, 'number');
    assert.equal(typeof body.threadsTotal, 'number');
    assert.match(body.historyId, /^\d+$/, 'historyId is a string of digits');
});

test('Gmail: labels list the system labels EmailEngine maps to folders', { skip: skipGmail }, async () => {
    const { status, body } = await gmail('labels');
    assert.equal(status, 200);
    const system = new Map((body.labels as Json[]).filter(label => label.type === 'system').map(label => [label.id, label]));
    for (const id of ['INBOX', 'SENT', 'DRAFT', 'TRASH', 'SPAM', 'UNREAD', 'STARRED']) {
        assert.ok(system.has(id), `system label ${id}`);
    }
    assert.equal(system.get('INBOX').name, 'INBOX');
});

test('Gmail: a message list and a message in metadata format have the members EmailEngine reads', { skip: skipGmail }, async () => {
    const listed = await gmail('messages?maxResults=1');
    assert.equal(listed.status, 200);
    assert.equal(typeof listed.body.resultSizeEstimate, 'number');
    assert.ok(Array.isArray(listed.body.messages) && listed.body.messages.length === 1, 'the account has a message');
    const { id, threadId } = listed.body.messages[0];
    assert.ok(id && threadId);

    const message = await gmail(`messages/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From`);
    assert.equal(message.status, 200);
    assert.equal(message.body.id, id);
    assert.equal(message.body.threadId, threadId);
    assert.ok(Array.isArray(message.body.labelIds));
    assert.match(message.body.internalDate, /^\d+$/, 'internalDate is milliseconds as a string');
    assert.match(message.body.historyId, /^\d+$/);
    assert.equal(typeof message.body.sizeEstimate, 'number');
    assert.ok(Array.isArray(message.body.payload.headers));
    for (const header of message.body.payload.headers) {
        assert.equal(typeof header.name, 'string');
        assert.equal(typeof header.value, 'string');
    }
});

test('Gmail: history from the current id is empty but carries the id, and an unknown message is a 404 error object', { skip: skipGmail }, async () => {
    const historyId = (await gmail('profile')).body.historyId;
    const history = await gmail(`history?startHistoryId=${historyId}`);
    assert.equal(history.status, 200);
    assert.match(history.body.historyId, /^\d+$/);
    assert.ok(!history.body.history || Array.isArray(history.body.history));

    const missingMessage = await gmail('messages/0000000000000000');
    assert.ok([400, 404].includes(missingMessage.status), `status ${missingMessage.status}`);
    assert.equal(missingMessage.body.error.code, missingMessage.status);
    assert.equal(typeof missingMessage.body.error.message, 'string');
});

test('Google Calendar: the calendar list has exactly one primary calendar, with ids, names and access roles', { skip: skipGmail }, async () => {
    const { status, body } = await calendar('users/me/calendarList');
    assert.equal(status, 200, JSON.stringify(body));
    assert.ok(Array.isArray(body.items) && body.items.length > 0);
    for (const item of body.items as Json[]) {
        assert.equal(typeof item.id, 'string');
        assert.equal(typeof item.summary, 'string');
        assert.ok(['owner', 'writer', 'reader', 'freeBusyReader'].includes(item.accessRole), `accessRole ${item.accessRole}`);
    }
    assert.equal((body.items as Json[]).filter(item => item.primary === true).length, 1, 'one primary calendar');
});

test(
    'Google Calendar: an event list of the primary calendar carries items and a token, and an unknown event is a 404 error object',
    { skip: skipGmail },
    async () => {
        const listed = await calendar('calendars/primary/events?maxResults=5&singleEvents=true');
        assert.equal(listed.status, 200, JSON.stringify(listed.body));
        assert.ok(Array.isArray(listed.body.items));
        assert.equal(typeof listed.body.timeZone, 'string');
        assert.ok(listed.body.nextSyncToken || listed.body.nextPageToken, 'a sync or page token');

        assertGoogleError(await calendar('calendars/primary/events/eeconformance0000000000'), [404]);
    }
);

test('Google Tasks: task lists carry ids, titles and update times, and an unknown list is a 404 error object', { skip: skipGmail }, async () => {
    const { status, body } = await tasks('users/@me/lists');
    assert.equal(status, 200, JSON.stringify(body));
    assert.ok(Array.isArray(body.items) && body.items.length > 0, 'the default task list');
    for (const item of body.items as Json[]) {
        assert.equal(typeof item.id, 'string');
        assert.equal(typeof item.title, 'string');
        assert.ok(!Number.isNaN(Date.parse(item.updated)), `updated ${item.updated}`);
    }

    // A well-formed id that names no list; Google answers a malformed one with 400 "Invalid task list ID"
    assertGoogleError(await tasks('lists/MTIzNDU2Nzg5MDEyMzQ1Njc4OTA/tasks'), [404]);
});

test('Google People: contact groups include My Contacts, and connections may leave out an empty list', { skip: skipGmail }, async () => {
    const groups = await people('contactGroups?pageSize=100');
    assert.equal(groups.status, 200, JSON.stringify(groups.body));
    for (const group of groups.body.contactGroups as Json[]) {
        assert.match(group.resourceName, /^contactGroups\//);
        assert.ok(['USER_CONTACT_GROUP', 'SYSTEM_CONTACT_GROUP'].includes(group.groupType), `groupType ${group.groupType}`);
    }
    assert.ok(
        (groups.body.contactGroups as Json[]).some(group => group.resourceName === 'contactGroups/myContacts'),
        'contactGroups/myContacts'
    );

    // Google answers an address book without contacts with {} and no connections member at all
    const connections = await people('people/me/connections?personFields=names,emailAddresses&pageSize=5');
    assert.equal(connections.status, 200, JSON.stringify(connections.body));
    assert.ok(connections.body.connections === undefined || Array.isArray(connections.body.connections));
    for (const person of connections.body.connections || []) {
        assert.match(person.resourceName, /^people\//);
        assert.equal(typeof person.etag, 'string');
    }
});

test('Graph: mail folders carry ids, names and counts, and the well-known inbox resolves', { skip: skipOutlook }, async () => {
    const folders = await graph('mailFolders?$top=50');
    assert.equal(folders.status, 200, JSON.stringify(folders.body));
    assert.ok(Array.isArray(folders.body.value) && folders.body.value.length > 0);
    for (const folder of folders.body.value) {
        assert.equal(typeof folder.id, 'string');
        assert.equal(typeof folder.displayName, 'string');
        assert.equal(typeof folder.totalItemCount, 'number');
        assert.equal(typeof folder.unreadItemCount, 'number');
    }
    const inbox = await graph('mailFolders/inbox');
    assert.equal(inbox.status, 200);
    assert.ok(
        folders.body.value.some((folder: Json) => folder.id === inbox.body.id),
        'the inbox is among the folders'
    );
});

test('Graph: messages honour $select, $top and a receivedDateTime filter', { skip: skipOutlook }, async () => {
    const since = new Date(Date.now() - 10 * 365 * 24 * 3600 * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
    const listed = await graph(
        `mailFolders/inbox/messages?$top=1&$select=id,subject,receivedDateTime,isRead,parentFolderId&$filter=${encodeURIComponent(`receivedDateTime ge ${since}`)}`
    );
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.ok(Array.isArray(listed.body.value) && listed.body.value.length === 1, 'the inbox has a message');
    const message = listed.body.value[0];
    assert.deepEqual(
        Object.keys(message)
            .filter(key => !key.startsWith('@odata'))
            .sort(),
        ['id', 'isRead', 'parentFolderId', 'receivedDateTime', 'subject']
    );
    assert.match(message.receivedDateTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, 'whole seconds, UTC');
});

test('Graph: the folder hierarchy delta EmailEngine follows answers a link, and an unknown message is an error object', { skip: skipOutlook }, async () => {
    // the folder tracking of EmailEngine's Graph client (outlookMailFoldersDeltaUrl)
    const delta = await graph('mailFolders/delta');
    assert.equal(delta.status, 200, JSON.stringify(delta.body));
    assert.ok(Array.isArray(delta.body.value));
    assert.ok(delta.body['@odata.deltaLink'] || delta.body['@odata.nextLink'], 'a delta or next link');

    const missingMessage = await graph('messages/AAMkAGI2THVSAAA%3D');
    assert.ok(missingMessage.status >= 400 && missingMessage.status < 500, `status ${missingMessage.status}`);
    assert.equal(typeof missingMessage.body.error.code, 'string');
    assert.equal(typeof missingMessage.body.error.message, 'string');
});

for (const [access, call, skip] of ACCESS) {
    test(`Graph (${access}): calendars carry ids, names and write access, with exactly one default calendar`, { skip }, async () => {
        const { status, body } = await call('calendars?$top=50');
        assert.equal(status, 200, JSON.stringify(body));
        assert.ok(Array.isArray(body.value) && body.value.length > 0);
        for (const calendar of body.value as Json[]) {
            assert.equal(typeof calendar.id, 'string');
            assert.equal(typeof calendar.name, 'string');
            assert.equal(typeof calendar.canEdit, 'boolean');
        }
        assert.equal((body.value as Json[]).filter(calendar => calendar.isDefaultCalendar === true).length, 1, 'one default calendar');

        const events = await call('calendar/events?$top=5');
        assert.equal(events.status, 200, JSON.stringify(events.body));
        assert.ok(Array.isArray(events.body.value));
        assertGraphError(await call('events/AAMkAGI2THVSAAA='));
    });

    test(`Graph (${access}): contact folders and contacts are lists, possibly empty`, { skip }, async () => {
        for (const path of ['contactFolders', 'contacts?$top=5']) {
            const { status, body } = await call(path);
            assert.equal(status, 200, `${path}: ${JSON.stringify(body)}`);
            assert.ok(Array.isArray(body.value), path);
        }
    });

    test(`Graph (${access}): To Do lists include the default list, and an unknown list is an error object`, { skip }, async () => {
        const { status, body } = await call('todo/lists');
        assert.equal(status, 200, JSON.stringify(body));
        for (const list of body.value as Json[]) {
            assert.equal(typeof list.id, 'string');
            assert.equal(typeof list.displayName, 'string');
        }
        assert.ok(
            (body.value as Json[]).some(list => list.wellknownListName === 'defaultList'),
            'the defaultList'
        );
        assertGraphError(await call('todo/lists/AAMkAGI2THVSAAA=/tasks'));
    });
}

// EmailEngine reads a shared mailbox under users/{the shared address}/ with the token of a user who has access to it
// (delegated), or with the application token like any other mailbox
for (const [access, token, skip] of [
    ['delegated', () => target.graphMeToken, skipShared || skipDelegated],
    ['application', () => target.graphToken, skipShared || skipOutlook]
] as const) {
    test(`Graph (${access}): a shared mailbox lists its folders and messages under users/{the shared address}`, { skip }, async () => {
        const shared = (path: string) => get(target.graphBase, token(), `users/${sharedMailbox()}/${path}`);
        const folders = await shared('mailFolders?$top=50');
        assert.equal(folders.status, 200, JSON.stringify(folders.body));
        assert.ok(Array.isArray(folders.body.value) && folders.body.value.length > 0);
        for (const folder of folders.body.value) {
            assert.equal(typeof folder.id, 'string');
            assert.equal(typeof folder.displayName, 'string');
        }
        const inbox = await shared('mailFolders/inbox');
        assert.equal(inbox.status, 200, JSON.stringify(inbox.body));
        assert.ok(
            folders.body.value.some((folder: Json) => folder.id === inbox.body.id),
            'the inbox is among the folders'
        );
        const messages = await shared('messages?$top=1&$select=id,subject,parentFolderId');
        assert.equal(messages.status, 200, JSON.stringify(messages.body));
        assert.ok(Array.isArray(messages.body.value));
    });
}
