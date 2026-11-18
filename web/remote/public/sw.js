// Harness Team remote: the computer's UI and API are not on this server. Requests for them are handed to the page,
// which sends them to the computer through its encrypted connection and returns the answer.
'use strict';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

function isComputerPage(client) {
  try {
    return new URL(client.url).searchParams.has('c');
  } catch {
    return false;
  }
}

async function pickClient(event) {
  if (event.clientId) {
    const c = await self.clients.get(event.clientId);
    if (c && isComputerPage(c)) return c;
  }
  const all = (await self.clients.matchAll({ type: 'window' })).filter(isComputerPage);
  // Only the page that asked: a request no page can be matched to is not sent to any computer.
  return all.find((c) => c.url === event.request.referrer) ?? null;
}

async function forward(event) {
  const req = event.request;
  const url = new URL(req.url);
  const client = await pickClient(event);
  if (!client) return new Response('', { status: 503 });
  const body = req.method === 'GET' || req.method === 'HEAD' ? null : await req.arrayBuffer();
  const ch = new MessageChannel();
  const reply = new Promise((resolve) => {
    ch.port1.onmessage = (m) => resolve(m.data);
  });
  client.postMessage(
    {
      t: 'ht-req',
      method: req.method,
      path: url.pathname + url.search,
      ct: req.headers.get('content-type'),
      fname: req.headers.get('x-filename'),
      body,
    },
    body ? [ch.port2, body] : [ch.port2],
  );
  const r = await reply;
  const headers = new Headers();
  if (r.ct) headers.set('content-type', r.ct);
  if (r.cd) headers.set('content-disposition', r.cd);
  headers.set('cache-control', 'no-store');
  headers.set('x-content-type-options', 'nosniff');
  // A page or drawing from the computer's files opened on its own runs no script on this origin.
  if (url.pathname.startsWith('/api/') && /html|svg|xml/i.test(r.ct ?? '')) headers.set('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; sandbox");
  const status = r.status >= 200 && r.status <= 599 ? r.status : 502;
  const empty = status === 204 || status === 205 || status === 304 || req.method === 'HEAD';
  return new Response(empty ? null : r.body, { status, headers });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/assets/')) return;
  event.respondWith(forward(event));
});
