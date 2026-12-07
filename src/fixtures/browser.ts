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

import { chromium, type Browser, type BrowserContext, type CDPSession, type Locator, type Page } from 'playwright';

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
    // submitted from the field, as a person presses Enter: the page may offer other sign-in buttons (a passkey)
    await page.getByRole('textbox', { name: 'Password' }).press('Enter');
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

/** A virtual authenticator on the page, answering WebAuthn requests without a person (Chromium, over the DevTools protocol) */
export async function virtualAuthenticator(page: Page, transport: 'internal' | 'usb' = 'internal'): Promise<{ cdp: CDPSession; id: string }> {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: { protocol: 'ctap2', transport, hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true }
    });
    return { cdp, id: authenticatorId };
}

/**
 * Registers a passkey from the passkeys page, which the page is on, with the authenticator the page holds. The dialog is
 * found by visibility: builds before 2.92 do not name it
 */
export async function registerPasskey(page: Page, name: string, password: string, opened?: (dialog: Locator) => Promise<void>): Promise<void> {
    // the button is wired by the page's script
    await page.waitForLoadState('load');
    await page.getByRole('button', { name: 'Add passkey' }).click();
    const dialog = page.getByRole('dialog').filter({ visible: true });
    await dialogOpened(dialog);
    await opened?.(dialog);
    await dialog.getByRole('textbox', { name: 'Passkey name' }).fill(name);
    await dialog.getByRole('textbox', { name: 'Current password' }).fill(password);
    await dialog.getByRole('button', { name: 'Register passkey' }).click();
    await page.getByRole('row').filter({ hasText: name }).waitFor({ timeout: 15000 });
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
            // UTC whatever the machine: the admin pages report the browser's time zone and the build stores it, so a
            // local run would otherwise record the machine's own zone (and differ from CI, whose runners are UTC)
            const context = await browser.newContext({ baseURL: baseUrl, timezoneId: 'UTC' });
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
