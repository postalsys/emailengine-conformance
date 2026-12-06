// The few Redis commands the runner itself needs, over a bare socket: flushing the database of a
// run before the build starts. Everything else about Redis the suite reads through the build.

import { connect, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';

/** Encodes a command in the Redis protocol */
export function encodeCommand(args: string[]): string {
    return `*${args.length}\r\n` + args.map(arg => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join('');
}

/**
 * Reads one reply line per command sent; the commands used here (AUTH, SELECT, FLUSHDB, PING) all
 * answer with a single line
 */
function readReplies(socket: Socket, count: number): Promise<string[]> {
    return new Promise((resolve, reject) => {
        const replies: string[] = [];
        let buffer = '';
        const onData = (chunk: Buffer) => {
            buffer += chunk.toString('utf8');
            let index;
            while ((index = buffer.indexOf('\r\n')) >= 0) {
                replies.push(buffer.slice(0, index));
                buffer = buffer.slice(index + 2);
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
        commands.push(['SELECT', url.pathname.slice(1)], ['FLUSHDB']);
        socket.write(commands.map(encodeCommand).join(''));
        const replies = await readReplies(socket, commands.length);
        const failed = replies.find(reply => reply.startsWith('-'));
        if (failed) {
            throw new Error(`Redis refused: ${failed.slice(1)}`);
        }
    } finally {
        socket.destroy();
    }
}
