// A local HTTP server that records every request and answers from a route table. The fake license
// server and the webhook recorder are both built on it.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { listenLoopback, parseJsonOrText } from '../runner/net.ts';

export interface RecordedRequest {
    method: string;
    path: string;
    headers: Record<string, string | string[] | undefined>;
    body: string;
    /** The body parsed as JSON, or undefined */
    json: unknown;
    receivedAt: number;
}

export interface Reply {
    status?: number;
    headers?: Record<string, string>;
    body?: unknown;
}

export type Responder = (request: RecordedRequest) => Reply | Promise<Reply>;

export interface RecordingServer {
    readonly url: string;
    readonly requests: RecordedRequest[];
    /** Resolves with the first request, recorded now or later, that the test accepts */
    waitFor(test: (request: RecordedRequest) => boolean, timeoutMs?: number): Promise<RecordedRequest>;
    /** Replaces the answer for a "METHOD /path" key */
    respond(key: string, responder: Responder): void;
    close(): Promise<void>;
}

export async function startRecordingServer(
    routes: Record<string, Responder> = {},
    fallback: Responder = () => ({ status: 404, body: { error: 'Not found' } }),
    /** a fixed port, for an address a build stores encrypted and so must find again; a free one otherwise */
    listenPort = 0
): Promise<RecordingServer> {
    const table = new Map(Object.entries(routes));
    const requests: RecordedRequest[] = [];
    const waiters = new Set<{ test: (request: RecordedRequest) => boolean; resolve: (request: RecordedRequest) => void }>();

    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', async () => {
            const body = Buffer.concat(chunks).toString('utf8');
            const parsed = parseJsonOrText(body);
            const json = typeof parsed === 'string' ? undefined : parsed;
            const path = (req.url || '/').split('?')[0] || '/';
            const recorded: RecordedRequest = { method: req.method || 'GET', path, headers: req.headers, body, json, receivedAt: Date.now() };
            requests.push(recorded);
            for (const waiter of waiters) {
                if (waiter.test(recorded)) {
                    waiters.delete(waiter);
                    waiter.resolve(recorded);
                }
            }

            const responder = table.get(`${recorded.method} ${path}`) || fallback;
            let reply: Reply;
            try {
                reply = await responder(recorded);
            } catch (err) {
                // a responder bug is the scenario's failure, not a crash of the test process
                reply = { status: 500, body: { error: (err as Error).message } };
            }
            const payload = reply.body === undefined ? '' : typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
            res.writeHead(reply.status ?? 200, Object.assign({ 'Content-Type': 'application/json' }, reply.headers));
            res.end(payload);
        });
    });

    const port = await listenLoopback(server, listenPort);

    return {
        url: `http://127.0.0.1:${port}`,
        requests,
        waitFor(test, timeoutMs = 30000) {
            const found = requests.find(test);
            if (found) {
                return Promise.resolve(found);
            }
            return new Promise((resolve, reject) => {
                const waiter = { test, resolve };
                waiters.add(waiter);
                setTimeout(() => {
                    if (waiters.delete(waiter)) {
                        reject(new Error(`No matching request within ${timeoutMs} ms; got ${requests.map(r => `${r.method} ${r.path}`).join(', ') || 'none'}`));
                    }
                }, timeoutMs).unref();
            });
        },
        respond(key, responder) {
            table.set(key, responder);
        },
        close() {
            return new Promise(resolve => {
                server.closeAllConnections();
                server.close(() => resolve());
            });
        }
    };
}
