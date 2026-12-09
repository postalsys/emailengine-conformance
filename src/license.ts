// A short-lived EmailEngine license for one CI job, minted by postalsys.com (POST /licenses/ci).
//
// EmailEngine verifies licenses offline against keys built into each release, so the suite cannot
// commit one. A job holding a CI token (the EE_CI_LICENSE_TOKEN secret) asks for a license that
// expires within a day and hands its `file` to the build under test as EENGINE_PREPARED_LICENSE.
// Minting is the one request a hermetic run makes to the internet, so it happens before the
// no-egress guard is switched on. A run without a token (a fork, a contributor's laptop) gets null
// and skips the scenarios that need running workers.

export const DEFAULT_LICENSE_URL = 'https://postalsys.com/licenses/ci';
export const MAX_HOURS = 24;

/**
 * A limited license tier. postalsys.com signs a CI license of a tier with the limits key and that
 * tier's limits (developer: 5 accounts, one worker of each kind, forced error reports and usage report,
 * the Developer plan notice; starter: 25 accounts, monthly). Without one the license has no limits
 */
export type LicenseTier = 'developer' | 'starter';
export const LICENSE_TIERS: readonly LicenseTier[] = ['developer', 'starter'];

export interface CiLicense {
    /** Hex license key, as shown in the Backoffice */
    key: string;
    /** ISO 8601 expiry */
    expires: string;
    /** The license file, for EENGINE_PREPARED_LICENSE. A secret: never print it */
    file: string;
}

export interface MintOptions {
    token: string;
    /** Recorded in the license; the CI run id is a good choice */
    hostname?: string;
    /** 1 to 24, default 24 */
    hours?: number;
    /** A limited license of this tier; needs a postalsys.com that knows tiers (see LicenseTier) */
    tier?: LicenseTier;
    url?: string;
    fetch?: typeof globalThis.fetch;
}

export class LicenseMintError extends Error {
    readonly status: number;
    readonly code: string | undefined;

    constructor(message: string, status: number, code?: string) {
        super(message);
        this.name = 'LicenseMintError';
        this.status = status;
        this.code = code;
    }
}

/** The CI token from the environment, or null when this run has none */
export function ciLicenseToken(env: NodeJS.ProcessEnv = process.env): string | null {
    const token = (env.EE_CI_LICENSE_TOKEN || '').trim();
    return token || null;
}

export async function mintCiLicense(options: MintOptions): Promise<CiLicense> {
    const { token, hostname, hours, tier, url = DEFAULT_LICENSE_URL, fetch = globalThis.fetch } = options;
    if (hours !== undefined && (!Number.isInteger(hours) || hours < 1 || hours > MAX_HOURS)) {
        throw new RangeError(`hours must be an integer from 1 to ${MAX_HOURS}`);
    }
    if (tier !== undefined && !LICENSE_TIERS.includes(tier)) {
        throw new RangeError(`tier must be one of ${LICENSE_TIERS.join(', ')}`);
    }

    const body: Record<string, unknown> = {};
    if (hostname !== undefined) {
        body.hostname = hostname;
    }
    if (hours !== undefined) {
        body.hours = hours;
    }
    if (tier !== undefined) {
        body.tier = tier;
    }

    const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });

    let payload: Record<string, unknown> = {};
    try {
        payload = (await res.json()) as Record<string, unknown>;
    } catch {
        // a proxy or an outage page; the status says enough
    }

    if (!res.ok || payload.success !== true) {
        const code = typeof payload.code === 'string' ? payload.code : undefined;
        const reason = typeof payload.error === 'string' ? payload.error : res.statusText;
        throw new LicenseMintError(`Failed to mint a CI license: ${res.status} ${reason}`, res.status, code);
    }

    const { key, expires, file } = payload;
    if (typeof key !== 'string' || typeof expires !== 'string' || typeof file !== 'string') {
        throw new LicenseMintError('Failed to mint a CI license: unexpected response', res.status);
    }
    return { key, expires, file };
}

/**
 * Lines that tell GitHub Actions to mask a secret in every later log line. A multi-line value is
 * masked line by line, because Actions matches masks within one line.
 */
export function githubMaskCommands(secret: string): string[] {
    return [...new Set(secret.split(/\r?\n/).map(line => line.trim()))].filter(Boolean).map(line => `::add-mask::${line}`);
}
