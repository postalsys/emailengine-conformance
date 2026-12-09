// ImapKit as the IMAP and SMTP fixture: a standalone process (imapkit-server.mjs) with every listener on 127.0.0.1,
// controlled over its REST API. Every user has a mailbox tree of its own (ImapKit 6), so one process serves every
// account of a scenario.

import { fileURLToPath } from 'node:url';

import { startBuild, type BuildProcess } from '../runner/process.ts';
import { jsonRequest } from '../runner/net.ts';

// The capabilities of a full IMAP4rev2 server, the profile scenarios use unless they ask for less
export const FULL_PROFILE = [
    'STARTTLS',
    'IDLE',
    'NAMESPACE',
    'ID',
    'ENABLE',
    'UNSELECT',
    'UIDPLUS',
    'MOVE',
    'CONDSTORE',
    'QRESYNC',
    'SPECIAL-USE',
    'LITERAL+',
    'ESEARCH',
    'SASL-IR',
    'AUTH-PLAIN',
    'XOAUTH2',
    'OAUTHBEARER',
    'APPENDLIMIT',
    'STATUS=SIZE',
    'LIST-STATUS'
];

export interface ImapKitOptions {
    /** how many users to generate: user1 / pass1 ... */
    users?: number;
    /** the user name pattern of the generated users, `user{n}` without it (address-style names for OAuth) */
    userPattern?: string;
    /** plugin names, FULL_PROFILE without it */
    plugins?: string[];
    /** other ImapKit options, as the library takes them */
    options?: Record<string, unknown>;
}

export interface ImapKitUser {
    user: string;
    password: string;
}

/** What POST /v1/account takes for an ImapKit user: its address and both servers, plain text on loopback */
export interface ImapKitAccount {
    email: string;
    imap: { host: string; port: number; secure: false; auth: { user: string; pass: string } };
    smtp: { host: string; port: number; secure: false; auth: { user: string; pass: string } };
}

export interface ImapKit {
    readonly host: string;
    readonly imapPort: number;
    readonly smtpPort: number;
    readonly restUrl: string;
    /** the OAuth provider (with oauth.google also the Google APIs), null unless the options start it */
    readonly oauthUrl: string | null;
    /** the CalDAV and CardDAV server (the `dav` option), null unless the options start it */
    readonly davUrl: string | null;
    /** the PEM certificate the server presents, for EENGINE_EXTRA_CA_CERTS */
    readonly certificate: string;
    readonly process: BuildProcess;
    /** the credentials of generated user n, from 1 */
    user(n: number): ImapKitUser;
    /** generated user n as the account fields of POST /v1/account */
    account(n: number): ImapKitAccount;
    /** calls the REST control API, throwing on an error answer */
    rest(method: string, path: string, body?: unknown): Promise<unknown>;
    /**
     * adds a message to a mailbox of an account, as a delivery from outside; a Buffer keeps its bytes as they are, and
     * internaldate (IMAP form, "01-Dec-2026 09:00:00 +0000") fixes the arrival time
     */
    deliver(user: string, mailbox: string, raw: string | Buffer, flags?: string[], internaldate?: string): Promise<{ uid: number }>;
    stop(): Promise<void>;
}

const SERVER_SCRIPT = fileURLToPath(new URL('./imapkit-server.mjs', import.meta.url));

// The options travel as one JSON argument, quoted for the shell of the platform
function shellArg(value: string): string {
    return process.platform === 'win32' ? `"${value.replace(/"/g, '\\"')}"` : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Starts ImapKit with generated users, SMTP and the REST API */
export async function startImapKit(options: ImapKitOptions = {}): Promise<ImapKit> {
    const config = {
        userTemplate: { count: options.users ?? 5, user: options.userPattern || 'user{n}', password: 'pass{n}' },
        plugins: options.plugins || FULL_PROFILE,
        ...(options.options || {})
    };

    let announce: (line: string) => void = () => {};
    const announced = new Promise<string>(resolve => (announce = resolve));
    const child = startBuild({
        command: `"${process.execPath}" "${SERVER_SCRIPT}" ${shellArg(JSON.stringify(config))}`,
        env: {},
        onLine: line => line.startsWith('{"imap"') && announce(line)
    });

    let ports: { imap: number; smtp: number; rest: number; oauth: number | null; dav: string | null; certificate: string };
    try {
        const line = await Promise.race([
            announced,
            child.exited.then(() => Promise.reject(new Error('ImapKit exited'))),
            new Promise<never>((resolve, reject) => setTimeout(() => reject(new Error('no answer in 30 s')), 30000).unref())
        ]);
        ports = JSON.parse(line);
    } catch (err) {
        await child.stop();
        throw new Error(`ImapKit did not start: ${(err as Error).message}\n${child.output.slice(-10).join('\n')}`, { cause: err });
    }

    const restUrl = `http://127.0.0.1:${ports.rest}`;
    const rest = async (method: string, path: string, body?: unknown) => {
        const res = await jsonRequest(restUrl, method, path, body);
        if (res.status >= 400) {
            throw new Error(`ImapKit ${method} ${path} answered ${res.status}: ${JSON.stringify(res.body)}`);
        }
        return res.body;
    };

    const user = (n: number): ImapKitUser => ({ user: (options.userPattern || 'user{n}').replace('{n}', String(n)), password: `pass${n}` });

    return {
        host: '127.0.0.1',
        imapPort: ports.imap,
        smtpPort: ports.smtp,
        restUrl,
        oauthUrl: ports.oauth ? `http://127.0.0.1:${ports.oauth}` : null,
        davUrl: ports.dav,
        certificate: ports.certificate,
        process: child,
        user,
        account(n) {
            const { user: name, password } = user(n);
            const server = (port: number) => ({ host: '127.0.0.1', port, secure: false as const, auth: { user: name, pass: password } });
            return { email: name, imap: server(ports.imap), smtp: server(ports.smtp) };
        },
        rest,
        async deliver(user, mailbox, raw, flags = [], internaldate) {
            const path = `/v1/accounts/${encodeURIComponent(user)}/mailboxes/${encodeURIComponent(mailbox)}/messages`;
            const body = {
                ...(Buffer.isBuffer(raw) ? { raw: raw.toString('base64'), encoding: 'base64' } : { raw }),
                flags,
                ...(internaldate ? { internaldate } : {})
            };
            return (await rest('POST', path, body)) as { uid: number };
        },
        stop: () => child.stop()
    };
}
