// A full root token carrying restrictions, provisioned the way an operator does it by hand. The API mints only
// narrowed or account-bound tokens and `emailengine tokens issue` takes no restrictions, so the token is issued with the
// CLI, exported (`tokens export`, the base64url msgpack record EENGINE_PREPARED_TOKEN also takes), revoked over the
// API so its id is free again, and imported back (`tokens import`) with the restrictions added to the record.

import assert from 'node:assert/strict';

import { decode, encode } from '@msgpack/msgpack';

import type { Instance } from '../instance.ts';

export interface RootTokenOptions {
    scopes: string[];
    restrictions?: Record<string, unknown>;
    expires?: Date;
}

export async function provisionRootToken(instance: Instance, options: RootTokenOptions): Promise<string> {
    const issued = await instance.cli(['tokens', 'issue', ...options.scopes.flatMap(scope => ['--scope', scope]), '--description', 'conformance root token']);
    const token = issued.stdout.trim();
    assert.match(token, /^[0-9a-f]{64}$/, issued.stderr || issued.stdout);

    const exported = await instance.cli(['tokens', 'export', '--token', token]);
    const record = decode(Buffer.from(exported.stdout.trim(), 'base64url')) as Record<string, unknown>;
    assert.ok(record && typeof record.id === 'string', `tokens export gave a record: ${exported.stderr}`);

    const revoked = await instance.api('DELETE', `/v1/tokens/${token}`);
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));

    if (options.restrictions) {
        record.restrictions = options.restrictions;
    }
    if (options.expires) {
        record.expires = options.expires.getTime();
    }
    const imported = await instance.cli(['tokens', 'import', '--token', Buffer.from(encode(record)).toString('base64url')]);
    assert.match(imported.stderr, /Token was imported/, imported.stderr || imported.stdout);
    return token;
}
