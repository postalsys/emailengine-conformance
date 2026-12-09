// The ImapKit fixture process: starts ImapKit with the options given as JSON in the first argument, every listener
// on 127.0.0.1 and a port the system picks, and prints the ports it bound as one JSON line. Plain JavaScript, run
// with node directly, so it needs no type stripping and behaves the same on every platform.
import imapkit from 'imapkit';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const options = JSON.parse(process.argv[2] || '{}');
const server = imapkit({ ...options, smtp: { port: 0, host: '127.0.0.1' }, rest: { port: 0, host: '127.0.0.1' } });
const imap = await server.start(0, '127.0.0.1');

// the certificate ImapKit presents (its bundled one), for the build to trust through EENGINE_EXTRA_CA_CERTS
const packageRoot = join(dirname(createRequire(import.meta.url).resolve('imapkit')), '..', '..');
const certificate = readFileSync(join(packageRoot, 'cert', 'server.crt'), 'utf8');

// the OAuth provider (and its Google front-end with oauth.google) when the options ask for it
const oauth = server.oauthServer ? server.oauthServer.address().port : null;

// the CalDAV and CardDAV server when the options ask for it (dav: { port: 0, host: '127.0.0.1' })
const dav = server.davUrl || null;

process.stdout.write(
    JSON.stringify({ imap, smtp: server.smtpServer.server.address().port, rest: server.restServer.address().port, oauth, dav, certificate }) + '\n'
);

const stop = () => server.stop().finally(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
