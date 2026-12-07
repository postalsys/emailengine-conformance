import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, request } from 'node:http';
import { connect, createServer, type Socket } from 'node:net';

import { encodeCommand, flushDatabase } from '../src/runner/redis.ts';
import { listenLoopback } from '../src/runner/net.ts';
import { quoteArg, waitForReady } from '../src/runner/process.ts';
import { isLoopback, splitHostPort, startEgressGuard } from '../src/fixtures/egress-guard.ts';
import { startRecordingServer } from '../src/fixtures/recording-server.ts';

const listen = listenLoopback;

test('redis: commands are encoded in the Redis protocol', () => {
    assert.equal(encodeCommand(['SELECT', '14']), '*2\r\n$6\r\nSELECT\r\n$2\r\n14\r\n');
    assert.equal(encodeCommand(['AUTH', 'pä']), '*2\r\n$4\r\nAUTH\r\n$3\r\npä\r\n');
});

/** A Redis stand-in that answers CLIENT ID and CLIENT LIST, and OK to everything else */
async function fakeRedis(clientList: string): Promise<{ port: number; received: string[]; close(): void }> {
    const received: string[] = [];
    const server = createServer((socket: Socket) => {
        socket.on('data', chunk => {
            received.push(chunk.toString());
            const replies = chunk
                .toString()
                .split('*')
                .filter(Boolean)
                .map(command => {
                    if (command.includes('\r\nCLIENT\r\n$2\r\nID\r\n')) {
                        return ':7\r\n';
                    }
                    if (command.includes('\r\nCLIENT\r\n$4\r\nLIST\r\n')) {
                        return `$${Buffer.byteLength(clientList)}\r\n${clientList}\r\n`;
                    }
                    return '+OK\r\n';
                });
            socket.write(replies.join(''));
        });
    });
    const port = await listen(server);
    return { port, received, close: () => server.close() };
}

const OWN_CLIENT = 'id=7 addr=127.0.0.1:50001 name= age=0 db=14 cmd=client|list\n';

test('redis: a flush authenticates, selects the database of the URL, checks it is unused and flushes it', async t => {
    const redis = await fakeRedis(OWN_CLIENT);
    t.after(() => redis.close());

    await flushDatabase(`redis://user:p%40ss@127.0.0.1:${redis.port}/14`);
    assert.equal(
        redis.received.join(''),
        encodeCommand(['AUTH', 'user', 'p@ss']) +
            encodeCommand(['SELECT', '14']) +
            encodeCommand(['CLIENT', 'ID']) +
            encodeCommand(['CLIENT', 'LIST']) +
            encodeCommand(['FLUSHDB'])
    );
});

test('redis: a database another client is still using is not flushed', { timeout: 30000 }, async t => {
    const redis = await fakeRedis(OWN_CLIENT + 'id=9 addr=127.0.0.1:50002 name=ee age=300 db=14 cmd=brpoplpush\n');
    t.after(() => redis.close());

    await assert.rejects(flushDatabase(`redis://127.0.0.1:${redis.port}/14`), /Another client is using Redis database 14.*127\.0\.0\.1:50002/);
    assert.ok(!redis.received.join('').includes('FLUSHDB'), 'nothing was flushed');
});

test('redis: a refusal is an error', async t => {
    const server = createServer((socket: Socket) => socket.on('data', () => socket.write('+OK\r\n-ERR DB index is out of range\r\n')));
    const port = await listen(server);
    t.after(() => server.close());
    await assert.rejects(flushDatabase(`redis://127.0.0.1:${port}/99`), /Redis refused: ERR DB index is out of range/);
});

test('egress guard: loopback names and addresses', () => {
    for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', 'LOCALHOST', '::1']) {
        assert.equal(isLoopback(host), true, host);
    }
    for (const host of ['10.0.0.1', 'postalsys.com', '128.0.0.1', '::2']) {
        assert.equal(isLoopback(host), false, host);
    }
    assert.deepEqual(splitHostPort('[::1]:8443', 443), { host: '[::1]', port: 8443 });
    assert.deepEqual(splitHostPort('example.com', 443), { host: 'example.com', port: 443 });
});

test('egress guard: forwards to loopback, refuses and records anything else', async t => {
    const target = createHttpServer((req, res) => res.end(`hello ${req.url}`));
    const targetPort = await listen(target);
    const guard = await startEgressGuard();
    t.after(async () => {
        target.close();
        await guard.close();
    });
    const proxy = new URL(guard.url);

    const viaProxy = (absoluteUrl: string) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
            const req = request({ host: proxy.hostname, port: proxy.port, path: absoluteUrl, method: 'GET' }, res => {
                let body = '';
                res.on('data', chunk => (body += chunk));
                res.on('end', () => resolve({ status: res.statusCode || 0, body }));
            });
            req.on('error', reject);
            req.end();
        });

    assert.deepEqual(await viaProxy(`http://127.0.0.1:${targetPort}/ok`), { status: 200, body: 'hello /ok' });
    assert.equal((await viaProxy('http://example.com/leak')).status, 403);

    const tunnel = (target: string) =>
        new Promise<string>((resolve, reject) => {
            const socket = connect(Number(proxy.port), proxy.hostname, () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
            socket.once('data', chunk => {
                resolve(chunk.toString().split('\r\n')[0] as string);
                socket.destroy();
            });
            socket.on('error', reject);
        });
    assert.equal(await tunnel(`127.0.0.1:${targetPort}`), 'HTTP/1.1 200 Connection Established');
    assert.equal(await tunnel('api.openai.com:443'), 'HTTP/1.1 403 Forbidden');

    assert.deepEqual(guard.refused, ['example.com:80', 'api.openai.com:443']);
});

test('recording server: answers from its table, records, and lets a test wait for a request', async t => {
    const server = await startRecordingServer({ 'POST /hook': request => ({ status: 202, body: { got: request.json } }) });
    t.after(() => server.close());

    const waiting = server.waitFor(request => request.path === '/hook', 5000);
    const res = await fetch(`${server.url}/hook?x=1`, { method: 'POST', body: JSON.stringify({ event: 'messageNew' }) });
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { got: { event: 'messageNew' } });
    const recorded = await waiting;
    assert.equal(recorded.method, 'POST');
    assert.deepEqual(recorded.json, { event: 'messageNew' });

    assert.equal((await fetch(`${server.url}/other`)).status, 404);
    await assert.rejects(
        server.waitFor(request => request.path === '/never', 50),
        /No matching request within 50 ms; got POST \/hook, GET \/other/
    );
});

test('process: arguments are quoted for the shell unless they are plain', () => {
    assert.equal(quoteArg('--scope'), '--scope');
    if (process.platform === 'win32') {
        assert.equal(quoteArg('a b'), '"a b"');
    } else {
        assert.equal(quoteArg('*'), `'*'`);
        assert.equal(quoteArg(`it's`), `'it'\\''s'`);
    }
});

test('process: readiness waits for a 200 and gives up with the last answer', async t => {
    let ready = false;
    const server = createHttpServer((req, res) => {
        res.writeHead(ready ? 200 : 503).end(ready ? 'ok' : 'not yet');
    });
    const port = await listen(server);
    t.after(() => server.close());

    setTimeout(() => (ready = true), 300);
    await waitForReady(`http://127.0.0.1:${port}/`, 5000);

    ready = false;
    await assert.rejects(waitForReady(`http://127.0.0.1:${port}/`, 400), /did not answer 200 within 400 ms \(last: 503 not yet\)/);
    await assert.rejects(
        waitForReady(`http://127.0.0.1:${port}/`, 5000, () => false),
        /exited before/
    );
});
