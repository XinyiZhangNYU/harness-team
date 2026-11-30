'use strict';

const http = require('node:http');
const net = require('node:net');
const { lookup } = require('node:dns');
const { blockedAddress, localHostname } = require('../../shared/network-address.ts');

const hostOf = (url) => url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
const restrictedAddress = (address) => blockedAddress(address) || /^198\.(18|19)\./.test(address);
const privateLiteral = (url) => {
  const host = hostOf(url);
  return localHostname(host) || (net.isIP(host) > 0 && restrictedAddress(host));
};

/** Node uses only the resolved addresses checked here for the actual connection. */
function publicLookup(host, options, done) {
  lookup(host, { all: true, family: options.family || 0 }, (error, addresses) => {
    if (error) return done(error);
    if (!addresses.length || addresses.some((entry) => restrictedAddress(entry.address))) {
      return done(Object.assign(new Error('Local and private destinations are blocked'), { code: 'EBLOCKED' }));
    }
    if (options.all) done(null, addresses);
    else done(null, addresses[0].address, addresses[0].family);
  });
}

function headersFor(headers) {
  const out = { ...headers };
  for (const key of ['connection', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade',
    ...String(headers.connection ?? '').toLowerCase().split(',').map((key) => key.trim())]) delete out[key];
  return out;
}

/** A loopback-only egress proxy for the embedded Chromium partitions while private-address blocking is enabled. */
function startBrowserNetworkProxy() {
  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url); } catch { res.writeHead(400).end(); return; }
    if (url.protocol !== 'http:' || url.username || url.password || privateLiteral(url)) { res.writeHead(403).end(); return; }
    const headers = headersFor(req.headers);
    headers.host = url.host;
    const outgoing = http.request({ hostname: hostOf(url), port: url.port || 80, path: url.pathname + url.search,
      method: req.method, headers, lookup: publicLookup, agent: false, timeout: 30_000 }, (response) => {
      res.writeHead(response.statusCode ?? 502, headersFor(response.headers));
      response.pipe(res);
      response.on('error', () => res.destroy());
    });
    outgoing.once('timeout', () => outgoing.destroy());
    outgoing.once('error', (error) => {
      if (res.headersSent) res.destroy();
      else res.writeHead(error.code === 'EBLOCKED' ? 403 : 502).end();
    });
    res.once('close', () => outgoing.destroy());
    req.pipe(outgoing);
  });
  server.on('connect', (req, client, head) => {
    let url;
    try { url = new URL(`https://${req.url}`); } catch { client.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
    if (url.pathname !== '/' || url.hash || url.search || url.username || url.password || privateLiteral(url)) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = net.connect({ host: hostOf(url), port: Number(url.port) || 443, lookup: publicLookup });
    const timeout = setTimeout(() => upstream.destroy(new Error('Connection timed out')), 15_000);
    let connected = false;
    client.once('close', () => upstream.destroy());
    client.on('error', () => upstream.destroy());
    upstream.once('close', () => { clearTimeout(timeout); if (connected) client.destroy(); });
    upstream.once('error', (error) => {
      if (connected) client.destroy();
      else client.end(error.code === 'EBLOCKED' ? 'HTTP/1.1 403 Forbidden\r\n\r\n' : 'HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    upstream.once('connect', () => {
      clearTimeout(timeout);
      if (client.destroyed) { upstream.destroy(); return; }
      connected = true;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.unref();
      resolve({ port: server.address().port, close: () => { server.closeAllConnections(); server.close(); } });
    });
  });
}

module.exports = { privateLiteral, startBrowserNetworkProxy };
