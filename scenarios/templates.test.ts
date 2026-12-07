// Template rendering against a corpus of the constructs the phase 1 template audit lists
// (docs/duration-and-template-audit.md): Handlebars core, the comparison helpers, prototype properties, the Markdown
// format with its escaping and scheme stripping, the text part generated from the HTML, and a stored template rendered
// by id. Each case is rendered through POST /v1/account/{account}/submit with dryRun, which returns the composed
// message instead of sending it, and its subject, HTML and text parts are compared with goldens/templates.json
// (recorded from a Node build with UPDATE_GOLDENS=1).
//
// Comparison rule: the subject exactly; the HTML and the text with whitespace normalized (runs of whitespace are one
// space, none between tags), because the exact layout of the Markdown and html-to-text output is the libraries' and not
// a contract. Needs running workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { simpleParser } from 'mailparser';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { waitForAccountState } from '../src/fixtures/poll.ts';
import { goldenUrl } from '../src/goldens.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ACCOUNT = 'templates';
const GOLDEN_URL = goldenUrl('templates.json');

interface Case {
    /** rendered as is, not wrapped in {{#with params}} */
    bare?: boolean;
    subject?: string;
    html: string;
    text?: string;
    format?: 'html' | 'markdown';
    params: Record<string, unknown>;
}

const PARAMS = {
    name: 'Ada <Lovelace> & "Co"',
    raw: '<b>bold</b>',
    count: 3,
    zero: 0,
    empty: '',
    items: ['first', 'second', 'third'],
    order: { id: '4815', total: 42.5, lines: [{ sku: 'A-1', qty: 2 }] },
    key: 'id',
    flags: { vip: true, trial: false }
};

const CASES: Record<string, Case> = {
    'escaped and raw values': { subject: 'Hello {{name}}', html: '<p>{{name}} {{{raw}}} {{raw}}</p>', params: PARAMS },
    'if, unless and else': {
        html: '<p>{{#if count}}has count{{else}}no count{{/if}} {{#if zero}}zero is truthy{{else}}zero is falsy{{/if}} {{#unless empty}}empty is falsy{{/unless}}</p>',
        params: PARAMS
    },
    'each with index, key and parent scope': {
        html: '<ul>{{#each items}}<li>{{@index}}:{{this}}:{{../count}}</li>{{/each}}</ul><p>{{#each order}}{{@key}} {{/each}}</p>',
        params: PARAMS
    },
    'with and lookup': { html: '<p>{{#with order}}{{id}} {{total}}{{/with}} {{lookup order key}}</p>', params: PARAMS },
    'comments and whitespace control': { html: '<p>{{! a comment }}{{!-- a long comment --}}a  {{~count~}}  b</p>', params: PARAMS },
    'comparison helpers': {
        html: '<p>{{#equals count "3"}}loose equal{{else}}not equal{{/equals}} {{#notEquals count 4}}not four{{/notEquals}} {{#greaterThan count 2}}more than two{{/greaterThan}} {{#lessThan count 2}}less{{else}}not less{{/lessThan}} {{#and flags.vip count}}both{{/and}} {{#or flags.trial zero}}either{{else}}neither{{/or}}</p>',
        params: PARAMS
    },
    'prototype properties render empty': { html: '<p>[{{constructor}}][{{__proto__}}][{{toString}}][{{order.constructor}}]</p>', params: PARAMS },
    'missing values render empty': { subject: 'Order {{order.missing}}{{nothing}}', html: '<p>[{{nothing.deeper}}]</p>', params: PARAMS },
    'markdown with escaped values': {
        format: 'markdown',
        subject: 'Markdown for {{name}}',
        html: '# Hello {{name}}\n\nA list:\n\n{{#each items}}- *{{this}}*\n{{/each}}\n\nRaw: {{{raw}}}\n\nEscaped: {{raw}}',
        params: PARAMS
    },
    'markdown strips unsafe link and image schemes': {
        format: 'markdown',
        html: '[ok](https://example.com) [mail](mailto:a@example.com) [bad](javascript:alert(1)) ![img](data:image/gif;base64,R0lGODlhAQABAAAAACw=) ![bad](javascript:alert(2))',
        params: PARAMS
    },
    'text part generated from the HTML': {
        html: '<h1>Title</h1><p>First paragraph with <a href="https://example.com/x">a link</a>.</p><ul><li>one</li><li>two</li></ul><table><tr><td>a</td><td>b</td></tr></table>',
        params: PARAMS
    },
    'text part given alongside': { html: '<p>{{name}}</p>', text: 'Plain {{name}} {{count}}', params: PARAMS },
    'the context beside params': {
        bare: true,
        subject: 'For {{account.name}}',
        html: '<p>{{account.email}} {{rcpt.address}} {{params.count}} [{{service.url}}]</p>',
        params: PARAMS
    }
};

// Values are under params in the render context, beside account, rcpt and service; the corpus reads them as the
// context of a {{#with params}} block
const wrap = (value: string | undefined, bare?: boolean) => (value === undefined || bare ? value : `{{#with params}}${value}{{/with}}`);

let imapkit: ImapKit;
let instance: Instance;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 1, userPattern: 'user{n}@example.com' });
    instance = await startInstance({ env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate } });
    const created = await instance.api('POST', '/v1/account', { account: ACCOUNT, name: 'Templates', ...imapkit.account(1) });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await waitForAccountState(instance, ACCOUNT);
});

after(async () => {
    await Promise.allSettled([instance?.stop(), imapkit?.stop()]);
});

const normalize = (value: string | false | undefined) => (value || '').replace(/>\s+</g, '><').replace(/\s+/g, ' ').trim();

interface Rendered {
    subject: string;
    html: string;
    text: string;
}

async function render(body: Record<string, unknown>): Promise<Rendered> {
    const res = await instance.api('POST', `/v1/account/${ACCOUNT}/submit`, { to: [{ address: 'nobody@example.com' }], dryRun: true, ...body });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const preview = (res.body as { preview?: string }).preview;
    assert.ok(preview, 'dryRun returns the composed message');
    const parsed = await simpleParser(Buffer.from(preview, 'base64'));
    return { subject: parsed.subject || '', html: normalize(parsed.html), text: normalize(parsed.text) };
}

test('every case of the corpus renders as the golden records', { skip, timeout: 120000 }, async () => {
    const rendered: Record<string, Rendered> = {};
    for (const [name, item] of Object.entries(CASES)) {
        rendered[name] = await render({
            subject: wrap(item.subject, item.bare) || name,
            html: wrap(item.html, item.bare),
            ...(item.text ? { text: wrap(item.text, item.bare) } : {}),
            render: { format: item.format || 'html', params: item.params }
        });
    }

    // a stored template, rendered by its id
    const stored = await instance.api('POST', '/v1/templates/template', {
        account: null,
        name: 'Conformance',
        format: 'html',
        content: { subject: 'Stored for {{params.name}}', html: '<p>{{#each params.items}}{{this}} {{/each}}</p>' }
    });
    assert.equal(stored.status, 200, JSON.stringify(stored.body));
    rendered['a stored template by its id'] = await render({ template: (stored.body as { id: string }).id, render: { params: PARAMS } });

    if (process.env.UPDATE_GOLDENS === '1') {
        writeFileSync(GOLDEN_URL, JSON.stringify(rendered, null, 4) + '\n');
        return;
    }
    assert.ok(existsSync(GOLDEN_URL), 'goldens/templates.json exists (record it with UPDATE_GOLDENS=1)');
    const golden = JSON.parse(readFileSync(GOLDEN_URL, 'utf8')) as Record<string, Rendered>;
    const differences: string[] = [];
    for (const name of new Set([...Object.keys(golden), ...Object.keys(rendered)])) {
        for (const part of ['subject', 'html', 'text'] as const) {
            if (golden[name]?.[part] !== rendered[name]?.[part]) {
                differences.push(`${name} ${part}: ${JSON.stringify(golden[name]?.[part])} in the golden, ${JSON.stringify(rendered[name]?.[part])} rendered`);
            }
        }
    }
    assert.deepEqual(differences, [], `cases that render differently:\n  ${differences.join('\n  ')}`);
});

test('a template is created, read back, changed, listed and deleted, alone and with its account', { skip }, async () => {
    const created = await instance.api('POST', '/v1/templates/template', {
        account: ACCOUNT,
        name: 'Receipt',
        description: 'Sent after an order',
        format: 'markdown',
        content: { subject: 'Order {{params.id}}', text: 'Thanks', html: '# Thanks', previewText: 'Your order' }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = (created.body as { id: string; created: boolean }).id;
    assert.equal((created.body as { created: boolean }).created, true);

    const read = await instance.api('GET', `/v1/templates/template/${id}`);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    const template = read.body as { account: string; name: string; description: string; format: string; content: Record<string, string> };
    assert.deepEqual([template.account, template.name, template.description, template.format], [ACCOUNT, 'Receipt', 'Sent after an order', 'markdown']);
    assert.deepEqual(template.content, { subject: 'Order {{params.id}}', text: 'Thanks', html: '# Thanks', previewText: 'Your order' });

    const changed = await instance.api('PUT', `/v1/templates/template/${id}`, { name: 'Receipt v2', content: { subject: 'Your order {{params.id}}' } });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const after = (await instance.api('GET', `/v1/templates/template/${id}`)).body as typeof template;
    assert.equal(after.name, 'Receipt v2');
    assert.equal(after.content.subject, 'Your order {{params.id}}');

    const listed = (await instance.api('GET', `/v1/templates?account=${ACCOUNT}`)).body as { templates: { id: string }[] };
    assert.ok(
        listed.templates.some(entry => entry.id === id),
        'listed for its account'
    );

    assert.equal((await instance.api('DELETE', `/v1/templates/template/${id}`)).status, 200);
    assert.equal((await instance.api('GET', `/v1/templates/template/${id}`)).status, 404);

    // deleting the templates of an account removes every one of them
    for (const name of ['One', 'Two']) {
        assert.equal(
            (await instance.api('POST', '/v1/templates/template', { account: ACCOUNT, name, format: 'html', content: { html: '<p>x</p>' } })).status,
            200
        );
    }
    const flushed = await instance.api('DELETE', `/v1/templates/account/${ACCOUNT}?force=true`);
    assert.equal(flushed.status, 200, JSON.stringify(flushed.body));
    const left = (await instance.api('GET', `/v1/templates?account=${ACCOUNT}`)).body as { templates: { account: string }[] };
    assert.deepEqual(
        left.templates.filter(entry => entry.account === ACCOUNT),
        []
    );
});
