// A minimal Redis client over a bare socket, for the snapshot tier: it speaks the RESP2 replies the
// dump and restore need (simple strings, errors, integers, bulk strings, arrays, nested), one command
// at a time. The runner keeps no Redis library: a build under test brings its own, and the harness
// must not depend on the one it is testing.

import { connect, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';

import { encodeCommand } from './redis.ts';

export type Reply = string | number | null | Buffer | Reply[];

export class RedisError extends Error {}

/** Parses one reply from the front of a buffer; null when it is not complete yet */
export function parseReply(buffer: Buffer, offset = 0): { value: Reply; next: number } | null {
    const end = buffer.indexOf('\r\n', offset);
    if (end < 0) {
        return null;
    }
    const type = String.fromCharCode(buffer[offset]);
    const line = buffer.subarray(offset + 1, end).toString('utf8');
    const after = end + 2;
    switch (type) {
        case '+':
            return { value: line, next: after };
        case '-':
            return { value: new RedisError(line) as unknown as Reply, next: after };
        case ':':
            return { value: Number(line), next: after };
        case '$': {
            const length = Number(line);
            if (length < 0) {
                return { value: null, next: after };
            }
            if (buffer.length < after + length + 2) {
                return null;
            }
            return { value: buffer.subarray(after, after + length), next: after + length + 2 };
        }
        case '*': {
            const count = Number(line);
            if (count < 0) {
                return { value: null, next: after };
            }
            const items: Reply[] = [];
            let next = after;
            for (let i = 0; i < count; i++) {
                const item = parseReply(buffer, next);
                if (!item) {
                    return null;
                }
                items.push(item.value);
                next = item.next;
            }
            return { value: items, next };
        }
        default:
            throw new Error(`Unexpected Redis reply type ${JSON.stringify(type)}`);
    }
}

export interface RedisClient {
    /** Sends one command and resolves with its reply; a Redis error reply rejects */
    command(...args: (string | Buffer | number)[]): Promise<Reply>;
    close(): void;
}

/** Connects to the database a Redis URL names */
export async function connectRedis(redisUrl: string): Promise<RedisClient> {
    const url = new URL(redisUrl);
    const port = Number(url.port) || 6379;
    const host = url.hostname || '127.0.0.1';
    const socket: Socket = url.protocol === 'rediss:' ? connectTls({ host, port, servername: host }) : connect({ host, port });
    await new Promise<void>((resolve, reject) => {
        socket.once(url.protocol === 'rediss:' ? 'secureConnect' : 'connect', () => resolve());
        socket.once('error', reject);
    });

    let buffer = Buffer.alloc(0);
    const waiting: { resolve(value: Reply): void; reject(err: Error): void }[] = [];
    socket.on('data', chunk => {
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
        for (;;) {
            const parsed = parseReply(buffer);
            if (!parsed) {
                break;
            }
            buffer = buffer.subarray(parsed.next);
            const next = waiting.shift();
            if (parsed.value instanceof RedisError) {
                next?.reject(parsed.value);
            } else {
                next?.resolve(parsed.value);
            }
        }
    });
    socket.on('error', err => {
        for (const next of waiting.splice(0)) {
            next.reject(err);
        }
    });

    const client: RedisClient = {
        command(...args) {
            return new Promise((resolve, reject) => {
                waiting.push({ resolve, reject });
                const parts = args.map(arg => (Buffer.isBuffer(arg) ? arg : Buffer.from(String(arg))));
                const head = Buffer.from(`*${parts.length}\r\n`);
                socket.write(Buffer.concat([head, ...parts.flatMap(part => [Buffer.from(`$${part.length}\r\n`), part, Buffer.from('\r\n')])]));
            });
        },
        close() {
            socket.destroy();
        }
    };

    if (url.password) {
        await client.command(
            ...(url.username ? ['AUTH', decodeURIComponent(url.username), decodeURIComponent(url.password)] : ['AUTH', decodeURIComponent(url.password)])
        );
    }
    await client.command('SELECT', url.pathname.slice(1) || '0');
    return client;
}

// encodeCommand stays the one place the protocol is written for text commands
export { encodeCommand };
