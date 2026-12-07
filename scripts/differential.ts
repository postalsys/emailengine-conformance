// Differential mode (plan phase 7): two builds run the golden scenarios, each recording its own answers, and the
// answers are compared. A difference is reported unless differential-allowlist.json names it with a reason, so two
// releases that should behave the same are shown to, and every intended change is written down.
//
//   EE_SUT_CMD_A="node /path/to/previous/server.js" EE_SUT_CMD_B="node /path/to/current/server.js" \
//   EE_SUT_REDIS=redis://127.0.0.1:6379/14 [EE_CI_LICENSE_TOKEN=...] node scripts/differential.ts
//
// Exit status 0: the builds agree, allowing for the list. 1: an unexplained difference, or a build that could not
// record (its own failures are printed).

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCENARIOS = ['composition', 'metrics', 'security-headers', 'templates', 'validation-errors', 'mime-parsing'];

export interface Difference {
    file: string;
    /** JSON pointer of the value that differs */
    pointer: string;
    a: unknown;
    b: unknown;
}

export interface AllowedDifference {
    file: string;
    /** a JSON pointer; it allows the value there and everything below it */
    pointer: string;
    reason: string;
}

const escape = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1');

/** Every place two JSON values differ, as pointers */
export function jsonDifferences(file: string, a: unknown, b: unknown, pointer = ''): Difference[] {
    if (Object.is(a, b)) {
        return [];
    }
    const isObject = (value: unknown) => value !== null && typeof value === 'object';
    if (isObject(a) && isObject(b) && Array.isArray(a) === Array.isArray(b)) {
        const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
        return [...keys].flatMap(key =>
            jsonDifferences(file, (a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${pointer}/${escape(key)}`)
        );
    }
    return [{ file, pointer: pointer || '/', a, b }];
}

/** The differences the allowlist does not cover */
export function unexplained(differences: Difference[], allowed: AllowedDifference[]): Difference[] {
    return differences.filter(
        difference =>
            !allowed.some(
                entry =>
                    entry.file === difference.file &&
                    (difference.pointer === entry.pointer || difference.pointer.startsWith(entry.pointer.endsWith('/') ? entry.pointer : `${entry.pointer}/`))
            )
    );
}

function record(label: string, command: string): { dir: string; ok: boolean } {
    const dir = mkdtempSync(join(tmpdir(), `ee-differential-${label}-`));
    const result = spawnSync(
        process.execPath,
        ['--test', '--test-concurrency=1', '--disable-warning=ExperimentalWarning', ...SCENARIOS.map(name => join(ROOT, 'scenarios', `${name}.test.ts`))],
        { cwd: ROOT, env: { ...process.env, EE_SUT_CMD: command, UPDATE_GOLDENS: '1', EE_GOLDENS_DIR: dir }, encoding: 'utf8' }
    );
    if (result.status !== 0) {
        console.error(
            `Build ${label} could not record its answers:\n${(result.stdout || '')
                .split('\n')
                .filter(line => /✖|Error|assert/i.test(line))
                .slice(0, 30)
                .join('\n')}`
        );
    }
    return { dir, ok: result.status === 0 };
}

function main(): number {
    const a = process.env.EE_SUT_CMD_A;
    const b = process.env.EE_SUT_CMD_B;
    if (!a || !b || !process.env.EE_SUT_REDIS) {
        console.error('Set EE_SUT_CMD_A, EE_SUT_CMD_B and EE_SUT_REDIS');
        return 2;
    }
    const recordedA = record('a', a);
    const recordedB = record('b', b);

    const allowlistPath = join(ROOT, 'differential-allowlist.json');
    const allowed = existsSync(allowlistPath) ? (JSON.parse(readFileSync(allowlistPath, 'utf8')) as AllowedDifference[]) : [];
    const files = [...new Set([...readdirSync(recordedA.dir), ...readdirSync(recordedB.dir)])].filter(name => name.endsWith('.json')).sort();
    const read = (dir: string, file: string) => (existsSync(join(dir, file)) ? JSON.parse(readFileSync(join(dir, file), 'utf8')) : undefined);
    const differences = files.flatMap(file => jsonDifferences(file, read(recordedA.dir, file), read(recordedB.dir, file)));
    const left = unexplained(differences, allowed);

    console.log(
        `${files.length} answer sets compared, ${differences.length} differences, ${differences.length - left.length} allowed, ${left.length} unexplained`
    );
    for (const difference of left.slice(0, 50)) {
        console.log(
            `  ${difference.file} ${difference.pointer}\n    a: ${JSON.stringify(difference.a)?.slice(0, 200)}\n    b: ${JSON.stringify(difference.b)?.slice(0, 200)}`
        );
    }
    if (left.length > 50) {
        console.log(`  ...and ${left.length - 50} more`);
    }
    return recordedA.ok && recordedB.ok && left.length === 0 ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    process.exitCode = main();
}
