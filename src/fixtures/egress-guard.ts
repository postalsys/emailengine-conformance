// The no-egress guard of a hermetic run, for outbound HTTP. The build is given this proxy
// (EENGINE_HTTP_PROXY_ENABLED and EENGINE_HTTP_PROXY_URL; EmailEngine sends every HTTP request
// through its proxy setting), and the proxy forwards to loopback addresses only. Anything else is
// refused with 403 and recorded, and a scenario fails if the list is not empty at its end, so a
// build that calls a web service during a hermetic run is caught rather than passing by luck.
// IMAP, SMTP and DNS do not pass through it: the fixtures for those are local by construction.

import { createServer, request as httpRequest, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';

import { listenLoopback } from '../runner/net.ts';

export interface EgressGuard {
    readonly url: string;
    /** Destinations the build tried to reach that are not loopback, as host:port */
    readonly refused: string[];
    close(): Promise<void>;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Whether a host is a loopback name or address */
export function isLoopback(host: string): boolean {
    return LOOPBACK.has(host.toLowerCase()) || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** Splits "host:port", IPv6 literals in brackets included */
export function splitHostPort(target: string, defaultPort: number): { host: string; port: number } {
    const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(target);
    if (!match) {
        return { host: target, port: defaultPort };
    }
    return { host: match[1] as string, port: match[2] ? Number(match[2]) : defaultPort };
}

export async function startEgressGuard(): Promise<EgressGuard> {
    const refused: string[] = [];
    const sockets = new Set<Socket>();

    const server: Server = createServer((req, res) => {
        // a plain proxied request: the request line carries the absolute URL
        let target: URL;
        try {
            target = new URL(req.url || '');
        } catch {
            res.writeHead(400).end();
            return;
        }
        if (!isLoopback(target.hostname)) {
            refused.push(`${target.hostname}:${target.port || (target.protocol === 'https:' ? 443 : 80)}`);
            res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Refused by the conformance suite: no egress during a hermetic run');
            return;
        }
        const upstream = httpRequest(target, { method: req.method, headers: req.headers }, answer => {
            res.writeHead(answer.statusCode || 502, answer.headers);
            answer.pipe(res);
        });
        upstream.on('error', () => res.writeHead(502).end());
        req.pipe(upstream);
    });

    // CONNECT, for https and anything else tunnelled
    server.on('connect', (req, client: Socket, head: Buffer) => {
        // the HTTP server lets go of the socket on CONNECT, so a reset would otherwise be unhandled
        client.on('error', () => client.destroy());
        const { host, port } = splitHostPort(req.url || '', 443);
        const bare = host.replace(/^\[|\]$/g, '');
        if (!isLoopback(bare)) {
            refused.push(`${host}:${port}`);
            client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
            return;
        }
        const upstream = connect(port, bare, () => {
            client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            upstream.write(head);
            upstream.pipe(client);
            client.pipe(upstream);
        });
        upstream.on('error', () => client.destroy());
        client.on('close', () => upstream.destroy());
    });

    server.on('connection', socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });

    const port = await listenLoopback(server);

    return {
        url: `http://127.0.0.1:${port}`,
        refused,
        close() {
            return new Promise(resolve => {
                for (const socket of sockets) {
                    socket.destroy();
                }
                server.close(() => resolve());
            });
        }
    };
}
