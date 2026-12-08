// The build under test, described only by how to start it. The suite never learns whether it is
// the Node or the Rust build: everything it knows comes from these values and from public protocols.

export interface SutConfig {
    /** Shell command that starts the build, e.g. "node /path/to/emailengine/server.js" or a binary path */
    command: string;
    /** Redis the build is pointed at; each run gets its own database */
    redisUrl: string;
}

export class SutConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'SutConfigError';
    }
}

export function readSutConfig(env: NodeJS.ProcessEnv = process.env): SutConfig {
    const command = (env.EE_SUT_CMD || '').trim();
    if (!command) {
        throw new SutConfigError('EE_SUT_CMD is not set: give the command that starts the EmailEngine build under test');
    }

    const redisUrl = (env.EE_SUT_REDIS || '').trim();
    if (!redisUrl) {
        throw new SutConfigError('EE_SUT_REDIS is not set: give a Redis URL with a database the suite may flush, e.g. redis://127.0.0.1:6379/14');
    }
    let parsed: URL;
    try {
        parsed = new URL(redisUrl);
    } catch {
        throw new SutConfigError(`EE_SUT_REDIS is not a URL: ${redisUrl}`);
    }
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
        throw new SutConfigError(`EE_SUT_REDIS must be a redis:// or rediss:// URL, not ${parsed.protocol}`);
    }
    // The suite flushes this database, so it has to be named: an implicit db 0 is too often the one
    // a developer keeps real data in
    if (!/^\/\d+$/.test(parsed.pathname)) {
        throw new SutConfigError('EE_SUT_REDIS must name a database number, e.g. redis://127.0.0.1:6379/14, because the suite flushes it');
    }

    return { command, redisUrl };
}

/**
 * A second database for a scenario that runs two builds side by side (two installs on one host): EE_SUT_REDIS_SECOND
 * when set, otherwise the database after EE_SUT_REDIS on the same server. It is flushed like the first
 */
export function readSecondRedisUrl(env: NodeJS.ProcessEnv = process.env): string {
    const given = (env.EE_SUT_REDIS_SECOND || '').trim();
    if (given) {
        return readSutConfig({ ...env, EE_SUT_REDIS: given }).redisUrl;
    }
    const first = new URL(readSutConfig(env).redisUrl);
    const db = Number(first.pathname.slice(1)) + 1;
    if (db > 15) {
        throw new SutConfigError('EE_SUT_REDIS names database 15, so there is no next one: set EE_SUT_REDIS_SECOND');
    }
    first.pathname = `/${db}`;
    return first.toString();
}
