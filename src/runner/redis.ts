// The few Redis commands the runner itself needs, over a bare socket: flushing the database of a
// run before the build starts. Everything else about Redis the suite reads through the build.

import { connect, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';

/** Encodes a command in the Redis protocol */
export function encodeCommand(args: string[]): string {
    return `*${args.length}\r\n` + args.map(arg => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join('');
}

/**
 * Reads one reply per command sent: a single line (AUTH, SELECT, FLUSHDB, PING, CLIENT ID), or a bulk
 * string (CLIENT LIST), which is returned as its content
 */
function readReplies(socket: Socket, count: number): Promise<string[]> {
    return new Promise((resolve, reject) => {
        const replies: string[] = [];
        let buffer = '';
        const onData = (chunk: Buffer) => {
            buffer += chunk.toString('utf8');
            let index;
            while ((index = buffer.indexOf('\r\n')) >= 0) {
                const line = buffer.slice(0, index);
                if (line.startsWith('$') && line !== '$-1') {
                    // a bulk string: its length, then its content and a line end
                    const length = Number(line.slice(1));
                    const content = Buffer.from(buffer.slice(index + 2), 'utf8');
                    if (content.length < length + 2) {
                        return;
                    }
                    replies.push(content.subarray(0, length).toString('utf8'));
                    buffer = content.subarray(length + 2).toString('utf8');
                } else {
                    replies.push(line);
                    buffer = buffer.slice(index + 2);
                }
                if (replies.length === count) {
                    socket.off('data', onData);
                    return resolve(replies);
                }
            }
        };
        socket.on('data', onData);
        socket.once('error', reject);
        socket.once('close', () => reject(new Error(`Redis closed the connection after ${replies.length} of ${count} replies`)));
    });
}

/**
 * The clients of a CLIENT LIST reply that use a database, other than the one asking. Scenario files run
 * one at a time and each stops its build, so another client on the database is a build left running
 * (a script that ended before stopping it): its workers would take the jobs of the next build.
 */
export function foreignClients(clientList: string, db: number, ownId: string): string[] {
    return clientList
        .split('\n')
        .map(line => line.trim())
        .filter(line => line && new RegExp(`(^| )db=${db}( |$)`).test(line) && !new RegExp(`(^| )id=${ownId}( |$)`).test(line))
        .map(line => {
            const field = (name: string) => new RegExp(`(?:^| )${name}=(\\S*)`).exec(line)?.[1] || '';
            return `${field('addr')} (connected ${field('age')} s, name "${field('name')}")`;
        });
}

/** Empties the database a Redis URL names, which EE_SUT_REDIS requires to be explicit */
export async function flushDatabase(redisUrl: string): Promise<void> {
    const url = new URL(redisUrl);
    const port = Number(url.port) || 6379;
    const host = url.hostname || '127.0.0.1';
    const socket: Socket = url.protocol === 'rediss:' ? connectTls({ host, port, servername: host }) : connect({ host, port });
    // an unreachable or stalled Redis fails the run in seconds instead of at the job timeout
    socket.setTimeout(10000, () => socket.destroy(new Error(`No answer from Redis at ${host}:${port} within 10 s`)));
    await new Promise<void>((resolve, reject) => {
        socket.once(url.protocol === 'rediss:' ? 'secureConnect' : 'connect', () => resolve());
        socket.once('error', reject);
    });
    try {
        const commands: string[][] = [];
        if (url.password) {
            commands.push(
                url.username ? ['AUTH', decodeURIComponent(url.username), decodeURIComponent(url.password)] : ['AUTH', decodeURIComponent(url.password)]
            );
        }
        const db = Number(url.pathname.slice(1));
        commands.push(['SELECT', String(db)], ['CLIENT', 'ID']);
        const send = async (batch: string[][]) => {
            socket.write(batch.map(encodeCommand).join(''));
            const replies = await readReplies(socket, batch.length);
            const failed = replies.find(reply => reply.startsWith('-'));
            if (failed) {
                throw new Error(`Redis refused: ${failed.slice(1)}`);
            }
            return replies;
        };
        const ownId = (await send(commands)).at(-1)!.replace(/^:/, '');

        // a build stopped a moment ago may still be closing its connections, slowly on a loaded machine
        let others: string[] = [];
        for (let attempt = 0; attempt < 30; attempt++) {
            others = foreignClients((await send([['CLIENT', 'LIST']]))[0], db, ownId);
            if (!others.length) {
                break;
            }
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        if (others.length) {
            throw new Error(
                `Another client is using Redis database ${db} at ${host}:${port}, most likely a build an earlier run left behind; ` +
                    `its workers would take this run's jobs. Stop it first. Clients: ${others.join(', ')}`
            );
        }
        await send([['FLUSHDB']]);
    } finally {
        socket.destroy();
    }
}
