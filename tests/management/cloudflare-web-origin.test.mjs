import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createWebOrigin, validateConfiguration } from '../../scripts/cloudflare/web-origin.mjs';

const publicHost = 'web.example.test';
const navigation = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
const request = (port, path = '/', headers = {}, method = 'GET', body) => new Promise((resolve, reject) => {
  const out = http.request({ hostname: '127.0.0.1', port, path, method, headers: { host: publicHost, ...headers } }, response => {
    const chunks = []; response.on('data', x => chunks.push(x));
    response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() }));
  });
  out.on('error', reject); out.end(body);
});

test('same-origin entry preserves native admission, HTTP streams, and WebSocket bytes', { timeout: 10000 }, async t => {
  const seen = [];
  let streaming;
  const sockets = new Set();
  const origin = http.createServer((req, res) => {
    seen.push({ path: req.url, method: req.method, headers: req.headers });
    if (req.url === '/events') {
      streaming = res; res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: first\n\n'); return;
    }
    res.writeHead(req.headers['sec-fetch-site'] === 'cross-site' ? 403 : 401, { 'cache-control': 'public, max-age=600' });
    req.pipe(res);
  });
  origin.on('upgrade', (req, socket) => {
    seen.push({ path: req.url, headers: req.headers });
    sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\norigin-head');
    socket.on('data', bytes => socket.write(bytes));
  });
  const upstreamPort = await listen(origin);
  const { server } = createWebOrigin({ publicHost, upstream: `http://127.0.0.1:${upstreamPort}`, port: 3082 });
  const port = await listen(server);
  try {
    await t.test('Access return gets a static non-cacheable click, without reaching DSH', async () => {
      const before = seen.length;
      const result = await request(port, '/', navigation);
      assert.equal(result.status, 200); assert.equal(seen.length, before);
      assert.equal(result.headers['cache-control'], 'no-store');
      assert.match(result.headers['content-security-policy'], /default-src 'none'/);
      assert.match(result.body, /href="\/"/);
      assert.doesNotMatch(result.body, /<script|http-equiv|https?:\/\//i);
      assert.equal(result.headers.location, undefined);
    });
    await t.test('explicit same-origin click reaches native authentication unchanged', async () => {
      const result = await request(port, '/', { ...navigation, 'sec-fetch-site': 'same-origin', origin: 'https://web.example.test', cookie: 'synthetic-test-cookie' });
      assert.equal(result.status, 401); assert.equal(result.headers['cache-control'], 'no-store');
      assert.equal(seen.at(-1).headers.origin, 'https://web.example.test');
      assert.equal(seen.at(-1).headers.cookie, 'synthetic-test-cookie');
      assert.equal(seen.at(-1).headers['sec-fetch-site'], 'same-origin');
    });
    await t.test('all other cross-site requests retain native rejection', async () => {
      for (const [path, headers, method, body] of [
        ['/api', navigation, 'GET'],
        ['/?query=synthetic', navigation, 'GET'],
        ['/', { ...navigation, origin: 'https://untrusted.example' }, 'GET'],
        ['/', navigation, 'POST', 'synthetic-body'],
        ['/', { ...navigation, 'content-length': '1' }, 'GET', 'x'],
        ['/', { ...navigation, 'sec-fetch-dest': 'empty' }, 'GET'],
        ['/', { ...navigation, 'sec-fetch-mode': 'cors' }, 'GET'],
      ]) {
        const result = await request(port, path, headers, method, body);
        assert.equal(result.status, 403);
        assert.equal(seen.at(-1).path, path);
        assert.equal(seen.at(-1).headers['sec-fetch-site'], 'cross-site');
      }
    });
    await t.test('untrusted Host is denied at the local boundary', async () => {
      const before = seen.length;
      assert.equal((await request(port, '/', { ...navigation, host: 'untrusted.example' })).status, 403);
      assert.equal(seen.length, before);
    });
    await t.test('event output reaches the client before the origin completes', async () => {
      const first = await new Promise((resolve, reject) => {
        const out = http.get({ hostname: '127.0.0.1', port, path: '/events', headers: { host: publicHost } }, response => response.once('data', bytes => resolve({ response, bytes })));
        out.on('error', reject);
      });
      assert.match(first.bytes.toString(), /data: first/);
      assert.equal(streaming.writableEnded, false);
      assert.equal(first.response.headers['cache-control'], 'no-store');
      const ended = once(first.response, 'end'); streaming.end('data: last\n\n'); first.response.resume(); await ended;
    });
    await t.test('WebSocket handshake, initial bytes, and subsequent bytes pass through', async () => {
      const upgraded = await new Promise((resolve, reject) => {
        const out = http.request({ hostname: '127.0.0.1', port, path: '/api/stream', headers: { host: publicHost, origin: 'https://web.example.test', connection: 'Upgrade', upgrade: 'websocket' } });
        out.on('upgrade', (response, socket, head) => resolve({ response, socket, head })); out.on('error', reject); out.end();
      });
      try {
        assert.equal(upgraded.response.statusCode, 101);
        assert.equal(upgraded.head.toString(), 'origin-head');
        const echoed = once(upgraded.socket, 'data'); upgraded.socket.write('client-frame');
        assert.equal((await echoed)[0].toString(), 'client-frame');
        assert.equal(seen.at(-1).headers.origin, 'https://web.example.test');
      } finally { upgraded.socket.destroy(); }
    });
  } finally {
    streaming?.destroy(); for (const socket of sockets) socket.destroy();
    server.closeAllConnections(); origin.closeAllConnections();
    await Promise.all([new Promise(r => server.close(r)), new Promise(r => origin.close(r))]);
  }
});

test('configuration rejects remote targets, credentials, wildcard hosts, and invalid ports', () => {
  const valid = { publicHost, upstream: 'http://127.0.0.1:3080', port: 3082 };
  for (const changed of [
    { upstream: 'http://203.0.113.1:3080' }, { upstream: 'http://user:password@127.0.0.1:3080' },
    { upstream: 'http://127.0.0.1:3080/path' }, { upstream: 'http://127.0.0.1:3080/?query=1' },
    { publicHost: '*.example.test' }, { publicHost: 'https://web.example.test' }, { port: 0 },
  ]) assert.throws(() => validateConfiguration({ ...valid, ...changed }));
  assert.equal(validateConfiguration(valid).publicHost, publicHost);
});
