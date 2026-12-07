// A minimal line-based protocol client for talking to the build's SMTP server and IMAP proxy the way a mail client
// would, without a client library whose own behaviour would be part of what is tested.

import { connect, type Socket } from 'node:net';

export interface LineClient {
    /** everything received so far */
    readonly transcript: string;
    /** sends one line (CRLF is added) */
    send(line: string): void;
    /** waits until the text received since the last wait matches, and returns that text */
    until(pattern: RegExp, timeoutMs?: number): Promise<string>;
    close(): void;
}

export function openLineClient(port: number, host = '127.0.0.1'): Promise<LineClient> {
    return new Promise((resolve, reject) => {
        const socket: Socket = connect(port, host);
        let transcript = '';
        let unread = '';
        let waiter: { pattern: RegExp; resolve: (text: string) => void } | null = null;

        const check = () => {
            if (waiter && waiter.pattern.test(unread)) {
                const text = unread;
                unread = '';
                const { resolve: done } = waiter;
                waiter = null;
                done(text);
            }
        };

        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
            transcript += chunk;
            unread += chunk;
            check();
        });
        socket.once('error', reject);
        socket.once('connect', () =>
            resolve({
                get transcript() {
                    return transcript;
                },
                send(line) {
                    socket.write(line + '\r\n');
                },
                until(pattern, timeoutMs = 15000) {
                    return new Promise((done, fail) => {
                        const timer = setTimeout(() => {
                            waiter = null;
                            fail(new Error(`No ${pattern} within ${timeoutMs} ms. Received:\n${unread}`));
                        }, timeoutMs);
                        waiter = {
                            pattern,
                            resolve: text => {
                                clearTimeout(timer);
                                done(text);
                            }
                        };
                        check();
                    });
                },
                close() {
                    socket.destroy();
                }
            })
        );
    });
}
