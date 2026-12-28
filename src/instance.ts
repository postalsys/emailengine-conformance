// One running build under test, with the fixtures every scenario needs: a flushed Redis database,
// the fake license server, the no-egress guard, a license when the run has a CI token, and an API
// token minted through the build's own CLI. A scenario gets an Instance and talks to it over HTTP.

import { createServer } from 'node:net';

import { ciLicenseToken, githubMaskCommands, mintCiLicense, type CiLicense, type LicenseTier } from './license.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSutConfig, type SutConfig } from './sut.ts';
import { flushDatabase } from './runner/redis.ts';
import { jsonRequest, listenLoopback, type JsonResponse } from './runner/net.ts';
import { runCli, startBuild, waitForReady, type BuildProcess, type CliResult } from './runner/process.ts';
import { RELEASE_PATH, startLicenseServer } from './fixtures/license-server.ts';
import { startEgressGuard, type EgressGuard } from './fixtures/egress-guard.ts';
import type { RecordingServer } from './fixtures/recording-server.ts';

export interface InstanceOptions {
    /** Settings applied at start, through EENGINE_SETTINGS */
    settings?: Record<string, unknown>;
    /** Extra environment for the build */
    env?: Record<string, string>;
    /** How long to wait for readiness */
    readyTimeoutMs?: number;
    /** Start without a license even when the run has a CI token: a fresh instance, as an operator first sees it */
    unlicensed?: boolean;
    /** Start with a limited license of this tier (Developer plan or Starter) instead of an unlimited one */
    licenseTier?: LicenseTier;
    /**
     * Runs on the emptied database before the build starts, to put data there (the upgrade tier restores a snapshot),
     * with the export directory the build will use, which starts empty
     */
    beforeStart?: (redisUrl: string, context: { exportDir: string }) => Promise<void>;
    /** The port to serve on, when the caller has to know the base URL before the build starts; a free one otherwise */
    port?: number;
}

export type ApiResponse = JsonResponse;

export interface Instance {
    readonly baseUrl: string;
    /** An API token with every scope */
    readonly token: string;
    /** Whether the build runs with a license, so its workers run */
    readonly licensed: boolean;
    readonly build: BuildProcess;
    readonly licenseServer: RecordingServer;
    readonly egress: EgressGuard;
    /** Where the build writes its export files, a directory of this instance alone */
    readonly exportDir: string;
    /** Calls the API with the instance token */
    api(method: string, path: string, body?: unknown): Promise<ApiResponse>;
    /** Runs a command of the build's CLI with the environment of the instance */
    cli(args: string[]): Promise<CliResult>;
    stop(): Promise<void>;
}

/** A free TCP port on the loopback interface */
// The port is free when it is handed out; another process could take it before the build binds it,
// which on a loopback interface of a CI runner has not been seen
export async function freePort(): Promise<number> {
    const server = createServer();
    const port = await listenLoopback(server);
    await new Promise(resolve => server.close(resolve));
    return port;
}

/**
 * Where a minted license is kept for the other scenario files of the run: every file runs in a process of its own and
 * would otherwise mint one each, while postalsys.com allows a token only so many a day. Mode 0600, in the system
 * temporary directory, named by the CI run
 */
const licenseCachePath = (tier?: LicenseTier) => {
    const base = process.env.EE_CI_LICENSE_CACHE || join(tmpdir(), `emailengine-conformance-license-${process.env.GITHUB_RUN_ID || 'local'}.json`);
    // a license of a tier is cached apart from the unlimited one, so neither replaces the other
    return tier ? base.replace(/(\.json)?$/, `-${tier}.json`) : base;
};

// a cached license is used while it has this long left, and replaced after
const LICENSE_REUSE_MARGIN = 10 * 60 * 1000;

function cachedLicense(tier?: LicenseTier): CiLicense | null {
    try {
        const cached = JSON.parse(readFileSync(licenseCachePath(tier), 'utf8')) as CiLicense;
        return cached && typeof cached.file === 'string' && Date.parse(cached.expires) - Date.now() > LICENSE_REUSE_MARGIN ? cached : null;
    } catch {
        return null;
    }
}

/** The run's CI license file, of a tier when one is named, minted once and shared by the scenario files; null without a CI token */
export async function mintLicenseFile(tier?: LicenseTier): Promise<string | null> {
    const token = ciLicenseToken();
    if (!token) {
        return null;
    }
    let license = cachedLicense(tier);
    if (!license) {
        license = await mintCiLicense({ token, hostname: `conformance-${process.env.GITHUB_RUN_ID || 'local'}`, hours: 1, ...(tier ? { tier } : {}) });
        writeFileSync(licenseCachePath(tier), JSON.stringify(license), { mode: 0o600 });
    }
    if (process.env.GITHUB_ACTIONS === 'true') {
        for (const line of githubMaskCommands(license.file)) {
            process.stdout.write(`${line}\n`);
        }
    }
    return license.file;
}

/** Starts the build from EE_SUT_CMD against EE_SUT_REDIS, with its fixtures */
export async function startInstance(options: InstanceOptions = {}, config: SutConfig = readSutConfig()): Promise<Instance> {
    await flushDatabase(config.redisUrl);
    // exports of their own: the default is the shared temporary directory, and every build deletes the export files its
    // own database does not know, so builds on other databases would delete each other's
    const exportDir = await mkdtemp(join(tmpdir(), 'ee-conformance-exports-'));
    let licenseFile: string | null;
    try {
        await options.beforeStart?.(config.redisUrl, { exportDir });
        // minted before the guard exists: the one request a hermetic run makes to the internet
        licenseFile = options.unlicensed ? null : await mintLicenseFile(options.licenseTier);
    } catch (err) {
        // the servers below are not started yet, so the directory is all there is to remove
        await rm(exportDir, { recursive: true, force: true });
        throw err;
    }

    const licenseServer = await startLicenseServer();
    const egress = await startEgressGuard();
    let build: BuildProcess | null = null;
    // the environment of the build, for cli()
    let buildEnv: Record<string, string> = {};
    const stop = async () => {
        await build?.stop();
        await Promise.all([licenseServer.close(), egress.close(), rm(exportDir, { recursive: true, force: true })]);
    };

    let token: string;
    let baseUrl: string;
    try {
        const port = options.port ?? (await freePort());
        baseUrl = `http://127.0.0.1:${port}`;
        const env: Record<string, string> = Object.assign(
            {
                EENGINE_REDIS: config.redisUrl,
                EENGINE_HOST: '127.0.0.1',
                EENGINE_PORT: String(port),
                EENGINE_LICENSE_SERVER_URL: licenseServer.url,
                EENGINE_RELEASE_INFO_URL: `${licenseServer.url}${RELEASE_PATH}`,
                EENGINE_HTTP_PROXY_ENABLED: 'true',
                EENGINE_HTTP_PROXY_URL: egress.url,
                EENGINE_LOG_LEVEL: 'info',
                EENGINE_EXPORT_PATH: exportDir
            },
            licenseFile ? { EENGINE_PREPARED_LICENSE: licenseFile } : {},
            // A run without a CI token still covers what needs no worker: the Node build then checks its license ten
            // minutes in instead of at the start. A build that does not know the variable ignores it
            licenseFile || options.unlicensed ? {} : { APPCONF_service_deferLicenseCheck: 'true' },
            options.settings ? { EENGINE_SETTINGS: JSON.stringify(options.settings) } : {},
            options.env || {}
        );

        buildEnv = env;
        const issued = await runCli(config.command, ['tokens', 'issue', '--scope', '*', '--description', 'conformance suite'], env);
        token = issued.stdout.trim();
        if (issued.status !== 0 || !/^[0-9a-f]{64}$/.test(token)) {
            throw new Error(`Could not mint an API token with the build's CLI (status ${issued.status}): ${issued.stderr.trim() || issued.stdout.trim()}`);
        }

        const started = startBuild({ command: config.command, env });
        build = started;
        try {
            await waitForReady(`${baseUrl}/health/ready`, options.readyTimeoutMs ?? 60000, () => started.isRunning());
        } catch (err) {
            await started.stop();
            throw new Error(`${(err as Error).message}\nLast output of the build:\n${started.output.slice(-20).join('\n')}`, { cause: err });
        }
    } catch (err) {
        // nothing a failed start opened may keep the test process alive
        await stop();
        throw err;
    }

    const running = build as BuildProcess;
    return {
        baseUrl,
        token,
        licensed: !!licenseFile,
        build: running,
        licenseServer,
        egress,
        exportDir,
        api: (method, path, body) => jsonRequest(baseUrl, method, path, body, { Authorization: `Bearer ${token}` }),
        cli: args => runCli(config.command, args, buildEnv),
        stop
    };
}
