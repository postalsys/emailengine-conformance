// The coverage manifest (coverage/manifest.json): every item of an EmailEngine build's published
// surface, each marked covered by scenarios, planned for a phase, or dropped with a reason.
//
// The items come from the surface fixture (fixtures/emailengine/surface.json), which EmailEngine's
// own test/conformance-surface-test.js generates from its route registration, its webhook events,
// its settings schema, ENVIRONMENT.md and its CLI command table, plus the feature areas and the
// Node runtime decisions of the plan, which are written in the manifest itself. Nothing here
// reads EmailEngine's source: the fixture is the contract.

export type CoverageStatus = 'covered' | 'planned' | 'dropped';

/** The plan has seven phases; a planned item names one of them */
export const PHASES = 7;

export const RUNTIME_DECISIONS = ['keep', 'map', 'drop', 'replace'] as const;
export type RuntimeDecision = (typeof RUNTIME_DECISIONS)[number];

export interface ManifestEntry {
    status: CoverageStatus;
    /** Scenario ids that cover the item, for `covered` */
    scenarios?: string[];
    /** The plan phase (1 to PHASES) that covers it, for `planned` */
    phase?: number;
    /** Why it is not covered, for `dropped` */
    reason?: string;
    /** For a runtime item: what the Rust build does with it */
    decision?: RuntimeDecision;
    note?: string;
}

export interface Manifest {
    items: Record<string, ManifestEntry>;
}

export interface SurfaceRoute {
    method: string;
    path: string;
    auth: string;
    surface: 'api' | 'admin' | 'core';
    conditional?: string;
}

export interface Surface {
    routes: SurfaceRoute[];
    webhookEvents: { event: string; name: string; description: string; conditional?: string }[];
    settings: { key: string; privileged?: boolean; hidden?: boolean }[];
    environment: string[];
    cli: string[];
}

/** The item ids a surface fixture defines */
export function surfaceItemIds(surface: Surface): string[] {
    return [
        ...surface.routes.map(route => `route:${route.method} ${route.path}`),
        ...surface.webhookEvents.map(entry => `event:${entry.event}`),
        ...surface.settings.map(entry => `setting:${entry.key}`),
        ...surface.environment.map(name => `env:${name}`),
        ...surface.cli.map(command => `cli:${command}`)
    ];
}

// Items the manifest defines itself: the feature areas of the plan and the Node runtime decisions
const OWN_PREFIXES = ['area:', 'runtime:'];

/**
 * Everything wrong with a manifest, as one message per problem. Empty when the manifest covers the
 * surface exactly and every entry is complete
 *
 * @param manifest - the parsed coverage/manifest.json
 * @param surface - the parsed surface fixture
 * @param scenarioIds - the ids of the scenarios that exist
 */
export function checkManifest(manifest: Manifest, surface: Surface, scenarioIds: Iterable<string> = []): string[] {
    const known = new Set(scenarioIds);
    const { missing, stale } = diffItems(manifest, surface);
    return [
        ...missing.map(id => `${id}: not in the manifest; mark it covered, planned or dropped`),
        ...stale.map(id => `${id}: in the manifest but not in the surface; remove it`),
        ...Object.entries(manifest.items || {})
            .filter(([id]) => !stale.includes(id))
            .flatMap(([id, entry]) => checkEntry(id, entry, known))
    ];
}

/**
 * The surface items the manifest lacks, and the manifest entries the surface no longer has
 *
 * @param manifest - the parsed coverage/manifest.json
 * @param surface - the parsed surface fixture
 */
export function diffItems(manifest: Manifest, surface: Surface): { missing: string[]; stale: string[] } {
    const items = manifest.items || {};
    const expected = new Set(surfaceItemIds(surface));
    return {
        missing: [...expected].filter(id => !Object.hasOwn(items, id)),
        stale: Object.keys(items).filter(id => !expected.has(id) && !OWN_PREFIXES.some(prefix => id.startsWith(prefix)))
    };
}

function checkEntry(id: string, entry: ManifestEntry, known: Set<string>): string[] {
    const problems: string[] = [];
    switch (entry.status) {
        case 'covered': {
            const scenarios = entry.scenarios || [];
            if (!scenarios.length) {
                problems.push(`${id}: covered by no scenario`);
            }
            for (const scenario of scenarios) {
                if (!known.has(scenario)) {
                    problems.push(`${id}: covered by "${scenario}", which does not exist`);
                }
            }
            break;
        }
        case 'planned': {
            const phase = entry.phase ?? 0;
            if (!Number.isInteger(phase) || phase < 1 || phase > PHASES) {
                problems.push(`${id}: planned for no phase (1 to ${PHASES})`);
            }
            break;
        }
        case 'dropped':
            if (!entry.reason || !entry.reason.trim()) {
                problems.push(`${id}: dropped without a reason`);
            }
            break;
        default:
            problems.push(`${id}: status must be covered, planned or dropped`);
    }
    if (id.startsWith('runtime:') && !RUNTIME_DECISIONS.includes(entry.decision as RuntimeDecision)) {
        problems.push(`${id}: a runtime item needs a decision (${RUNTIME_DECISIONS.join(', ')})`);
    }
    return problems;
}

/** Counts of entries by status, for the report */
export function summarize(manifest: Manifest): Record<CoverageStatus, number> {
    const counts: Record<CoverageStatus, number> = { covered: 0, planned: 0, dropped: 0 };
    for (const entry of Object.values(manifest.items || {})) {
        if (Object.hasOwn(counts, entry.status)) {
            counts[entry.status]++;
        }
    }
    return counts;
}
