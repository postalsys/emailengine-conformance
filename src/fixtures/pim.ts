// Calendars, contacts and tasks of an account: the first sync round of a feature only records what is there and
// announces nothing, so a scenario that changes data on the provider's side waits for it to finish first.

import type { Instance } from '../instance.ts';
import { waitUntil } from './poll.ts';

/** Waits until the account's last round of every feature given has finished (its status says `synced`) */
export async function waitForFirstRound(instance: Instance, account: string, features = ['calendar', 'contacts', 'tasks'], timeoutMs = 150000): Promise<void> {
    await waitUntil(
        async () => {
            const res = await instance.api('GET', `/v1/account/${encodeURIComponent(account)}/calendar-contacts`);
            const status = res.status === 200 ? (res.body as Record<string, { state?: string }>) : null;
            return status && features.every(feature => status[feature]?.state === 'synced');
        },
        `the first calendar, contacts and tasks round of ${account}`,
        timeoutMs
    );
}
