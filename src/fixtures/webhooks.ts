// The webhook receiver of a scenario: a recording server the build delivers to, and a wait for the webhook a
// scenario expects that reports what arrived instead when it does not come.

import { startRecordingServer, type RecordedRequest, type RecordingServer } from './recording-server.ts';

export interface Webhook {
    event: string;
    account: string;
    path?: string;
    data?: Record<string, unknown>;
}

export interface WebhookReceiver {
    /** where the build posts webhooks */
    readonly url: string;
    readonly server: RecordingServer;
    /** the webhooks received so far */
    received(): Webhook[];
    /**
     * Waits for a webhook of an event and account that the test accepts. The default 60 s covers a change on an IMAP
     * server, which reaches the build once its connection starts IDLE (ImapFlow does after 15 s of quiet)
     */
    waitFor(event: string, account: string, test?: (hook: Webhook) => boolean, timeoutMs?: number): Promise<Webhook>;
    close(): Promise<void>;
}

const asWebhook = (request: RecordedRequest) => (request.json || {}) as Webhook;

/** Starts a receiver; `port` fixes its address, for a URL a build stores encrypted (the upgrade tier) */
export async function startWebhookReceiver(port = 0): Promise<WebhookReceiver> {
    const server = await startRecordingServer({ 'POST /webhook': () => ({ status: 200, body: { ok: true } }) }, undefined, port);
    const received = () => server.requests.map(asWebhook);
    return {
        url: `${server.url}/webhook`,
        server,
        received,
        async waitFor(event, account, test = () => true, timeoutMs = 60000) {
            try {
                const request = await server.waitFor(request => {
                    const hook = asWebhook(request);
                    return hook.event === event && hook.account === account && test(hook);
                }, timeoutMs);
                return asWebhook(request);
            } catch (err) {
                const seen = received().map(hook => `${hook.event}${hook.data ? ' ' + JSON.stringify(hook.data).slice(0, 160) : ''}`);
                throw new Error(`No ${event} webhook for ${account} within ${timeoutMs} ms. Got: ${seen.join(' | ') || 'none'}`, { cause: err });
            }
        },
        close: () => server.close()
    };
}
