// Interface locales. The list a build offers is the `locale` setting's enum in the published API document
// (fixtures/emailengine/openapi.json, SettingLocale): every value in it is accepted as the default locale and read
// back, a value outside it is refused, and a public page answers in the language the visitor asks for. Russian and
// Ukrainian are checked by their text, as the newest additions, so a build that lists a locale but ships no
// catalog for it shows up here.
// Runs without a license: everything here is served by the API worker.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { startInstance, type Instance } from '../src/instance.ts';

const openapi = JSON.parse(readFileSync(new URL('../fixtures/emailengine/openapi.json', import.meta.url), 'utf8')) as {
    components: { schemas: Record<string, { enum?: string[] }> };
};
const LOCALES = openapi.components.schemas.SettingLocale?.enum || [];

// The catch-all page's message, in the language each header asks for
const NOT_FOUND: Record<string, string> = {
    en: 'Requested page not found',
    ru: 'Запрошенная страница не найдена',
    uk: 'Запитану сторінку не знайдено'
};

let instance: Instance;

before(async () => {
    instance = await startInstance();
});

after(async () => {
    await instance?.stop();
});

test('the published document lists the locales', () => {
    assert.ok(LOCALES.length >= 16, `SettingLocale lists the locales (${LOCALES.length})`);
    for (const locale of ['en', 'ru', 'uk']) {
        assert.ok(LOCALES.includes(locale), `SettingLocale lists ${locale}`);
    }
});

test('every listed locale is accepted as the default locale and read back', async () => {
    for (const locale of LOCALES) {
        const saved = await instance.api('POST', '/v1/settings', { locale });
        assert.equal(saved.status, 200, `POST /v1/settings accepts locale ${locale}`);
        const read = await instance.api('GET', '/v1/settings?locale=true');
        assert.equal((read.body as { locale?: string }).locale, locale, `GET /v1/settings reads back ${locale}`);
    }
    const refused = await instance.api('POST', '/v1/settings', { locale: 'xx' });
    assert.equal(refused.status, 400, 'a locale outside the list is refused');
    assert.equal((await instance.api('POST', '/v1/settings', { locale: 'en' })).status, 200);
});

test('a public page answers in the language the visitor asks for', async () => {
    for (const [language, message] of Object.entries(NOT_FOUND)) {
        const res = await fetch(instance.baseUrl + '/conformance-no-such-page', {
            headers: { 'Accept-Language': `${language},en;q=0.5` },
            redirect: 'manual',
            signal: AbortSignal.timeout(15000)
        });
        const text = await res.text();
        assert.equal(res.status, 404);
        assert.ok(text.includes(message), `the 404 page for Accept-Language ${language} says "${message}"`);
    }
});
