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

import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright';

// runs in the page before its own scripts, as source text: the harness compiles for Node, without DOM types
const NO_MOTION = `{
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('*, *::before, *::after { transition: none !important; animation: none !important; }');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}`;

/**
 * Signs a page in through the admin login form, for an instance whose admin password was set (the message browser
 * asks for one). The first admin request after the password was set through the CLI may answer with a redirect to
 * itself, which the browser follows.
 */
/**
 * Waits until an admin dialog has finished opening. FlyonUI's overlay shows the dialog first and completes its open on a
 * timer; a click on one of its buttons before then is undone when the open completes, and the dialog stays.
 */
export async function dialogOpened(dialog: Locator, timeout = 10000): Promise<void> {
    await dialog.waitFor({ timeout });
    await dialog.page().waitForFunction(el => !el.classList.contains('overlay') || el.classList.contains('opened'), await dialog.elementHandle(), { timeout });
}

/** Waits until an element's attribute holds a value: the admin scripts update state attributes a frame after what drives them */
export async function attributeBecomes(locator: Locator, name: string, value: string, timeout = 5000): Promise<void> {
    await locator
        .page()
        .waitForFunction(
            ([el, attr, want]) => (el as { getAttribute(name: string): string | null }).getAttribute(attr as string) === want,
            [await locator.elementHandle({ timeout }), name, value] as const,
            { timeout }
        );
}

export async function adminLogin(page: Page, password: string): Promise<void> {
    await page.goto('/admin/login');
    await page.getByRole('textbox', { name: 'Username' }).fill('admin');
    await page.getByRole('textbox', { name: 'Password' }).fill(password);
    await page.getByRole('button', { name: /log in|sign in/i }).click();
    await page.waitForURL(url => !url.pathname.startsWith('/admin/login'));
}

export interface AdminBrowser {
    /** a new page (in a context of its own) with console errors recorded */
    page(): Promise<Page>;
    /** console errors and page errors of every page this browser opened, in order */
    readonly errors: string[];
    /** the errors recorded since the last call, so a test checks its own and not an earlier test's */
    takeErrors(): string[];
    close(): Promise<void>;
}

export async function openAdminBrowser(baseUrl: string): Promise<AdminBrowser> {
    const browser: Browser = await chromium.launch();
    const contexts: BrowserContext[] = [];
    const errors: string[] = [];
    let taken = 0;
    return {
        errors,
        takeErrors() {
            const fresh = errors.slice(taken);
            taken = errors.length;
            return fresh;
        },
        async page() {
            const context = await browser.newContext({ baseURL: baseUrl });
            contexts.push(context);
            await context.addInitScript({ content: NO_MOTION });
            const page = await context.newPage();
            page.on('console', message => {
                // a transport failure of the machine the browser runs on (Windows runners run out of socket buffers
                // now and then) says nothing about the page
                if (message.type() === 'error' && !/net::ERR_NO_BUFFER_SPACE/.test(message.text())) {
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
