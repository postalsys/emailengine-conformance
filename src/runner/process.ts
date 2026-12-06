// Starting and stopping the build under test, and running its CLI. The build is a shell command
// (EE_SUT_CMD): `node /path/to/emailengine/bin/emailengine.js` for the Node build, a binary path for
// a packaged one. The CLI is the same command with arguments appended, which works for both.

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

const IS_WINDOWS = process.platform === 'win32';

// Lines of output kept for a failure report
const OUTPUT_LINES = 200;

export interface BuildProcess {
    /** The last lines the build wrote to stdout and stderr, in order */
    readonly output: string[];
    /** Resolves with the exit code once the process has exited and its output is read */
    readonly exited: Promise<number | null>;
    /** Whether the process is still running */
    isRunning(): boolean;
    /** Stops the build and everything it started; safe to call twice */
    stop(): Promise<void>;
}

export interface StartOptions {
    command: string;
    env: Record<string, string>;
    /** Called with every line of output */
    onLine?: (line: string) => void;
}

/** Spawns a shell command in a process group of its own, so stopping it reaches everything it starts */
function spawnTree(command: string, env: Record<string, string>): ChildProcess {
    return spawn(command, {
        shell: true,
        env: buildEnv(env),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !IS_WINDOWS,
        windowsHide: true
    });
}

// Splits a stream into lines, the last one included when the stream ends without a newline
function readLines(stream: NodeJS.ReadableStream | null, onLine: (line: string) => void) {
    let rest = '';
    stream?.setEncoding('utf8');
    stream?.on('data', (chunk: string) => {
        const lines = (rest + chunk).split(/\r?\n/);
        rest = lines.pop() || '';
        lines.forEach(onLine);
    });
    stream?.on('end', () => {
        if (rest) {
            onLine(rest);
            rest = '';
        }
    });
}

/** Starts the build with its configuration in the environment, nothing else of the parent's leaking in but what it needs to run */
export function startBuild(options: StartOptions): BuildProcess {
    const child = spawnTree(options.command, options.env);

    const output: string[] = [];
    const onLine = (line: string) => {
        output.push(line);
        if (output.length > OUTPUT_LINES) {
            output.shift();
        }
        options.onLine?.(line);
    };
    readLines(child.stdout, onLine);
    readLines(child.stderr, onLine);

    let running = true;
    const exited = new Promise<number | null>(resolve => {
        // 'close' comes after the output streams are read, so the last lines are in `output`
        child.once('close', code => {
            running = false;
            resolve(code);
        });
        child.once('error', err => {
            running = false;
            onLine(`could not start the build: ${err.message}`);
            resolve(null);
        });
    });

    let stopping: Promise<void> | null = null;
    const stop = () => {
        stopping ??= stopChild(child, exited, () => running);
        return stopping;
    };

    return { output, exited, isRunning: () => running, stop };
}

// SIGTERM first so the build can shut down as an operator's would, then a hard kill of the whole
// tree. On Windows there is no signal that reaches a tree, so the build is always killed there, and
// graceful shutdown is only exercised on Linux and macOS
async function stopChild(child: ChildProcess, exited: Promise<number | null>, isRunning: () => boolean): Promise<void> {
    if (!isRunning()) {
        return;
    }
    signalTree(child, 'SIGTERM');
    const timer = new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 10000).unref());
    if ((await Promise.race([exited.then(() => 'exited' as const), timer])) === 'timeout') {
        signalTree(child, 'SIGKILL');
        await exited;
    }
}

function signalTree(child: ChildProcess, signal: NodeJS.Signals) {
    if (!child.pid) {
        return;
    }
    if (IS_WINDOWS) {
        // the shell, the build and its children; there is no gentler form that reaches them all
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        return;
    }
    try {
        process.kill(-child.pid, signal);
    } catch {
        // already gone
    }
}

// What the build gets from the parent environment: enough to find its runtime and a temp directory,
// never the parent's own EENGINE_* values or the suite's secrets, which would make a run depend on
// the machine it is on
function buildEnv(extra: Record<string, string>): Record<string, string> {
    const keep = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LANG'];
    const env: Record<string, string> = {};
    for (const key of keep) {
        if (process.env[key] !== undefined) {
            env[key] = process.env[key] as string;
        }
    }
    return Object.assign(env, extra);
}

export interface CliResult {
    status: number | null;
    stdout: string;
    stderr: string;
}

/** Runs a CLI command of the build and waits for it; on timeout the whole tree is killed */
export function runCli(command: string, args: string[], env: Record<string, string>, timeoutMs = 60000): Promise<CliResult> {
    return new Promise((resolve, reject) => {
        const child = spawnTree(`${command} ${args.map(quoteArg).join(' ')}`, env);
        let stdout = '';
        let stderr = '';
        child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
        child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
        const timer = setTimeout(() => {
            signalTree(child, 'SIGKILL');
            reject(new Error(`CLI ${args.join(' ')} did not finish in ${timeoutMs} ms`));
        }, timeoutMs);
        child.on('error', err => {
            clearTimeout(timer);
            reject(err);
        });
        child.on('close', status => {
            clearTimeout(timer);
            resolve({ status, stdout, stderr });
        });
    });
}

// Arguments the suite passes are its own constants, but quote them so a space or a star is literal
export function quoteArg(arg: string): string {
    if (/^[A-Za-z0-9_./:=-]+$/.test(arg)) {
        return arg;
    }
    return IS_WINDOWS ? `"${arg.replace(/"/g, '""')}"` : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Waits until a URL answers 200, or fails after the timeout naming what it last saw */
export async function waitForReady(url: string, timeoutMs: number, isAlive: () => boolean = () => true): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let last = 'no answer';
    while (Date.now() < deadline) {
        if (!isAlive()) {
            throw new Error(`The build exited before ${url} answered`);
        }
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
            const text = await res.text();
            if (res.status === 200) {
                return;
            }
            last = `${res.status} ${text}`;
        } catch (err) {
            last = (err as Error).message;
        }
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error(`${url} did not answer 200 within ${timeoutMs} ms (last: ${last})`);
}
