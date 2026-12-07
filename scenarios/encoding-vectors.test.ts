// Encoding vectors (plan phase 6): values a Node build produced, from fixtures/vectors.json (written by
// scripts/generate-vectors.mjs), and what any build reading them must make of them. A rewrite that changes a format
// fails here even when it reads back its own output: the stored secret, the signed link, the prepared value were
// written by Node and are already out in installations and in delivered mail.
//
// - a secret encrypted in the wd02 scheme, and in the wd01 scheme v2.81.2 wrote before FIPS mode, decrypts
// - tracking and unsubscribe links signed the current way and the legacy way are honored, a tampered one is not
// - the prepared password signs the admin in, the prepared token authenticates
// - a license blob is honored as issued, and a tampered one stops the build at startup
// - a webhook is signed as receivers verify it: HMAC-SHA256 of the body with the service secret, base64url

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { mintLicenseFile, startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { adminLogin, openAdminBrowser } from '../src/fixtures/browser.ts';
import { connectRedis } from '../src/runner/redis-client.ts';
import { startWebhookReceiver } from '../src/fixtures/webhooks.ts';

const licensed = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the REST API';

interface Link {
    current: string;
    legacy: string;
}

const vectors = JSON.parse(readFileSync(new URL('../fixtures/vectors.json', import.meta.url), 'utf8')) as {
    secret: string;
    serviceSecret: string;
    encrypted: { plaintext: string; wd01: string; wd02: string };
    links: { click: Link & { target: string }; open: Link; unsubscribe: Link };
    prepared: { password: { value: string; password: string }; token: { value: string; token: string } };
};

/** A build with the vectors' secrets, a stored setting written by Node, and the prepared values */
async function start(webhooksValue: string): Promise<Instance> {
    return startInstance({
        env: {
            EENGINE_SECRET: vectors.secret,
            EENGINE_PREPARED_PASSWORD: vectors.prepared.password.value,
            EENGINE_PREPARED_TOKEN: vectors.prepared.token.value
        },
        beforeStart: async redisUrl => {
            const redis = await connectRedis(redisUrl);
            try {
                // stored as Node stores them: an encrypted setting as its bare ciphertext, the others as JSON
                await redis.command('HSET', 'settings', 'webhooks', webhooksValue, 'serviceSecret', JSON.stringify(vectors.serviceSecret));
            } finally {
                redis.close();
            }
        }
    });
}

for (const scheme of ['wd01', 'wd02'] as const) {
    test(`a secret Node encrypted in the ${scheme} scheme decrypts`, { skip: licensed, timeout: 90000 }, async () => {
        const instance = await start(vectors.encrypted[scheme]);
        try {
            const settings = await instance.api('GET', '/v1/settings?webhooks=true');
            assert.equal(settings.status, 200);
            assert.equal((settings.body as { webhooks: string }).webhooks, vectors.encrypted.plaintext);
        } finally {
            await instance.stop();
        }
    });
}

test('the prepared password signs in and the prepared token authenticates', { skip: licensed, timeout: 90000 }, async () => {
    const instance = await start(vectors.encrypted.wd02);
    try {
        const res = await fetch(`${instance.baseUrl}/v1/settings?serviceUrl=true`, { headers: { Authorization: `Bearer ${vectors.prepared.token.token}` } });
        assert.equal(res.status, 200, 'the prepared token is a token');
        const browser = await openAdminBrowser(instance.baseUrl);
        try {
            const page = await browser.page();
            await adminLogin(page, vectors.prepared.password.password);
            await page.goto('/admin');
            await page.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();
        } finally {
            await browser.close();
        }
    } finally {
        await instance.stop();
    }
});

test('tracking links Node signed are honored, the current way and the legacy way, and a tampered one is not', { timeout: 90000 }, async () => {
    const instance = await start(vectors.encrypted.wd02);
    try {
        const get = (path: string) => fetch(`${instance.baseUrl}${path}`, { redirect: 'manual' });
        const tamperSig = (path: string) => path.replace(/sig=([A-Za-z0-9_-])/, (_, first: string) => `sig=${first === 'A' ? 'B' : 'A'}`);

        for (const kind of ['current', 'legacy'] as const) {
            const click = await get(vectors.links.click[kind]);
            assert.equal(click.status, 302, `a ${kind} click link redirects`);
            assert.equal(click.headers.get('location'), vectors.links.click.target);

            const open = await get(vectors.links.open[kind]);
            assert.equal(open.status, 200, `a ${kind} open pixel answers`);
            assert.match(open.headers.get('content-type') || '', /image\/gif/);
        }

        const forged = await get(tamperSig(vectors.links.click.current));
        assert.notEqual(forged.status, 302, 'a tampered click link does not redirect');
        assert.notEqual(forged.headers.get('location'), vectors.links.click.target);
    } finally {
        await instance.stop();
    }
});

test('unsubscribe links Node signed open the page of their recipient, and a tampered one is refused', { skip: licensed, timeout: 90000 }, async () => {
    const instance = await start(vectors.encrypted.wd02);
    try {
        // the page loads the link's account
        const created = await instance.api('POST', '/v1/account', { account: 'vector-acct', name: 'Vector', email: 'vector-acct@example.com' });
        assert.equal(created.status, 200, JSON.stringify(created.body));
        const get = (path: string) => fetch(`${instance.baseUrl}${path}`, { redirect: 'manual' });
        for (const kind of ['current', 'legacy'] as const) {
            const page = await get(vectors.links.unsubscribe[kind]);
            assert.equal(page.status, 200, `a ${kind} unsubscribe link opens its page`);
            assert.match(await page.text(), /vector@example\.com/);
        }
        const forged = await get(vectors.links.unsubscribe.current.replace(/sig=([A-Za-z0-9_-])/, (_, first: string) => `sig=${first === 'A' ? 'B' : 'A'}`));
        assert.ok(forged.status >= 400, `a tampered unsubscribe link is refused: ${forged.status}`);
    } finally {
        await instance.stop();
    }
});

test('a webhook carries the signature receivers verify', { skip: licensed, timeout: 90000 }, async () => {
    // both inside the try: a server left open keeps the file from ending
    const receiver = await startWebhookReceiver();
    let instance: Instance | undefined;
    try {
        instance = await start(vectors.encrypted.wd02);
        assert.equal(
            (await instance.api('POST', '/v1/settings', { webhooksEnabled: true, webhooks: receiver.url, webhookEvents: ['accountAdded'] })).status,
            200
        );
        assert.equal((await instance.api('POST', '/v1/account', { account: 'vector-acct', name: 'Vector', email: 'vector-acct@example.com' })).status, 200);
        await receiver.waitFor('accountAdded', 'vector-acct');
        const delivery = receiver.server.requests.find(request => (request.json as { event?: string })?.event === 'accountAdded')!;
        // the documented format, which receivers' own code computes
        const expected = createHmac('sha256', vectors.serviceSecret).update(delivery.body).digest('base64url');
        assert.equal(delivery.headers['x-ee-wh-signature'], expected);
    } finally {
        await Promise.allSettled([instance?.stop(), receiver.close()]);
    }
});

test('a license blob is honored as issued, and a tampered one stops the build at startup', { skip: licensed, timeout: 120000 }, async () => {
    const issued = (await mintLicenseFile())!;
    // one character of the signature block changed
    const lines = issued.split(/\r?\n/);
    const signature = lines.findIndex((line, i) => i > 0 && /^[A-Za-z0-9+/=]{20,}$/.test(line));
    lines[signature] = (lines[signature][0] === 'A' ? 'B' : 'A') + lines[signature].slice(1);
    const tampered = lines.join('\r\n');

    // as issued: the build runs licensed
    const instance = await startInstance({ unlicensed: true, env: { EENGINE_PREPARED_LICENSE: issued } });
    try {
        const res = await instance.api('GET', '/v1/license');
        assert.equal(res.status, 200);
        assert.equal((res.body as { active?: boolean }).active, true);
    } finally {
        await instance.stop();
    }
    // tampered with: a prepared license that does not import stops the build at startup, saying so
    await assert.rejects(startInstance({ unlicensed: true, env: { EENGINE_PREPARED_LICENSE: tampered } }), /License import failed/);
});
