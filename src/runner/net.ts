// Small helpers the runner and the fixtures share.

import type { AddressInfo } from 'node:net';

interface Listenable {
    listen(port: number, host: string, callback: () => void): unknown;
    address(): AddressInfo | string | null;
    once(event: 'error', listener: (err: Error) => void): unknown;
    off(event: 'error', listener: (err: Error) => void): unknown;
}

/** Listens on a free port of the loopback interface and resolves with the port */
export function listenLoopback(server: Listenable, port = 0): Promise<number> {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
            server.off('error', reject);
            resolve((server.address() as AddressInfo).port);
        });
    });
}

/** The text parsed as JSON, or the text itself when it is not JSON; undefined for no text */
export function parseJsonOrText(text: string): unknown {
    if (!text) {
        return undefined;
    }
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

export interface JsonResponse {
    status: number;
    headers: Headers;
    body: unknown;
}

/** An HTTP request with a JSON body, answered with the body parsed as JSON (or as text) */
export async function jsonRequest(baseUrl: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<JsonResponse> {
    const init: RequestInit = { method, headers: { ...headers } };
    if (body !== undefined) {
        init.headers = { ...headers, 'Content-Type': 'application/json' };
        init.body = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${path}`, init);
    return { status: res.status, headers: res.headers, body: parseJsonOrText(await res.text()) };
}
