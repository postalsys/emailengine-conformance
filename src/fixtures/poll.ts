// Waiting on a condition a scenario can only poll for: a listing, an account state, a counter.

import assert from 'node:assert/strict';

import type { Instance } from '../instance.ts';

/** Calls check every 500 ms until it returns a truthy value, which it resolves with; fails naming what never happened */
export async function waitUntil<T>(check: () => Promise<T | false | null | undefined>, what: string, timeoutMs = 60000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await check();
        if (value) {
            return value;
        }
        assert.ok(Date.now() < deadline, what);
        await new Promise(resolve => setTimeout(resolve, 500));
    }
}

/** Waits until an account reports the state, failing at once on authenticationError or connectError */
export async function waitForAccountState(instance: Instance, account: string, state = 'connected', timeoutMs = 90000): Promise<void> {
    await waitUntil(
        async () => {
            const current = ((await instance.api('GET', `/v1/account/${encodeURIComponent(account)}`)).body as { state: string }).state;
            assert.ok(current === state || !['authenticationError', 'connectError'].includes(current), `${account} reached ${current}`);
            return current === state;
        },
        `${account} reaches ${state}`,
        timeoutMs
    );
}

export interface ListedMessage {
    id: string;
    subject: string;
    messageId: string;
}

/** Lists a folder of an account, up to 100 messages */
export async function listMessages(instance: Instance, account: string, path: string): Promise<ListedMessage[]> {
    const res = await instance.api('GET', `/v1/account/${encodeURIComponent(account)}/messages?path=${encodeURIComponent(path)}&pageSize=100`);
    return ((res.body as { messages?: ListedMessage[] }).messages || []) as ListedMessage[];
}

/** Waits until a folder lists a message the test accepts, and resolves with it */
export function waitForMessage(instance: Instance, account: string, path: string, test: (message: ListedMessage) => boolean, timeoutMs = 60000) {
    return waitUntil(async () => (await listMessages(instance, account, path)).find(test), `${account} lists the message in ${path}`, timeoutMs);
}
