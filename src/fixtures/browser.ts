// A Chromium page on a build's admin UI, for the scenarios that drive it the way an operator does. Controls are found by
// role and accessible name (or label), never by id or class, so the same scenario can drive a UI built differently.
// The instance runs without an admin password, so /admin opens with no login.
//
// Chromium comes from `npx playwright install chromium`. Console errors and failed page scripts are collected per page,
// and a scenario asserts there were none.
//
// CSS transitions and animations are switched off in every page, as EmailEngine's own e2e helper does: the admin UI's
// dialogs and menus finish opening and closing on transitionend, and a click landing during the fade is swallowed or
// meets a backdrop left behind. The rule goes in as an adopted stylesheet, which the nonce CSP does not govern, so the
// policy stays enforced. Only the fade is lost, which no scenario asserts.

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';

// runs in the page before its own scripts, as source text: the harness compiles for Node, without DOM types
const NO_MOTION = `{
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('*, *::before, *::after { transition: none !important; animation: none !important; }');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}`;

export interface AdminBrowser {
    /** a new page (in a context of its own) with console errors recorded */
    page(): Promise<Page>;
    /** console errors and page errors of every page this browser opened, in order */
    readonly errors: string[];
    close(): Promise<void>;
}

export async function openAdminBrowser(baseUrl: string): Promise<AdminBrowser> {
    const browser: Browser = await chromium.launch();
    const contexts: BrowserContext[] = [];
    const errors: string[] = [];
    return {
        errors,
        async page() {
            const context = await browser.newContext({ baseURL: baseUrl });
            contexts.push(context);
            await context.addInitScript({ content: NO_MOTION });
            const page = await context.newPage();
            page.on('console', message => {
                if (message.type() === 'error') {
                    errors.push(`${page.url()}: ${message.text()}`);
                }
            });
            page.on('pageerror', err => errors.push(`${page.url()}: ${err.message}`));
            return page;
        },
        async close() {
            await Promise.allSettled(contexts.map(context => context.close()));
            await browser.close();
        }
    };
}
