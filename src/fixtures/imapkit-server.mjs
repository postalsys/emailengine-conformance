// The ImapKit fixture process: starts ImapKit with the options given as JSON in the first argument, every listener
// on 127.0.0.1 and a port the system picks, and prints the ports it bound as one JSON line. Plain JavaScript, run
// with node directly, so it needs no type stripping and behaves the same on every platform.
import imapkit from 'imapkit';

const options = JSON.parse(process.argv[2] || '{}');
const server = imapkit({ ...options, smtp: { port: 0, host: '127.0.0.1' }, rest: { port: 0, host: '127.0.0.1' } });
const imap = await server.start(0, '127.0.0.1');

process.stdout.write(JSON.stringify({ imap, smtp: server.smtpServer.server.address().port, rest: server.restServer.address().port }) + '\n');

const stop = () => server.stop().finally(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
