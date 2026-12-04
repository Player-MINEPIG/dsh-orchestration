#!/usr/bin/env node
import http from 'node:http';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const landing = Buffer.from(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>继续打开 DSH</title><style>body{font:18px/1.6 system-ui,sans-serif;background:#f6f7fa;color:#172031;max-width:32rem;margin:15vh auto;padding:24px}main{background:white;padding:32px;border-radius:16px;box-shadow:0 8px 32px #1720310a}h1{font-size:1.5rem;margin-top:0}a{display:inline-block;background:#214bc5;color:white;padding:12px 22px;border-radius:9px;text-decoration:none}a:focus-visible{outline:3px solid #6993ff;outline-offset:4px}</style><main><h1>继续打开 DSH</h1><p>入口验证已完成。点击继续，打开 DSH。</p><a href="/">继续打开 DSH</a></main></html>`);

export function validateConfiguration(config) {
  if (!config || typeof config !== 'object') throw new Error('A configuration object is required');
  const publicHost = config.publicHost;
  if (typeof publicHost !== 'string' || !/^[a-z0-9.-]+(?::[1-9][0-9]{0,4})?$/i.test(publicHost)) throw new Error('publicHost must be one bare authority');
  const authority = new URL(`https://${publicHost}`);
  if (authority.host !== publicHost.toLowerCase() || authority.pathname !== '/') throw new Error('publicHost must be canonical');
  const upstream = new URL(config.upstream);
  const localAddresses = new Set(Object.values(networkInterfaces()).flat().filter(Boolean).map(x => x.address));
  if (upstream.protocol !== 'http:' || !isIP(upstream.hostname) || !localAddresses.has(upstream.hostname) || upstream.username || upstream.password || upstream.pathname !== '/' || upstream.search || upstream.hash) throw new Error('upstream must be one HTTP origin bound to this machine');
  const port = config.port ?? 3082;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port must be an integer between 1 and 65535');
  return { publicHost: publicHost.toLowerCase(), upstream, port };
}

function cleanHeaders(input, upgrade = false) {
  const output = { ...input };
  for (const name of [...hopHeaders, ...String(input.connection ?? '').split(',').map(x => x.trim().toLowerCase())]) delete output[name];
  if (upgrade) { output.connection = 'Upgrade'; output.upgrade = 'websocket'; }
  return output;
}

export function needsLanding(req) {
  return req.method === 'GET' && req.url === '/' && req.headers.origin === undefined &&
    req.headers['sec-fetch-site'] === 'cross-site' && req.headers['sec-fetch-mode'] === 'navigate' &&
    req.headers['sec-fetch-dest'] === 'document' && req.headers['transfer-encoding'] === undefined &&
    (req.headers['content-length'] === undefined || req.headers['content-length'] === '0');
}

export function createWebOrigin(configuration) {
  const config = validateConfiguration(configuration);
  const target = { hostname: config.upstream.hostname, port: config.upstream.port || 80 };
  const allowed = req => req.socket.remoteAddress === '127.0.0.1' && req.headers.host === config.publicHost;
  const server = http.createServer({ requestTimeout: 0 }, (req, res) => {
    if (!allowed(req)) { res.writeHead(403, { 'Cache-Control': 'no-store' }); res.end('forbidden'); return; }
    if (needsLanding(req)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Content-Length': landing.length,
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      });
      res.end(landing); return;
    }
    const out = http.request({ ...target, path: req.url, method: req.method, headers: cleanHeaders(req.headers) }, response => {
      res.writeHead(response.statusCode, { ...cleanHeaders(response.headers), 'cache-control': 'no-store' });
      response.on('error', () => res.destroy());
      response.pipe(res);
    });
    out.on('error', () => {
      if (!res.headersSent) { res.writeHead(502, { 'Cache-Control': 'no-store' }); res.end('upstream unavailable'); }
      else res.destroy();
    });
    req.on('error', () => out.destroy());
    req.on('aborted', () => out.destroy());
    res.on('close', () => out.destroy());
    req.pipe(out);
  });
  server.on('upgrade', (req, socket, head) => {
    if (!allowed(req) || req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket') { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
    const out = http.request({ ...target, path: req.url, method: 'GET', headers: cleanHeaders(req.headers, true) });
    out.on('upgrade', (response, remote, remoteHead) => {
      const headers = { ...cleanHeaders(response.headers, true), 'cache-control': 'no-store' };
      socket.write('HTTP/1.1 101 Switching Protocols\r\n' + Object.entries(headers).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map(x => `${k}: ${x}\r\n`)).join('') + '\r\n');
      if (remoteHead.length) socket.write(remoteHead);
      if (head.length) remote.write(head);
      remote.pipe(socket); socket.pipe(remote);
      remote.on('error', () => socket.destroy()); socket.on('error', () => remote.destroy());
      remote.on('close', () => socket.destroy()); socket.on('close', () => remote.destroy());
    });
    out.on('response', response => {
      const headers = { ...cleanHeaders(response.headers), connection: 'close', 'cache-control': 'no-store' };
      socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n` + Object.entries(headers).flatMap(([k, v]) => (Array.isArray(v) ? v : [v]).map(x => `${k}: ${x}\r\n`)).join('') + '\r\n');
      response.pipe(socket);
    });
    out.on('error', () => socket.destroy());
    socket.on('error', () => out.destroy());
    socket.on('close', () => out.destroy());
    out.end();
  });
  return { server, port: config.port };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
    const { server, port } = createWebOrigin(config);
    server.on('error', () => process.exit(1));
    server.listen(port, '127.0.0.1');
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(() => process.exit(0)); server.closeIdleConnections(); });
  } catch { process.exit(1); }
}
