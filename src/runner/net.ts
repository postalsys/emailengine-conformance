// Small helpers the runner and the fixtures share.

import type { AddressInfo } from 'node:net';

interface Listenable {
    listen(port: number, host: string, callback: () => void): unknown;
    address(): AddressInfo | string | null;
    once(event: 'error', listener: (err: Error) => void): unknown;
    off(event: 'error', listener: (err: Error) => void): unknown;
}

/** Listens on a free port of the loopback interface and resolves with the port */
export function listenLoopback(server: Listenable): Promise<number> {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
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
