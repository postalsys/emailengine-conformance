// Redis snapshots for the upgrade tier: what a build left in its database, written down in a form any
// later build can be started on. The dump is logical (every key with its type, value and expiry) rather
// than DUMP payloads, which are tied to the server version: the same snapshot restores on Redis 7, the
// current Redis and Valkey. Values that differ from run to run (ports, the base URL) are replaced with
// placeholders on the way out and put back on the way in.

import { connectRedis, type RedisClient, type Reply } from './redis-client.ts';

export interface SnapshotValue {
    /** utf8 text, or base64 when the bytes are not valid utf8 */
    text?: string;
    base64?: string;
}

export interface SnapshotEntry {
    key: string;
    type: 'string' | 'hash' | 'list' | 'set' | 'zset' | 'stream';
    /** milliseconds left, or -1 for none */
    ttl: number;
    value: SnapshotValue | SnapshotValue[] | [SnapshotValue, SnapshotValue][] | [SnapshotValue, string][] | [string, SnapshotValue[]][];
}

export interface Snapshot {
    /** the build that wrote it, e.g. "2.91.5" */
    version: string;
    recordedAt: string;
    entries: SnapshotEntry[];
}

/** A run-specific value and the placeholder it is stored as */
export type Substitution = [actual: string, placeholder: string];

export function encodeValue(bytes: Buffer, substitutions: Substitution[]): SnapshotValue {
    const text = bytes.toString('utf8');
    if (Buffer.from(text, 'utf8').equals(bytes)) {
        return { text: substitutions.reduce((value, [actual, placeholder]) => value.split(actual).join(placeholder), text) };
    }
    return { base64: bytes.toString('base64') };
}

export function decodeValue(value: SnapshotValue, substitutions: Substitution[]): Buffer {
    if (value.base64 !== undefined) {
        return Buffer.from(value.base64, 'base64');
    }
    return Buffer.from(
        substitutions.reduce((text, [actual, placeholder]) => text.split(placeholder).join(actual), value.text || ''),
        'utf8'
    );
}

const asBuffer = (reply: Reply): Buffer => (Buffer.isBuffer(reply) ? reply : Buffer.from(String(reply ?? '')));
const pairs = <T>(items: T[]): [T, T][] => Array.from({ length: items.length / 2 }, (_, i) => [items[i * 2], items[i * 2 + 1]]);

/** Every key of the database, scanned without blocking it */
async function allKeys(redis: RedisClient): Promise<Buffer[]> {
    const keys: Buffer[] = [];
    let cursor = '0';
    do {
        const [next, batch] = (await redis.command('SCAN', cursor, 'COUNT', 500)) as [Buffer, Buffer[]];
        cursor = next.toString();
        keys.push(...batch);
    } while (cursor !== '0');
    return keys.sort(Buffer.compare);
}

/**
 * Says what stays out of a snapshot: a whole key (field undefined) or one field of a hash. A snapshot is committed, so
 * nothing of the machine that recorded it may be in it (a license, a stack trace with its paths)
 */
export type Omit = (key: string, field?: string) => boolean;

/** Reads the whole database a Redis URL names */
export async function dumpDatabase(redisUrl: string, version: string, substitutions: Substitution[], omit: Omit = () => false): Promise<Snapshot> {
    const redis = await connectRedis(redisUrl);
    try {
        const entries: SnapshotEntry[] = [];
        for (const rawKey of await allKeys(redis)) {
            const key = encodeValue(rawKey, substitutions);
            if (key.text === undefined || omit(key.text)) {
                continue;
            }
            const type = String(await redis.command('TYPE', rawKey)) as SnapshotEntry['type'];
            const ttl = Number(await redis.command('PTTL', rawKey));
            const encode = (reply: Reply) => encodeValue(asBuffer(reply), substitutions);
            let value: SnapshotEntry['value'];
            switch (type) {
                case 'string':
                    value = encode(await redis.command('GET', rawKey));
                    break;
                case 'hash':
                    value = pairs((await redis.command('HGETALL', rawKey)) as Reply[])
                        .filter(([field]) => !omit(key.text!, asBuffer(field).toString('utf8')))
                        .map(([field, item]) => [encode(field), encode(item)] as [SnapshotValue, SnapshotValue])
                        .sort((a, b) => (a[0].text || a[0].base64 || '').localeCompare(b[0].text || b[0].base64 || ''));
                    break;
                case 'list':
                    value = ((await redis.command('LRANGE', rawKey, 0, -1)) as Reply[]).map(encode);
                    break;
                case 'set':
                    value = ((await redis.command('SMEMBERS', rawKey)) as Reply[])
                        .map(encode)
                        .sort((a, b) => (a.text || a.base64 || '').localeCompare(b.text || b.base64 || ''));
                    break;
                case 'zset':
                    value = pairs((await redis.command('ZRANGE', rawKey, 0, -1, 'WITHSCORES')) as Reply[]).map(
                        ([member, score]) => [encode(member), asBuffer(score).toString()] as [SnapshotValue, string]
                    );
                    break;
                case 'stream':
                    value = ((await redis.command('XRANGE', rawKey, '-', '+')) as [Buffer, Reply[]][]).map(
                        ([id, fields]) => [id.toString(), (fields as Reply[]).map(encode)] as [string, SnapshotValue[]]
                    );
                    break;
                default:
                    throw new Error(`Key ${key.text} has a type the snapshot does not handle: ${type}`);
            }
            entries.push({ key: key.text, type, ttl, value });
        }
        return { version, recordedAt: new Date().toISOString(), entries };
    } finally {
        redis.close();
    }
}

// BullMQ job hash fields that hold a time in milliseconds
const JOB_TIMES = new Set(['timestamp', 'processedOn', 'finishedOn']);
// a delayed job's score is its due time shifted left by 12 bits, the low bits a counter
const DELAY_SCALE = 4096;

/**
 * The snapshot with its queue entries moved `ms` later: the times in BullMQ job hashes, the completed and failed scores
 * and the delayed due times. A replay models a build started on the data the last one just left, so the gap since
 * recording must not count: EmailEngine drops completed entries a day old and failed ones after a week, and a
 * snapshot replayed a day after it was recorded would otherwise test that clean instead of the upgrade
 */
export function shiftQueueTimes(snapshot: Snapshot, ms: number): Snapshot {
    const shift = Math.round(ms);
    const later = (score: string, scale = 1) => {
        const value = Number(score);
        return Number.isFinite(value) && value > 0 ? String(value + shift * scale) : score;
    };
    const entries = snapshot.entries.map(entry => {
        if (!entry.key.startsWith('bull:')) {
            return entry;
        }
        if (entry.type === 'hash') {
            const value = (entry.value as [SnapshotValue, SnapshotValue][]).map(([field, item]): [SnapshotValue, SnapshotValue] =>
                field.text !== undefined && JOB_TIMES.has(field.text) && item.text !== undefined && /^\d+$/.test(item.text)
                    ? [field, { text: later(item.text) }]
                    : [field, item]
            );
            return { ...entry, value };
        }
        const queueSet = /:(completed|failed|delayed)$/.exec(entry.key);
        if (entry.type === 'zset' && queueSet) {
            const scale = queueSet[1] === 'delayed' ? DELAY_SCALE : 1;
            return {
                ...entry,
                value: (entry.value as [SnapshotValue, string][]).map(([member, score]): [SnapshotValue, string] => [member, later(score, scale)])
            };
        }
        return entry;
    });
    return { ...snapshot, entries };
}

/** Writes a snapshot into the database a Redis URL names, which the caller has emptied */
export async function restoreDatabase(redisUrl: string, snapshot: Snapshot, substitutions: Substitution[]): Promise<void> {
    const redis = await connectRedis(redisUrl);
    try {
        for (const entry of snapshot.entries) {
            const key = decodeValue({ text: entry.key }, substitutions);
            const decode = (value: SnapshotValue) => decodeValue(value, substitutions);
            switch (entry.type) {
                case 'string':
                    await redis.command('SET', key, decode(entry.value as SnapshotValue));
                    break;
                case 'hash':
                    for (const [field, item] of entry.value as [SnapshotValue, SnapshotValue][]) {
                        await redis.command('HSET', key, decode(field), decode(item));
                    }
                    break;
                case 'list':
                    for (const item of entry.value as SnapshotValue[]) {
                        await redis.command('RPUSH', key, decode(item));
                    }
                    break;
                case 'set':
                    for (const item of entry.value as SnapshotValue[]) {
                        await redis.command('SADD', key, decode(item));
                    }
                    break;
                case 'zset':
                    for (const [member, score] of entry.value as [SnapshotValue, string][]) {
                        await redis.command('ZADD', key, score, decode(member));
                    }
                    break;
                case 'stream':
                    for (const [id, fields] of entry.value as [string, SnapshotValue[]][]) {
                        await redis.command('XADD', key, id, ...fields.map(decode));
                    }
                    break;
            }
            if (entry.ttl > 0) {
                await redis.command('PEXPIRE', key, entry.ttl);
            }
        }
    } finally {
        redis.close();
    }
}

/**
 * A key's pattern: the parts a build generates (ids, hashes, date buckets, rate limit windows) replaced with a name for
 * their kind, so two builds that wrote the same data have the same patterns
 */
export function keyPattern(key: string): string {
    return key
        .split(':')
        .map(part => {
            if (/^20\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.test(part)) {
                return '<date>';
            }
            // anything the build generated: a queue entry id (hex), an export id (exp_ and hex), a hash (base36), a
            // WebAuthn credential id (base64url). Long, and holding a digit, which no name the suite chooses does
            if (/^([a-z]+_)?[A-Za-z0-9_-]{16,}$/.test(part) && /\d/.test(part)) {
                return '<id>';
            }
            if (/^\d+$/.test(part)) {
                return '<n>';
            }
            return part;
        })
        .join(':');
}

/** The key schema of a snapshot: every key pattern with its type, sorted */
export function keySchema(snapshot: Snapshot): string[] {
    return [...new Set(snapshot.entries.map(entry => `${keyPattern(entry.key)} ${entry.type}`))].sort();
}
