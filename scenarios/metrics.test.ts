// The Prometheus surface of /metrics: what dashboards and alerts are written against. Every metric family EmailEngine
// defines must be exposed with the same name, type and HELP text, and its samples on a fresh instance must carry the
// same label names (goldens/metrics.json, recorded from a Node build with UPDATE_GOLDENS=1).
//
// Comparison rule: family names, types, HELP text and the label names of the samples. Values are never compared, nor
// which label values occur. The Node runtime's default families (nodejs_*, process_*) and the thread start and stop
// counters are left out: they describe the runtime, not EmailEngine, and a build on another runtime has none of them.
// Several gauges (the event loop delays, the IMAP connection and Graph subscription counts) get their first samples
// after an interval, so the exposition is read once each has them. Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { startInstance, type Instance } from '../src/instance.ts';
import { waitUntil } from '../src/fixtures/poll.ts';
import { goldenUrl } from '../src/goldens.ts';

interface Family {
    type: string;
    help: string;
    labels: string[];
}

// gauges that report on an interval: the exposition is settled once each has its first samples
const SETTLED = ['thread_event_loop_delay_p99_seconds', 'thread_event_loop_delay_max_seconds', 'imap_connections', 'outlook_subscriptions'];
const GOLDEN_URL = goldenUrl('metrics.json');
// the manifest's runtime:node-metrics item: the runtime's defaults and the thread start and stop counters
const RUNTIME = /^(nodejs_|process_|thread_starts$|thread_stops$)/;

let instance: Instance;

before(async () => {
    instance = await startInstance();
});

after(async () => {
    await instance?.stop();
});

/** The families of a Prometheus text exposition, with the label names their samples carry */
function parseExposition(text: string): Record<string, Family> {
    const families: Record<string, Family> = {};
    const family = (name: string) => (families[name] ??= { type: '', help: '', labels: [] });
    for (const line of text.split('\n')) {
        const meta = /^# (HELP|TYPE) (\S+) ?(.*)$/.exec(line);
        if (meta) {
            family(meta[2])[meta[1] === 'HELP' ? 'help' : 'type'] = meta[3];
            continue;
        }
        const sample = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})? /.exec(line);
        if (!sample) {
            continue;
        }
        // a histogram or summary sample belongs to its family: name_bucket, name_sum, name_count
        const name = sample[1] in families ? sample[1] : sample[1].replace(/_(bucket|sum|count)$/, '');
        const labels = [...(sample[2] || '').matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="/g)]
            .map(match => match[1])
            .filter(label => label !== 'le' && label !== 'quantile');
        const entry = family(name);
        entry.labels = [...new Set([...entry.labels, ...labels])].sort();
    }
    return Object.fromEntries(
        Object.entries(families)
            .filter(([name]) => !RUNTIME.test(name))
            .sort(([a], [b]) => a.localeCompare(b))
    );
}

test('every EmailEngine metric family is exposed as the golden records', { timeout: 60000 }, async () => {
    const read = async () => {
        const res = await fetch(`${instance.baseUrl}/metrics`, { headers: { Authorization: `Bearer ${instance.token}` } });
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type') || '', /^text\/plain/);
        return res.text();
    };
    const text = await waitUntil(
        async () => {
            const current = await read();
            return SETTLED.every(name => new RegExp(`^${name}\\{`, 'm').test(current)) && current;
        },
        `${SETTLED.join(', ')} have samples`,
        30000
    );
    const served = parseExposition(text);

    if (process.env.UPDATE_GOLDENS === '1') {
        writeFileSync(GOLDEN_URL, JSON.stringify(served, null, 4) + '\n');
        return;
    }
    assert.ok(existsSync(GOLDEN_URL), 'goldens/metrics.json exists (record it with UPDATE_GOLDENS=1)');
    const golden = JSON.parse(readFileSync(GOLDEN_URL, 'utf8')) as Record<string, Family>;
    const differences: string[] = [];
    for (const name of new Set([...Object.keys(golden), ...Object.keys(served)])) {
        if (!served[name]) {
            differences.push(`${name}: not exposed`);
        } else if (!golden[name]) {
            differences.push(`${name}: not in the golden (${JSON.stringify(served[name])})`);
        } else {
            for (const key of ['type', 'help', 'labels'] as const) {
                if (JSON.stringify(golden[name][key]) !== JSON.stringify(served[name][key])) {
                    differences.push(`${name} ${key}: ${JSON.stringify(golden[name][key])} in the golden, ${JSON.stringify(served[name][key])} served`);
                }
            }
        }
    }
    assert.deepEqual(differences, [], `metric families that differ:\n  ${differences.join('\n  ')}`);
});

test('the endpoint needs a token', async () => {
    const res = await fetch(`${instance.baseUrl}/metrics`);
    await res.arrayBuffer();
    assert.equal(res.status, 401);
});
