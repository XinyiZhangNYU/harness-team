/**
 * The device side of remote access (phone page; tests in Node). Uses the platform WebSocket.
 */
import {
  b64u,
  Channel,
  codeLookup,
  codePassword,
  CPace,
  cpaceConfirm,
  desktopIdOf,
  edVerify,
  equalBytes,
  fingerprint,
  FRAME_PLAIN,
  fromB64u,
  fromBase64,
  kkInitiate,
  pairingChannelId,
  pairingKeys,
  plainFrame,
  priorPairingProof,
  readPlain,
  toBase64,
  Tunnel,
  welcomeMessage,
  xKeyPair,
  xPublic,
  xShared,
} from './remote-crypto.ts';

/** A computer this device is paired with (kept on the device). */
export interface PairedComputer {
  desktopId: string;
  desktopName: string;
  /** Computer's x25519 static key (base64url). */
  desktopPub: string;
  deviceId: string;
  /** This device's x25519 secret for that computer (base64url). */
  deviceSecret: string;
  relayUrl: string;
  addedAt: string;
}

/** Same-name computers keep their original names, with a public ID suffix where a list needs to tell them apart. */
export function computerDisplayNames(computers: readonly { desktopId: string; name: string }[]): Map<string, string> {
  const counts = new Map<string, number>();
  const nameKey = (name: string) => name.trim().toLowerCase();
  for (const { name } of computers) {
    const key = nameKey(name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Map(computers.map(({ desktopId, name }) => [
    desktopId, (counts.get(nameKey(name)) ?? 0) > 1 ? `${name} · ${desktopId.slice(0, 6)}` : name,
  ]));
}

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
/** A computer's DNS label: its id (case-sensitive base64url) as lowercase base32, 36 characters. */
export function computerLabel(desktopId: string): string {
  let out = '';
  let value = 0;
  let bits = 0;
  for (const byte of new TextEncoder().encode(desktopId)) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += B32[(value >>> bits) & 31];
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

const IP_HOST = /^(\d{1,3}\.){3}\d{1,3}$|^\[/;

/**
 * Where a computer's UI runs: a subdomain of the remote site of its own, so the scripts that computer sends never share
 * an origin (or the keys kept there) with the site or another computer. A site on an IP address has no subdomains and
 * uses its own origin (development only).
 */
export function computerOrigin(siteUrl: string, desktopId: string): string {
  const u = new URL(siteUrl);
  return IP_HOST.test(u.hostname) ? u.origin : `${u.protocol}//${computerLabel(desktopId)}.${u.host}`;
}

/** The remote site a computer's page belongs to, or null when `pageOrigin` is not that computer's. */
export function siteOrigin(pageOrigin: string, desktopId: string): string | null {
  const u = new URL(pageOrigin);
  if (IP_HOST.test(u.hostname)) return u.origin;
  const prefix = `${computerLabel(desktopId)}.`;
  return u.host.startsWith(prefix) ? `${u.protocol}//${u.host.slice(prefix.length)}` : null;
}

export type PairTarget =
  | { via: 'qr'; relayUrl: string; desktopId: string; secret: string; fingerprint: string }
  | { via: 'code'; relayUrl: string; code: string };

export class PairError extends Error {
  readonly reason: 'denied' | 'wrong-code' | 'unreachable' | 'failed' | 'cancelled';
  constructor(reason: PairError['reason']) {
    super(reason);
    this.reason = reason;
  }
}

/** A relay address: `ws(s)://host[:port]`, nothing after it (no path, query or user part that could change the route). */
export function isRelayUrl(v: unknown): v is string {
  return typeof v === 'string' && /^wss?:\/\/[^/?#@\\\s]+$/.test(v);
}

/** The relay's `route`, with the query set here: what a link or a stored record holds cannot change where it goes. */
export function relayEndpoint(relayUrl: string, route: string, query: Record<string, string>): string {
  const u = new URL(relayUrl);
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') throw new Error('not a relay address');
  const out = new URL(route, `${u.protocol}//${u.host}`);
  for (const [k, v] of Object.entries(query)) out.searchParams.set(k, v);
  return out.href;
}

/** Parses the fragment of the QR link: `#pair=<desktopId>.<secret>.<fingerprint>&r=<relay>`. */
export function parsePairLink(hash: string): Extract<PairTarget, { via: 'qr' }> | null {
  const q = new URLSearchParams(hash.replace(/^#/, ''));
  const pair = q.get('pair');
  const relayUrl = q.get('r');
  const relay = relayUrl?.replace(/\/+$/, '');
  if (!pair || !isRelayUrl(relay)) return null;
  const [desktopId, secret, fp] = pair.split('.');
  if (!desktopId || !secret || !fp || !/^[A-Za-z0-9_-]{22}$/.test(desktopId)) return null;
  return { via: 'qr', relayUrl: relay, desktopId, secret, fingerprint: fp };
}

/**
 * Proofs of the earlier pairings (with the QR code's computer only, when known). Only the proofs go: they are bound to
 * this pairing and mean nothing to another computer, which learns no device id from them.
 */
function priorProofs(isk: Uint8Array, target: PairTarget, prior: PairedComputer[]): string[] {
  const out: string[] = [];
  for (const c of [...prior].reverse()) {
    if (out.length >= MAX_PRIOR) break;
    if (target.via === 'qr' && c.desktopId !== target.desktopId) continue;
    try {
      const ss = xShared(fromB64u(c.deviceSecret), fromB64u(c.desktopPub));
      out.push(b64u(priorPairingProof(isk, ss, c.desktopId, c.deviceId)));
    } catch {
      // a damaged entry: that pairing just stays on the computer
    }
  }
  return out;
}

/** The DOM typing wants frames backed by a plain ArrayBuffer (they are). */
function wire(f: Uint8Array): Uint8Array<ArrayBuffer> {
  return f as Uint8Array<ArrayBuffer>;
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/** Whether the relay behind a `ws(s)://` address answers plain HTTP at all (any status), within 5 s. */
async function relayAnswers(wsUrl: string): Promise<boolean> {
  const u = new URL(wsUrl);
  const http = `${u.protocol === 'ws:' ? 'http:' : 'https:'}//${u.host}/`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 5_000);
  try {
    // A page may not read another site's answer; that it came is enough.
    await fetch(http, { signal: ac.signal, cache: 'no-store', ...(typeof document === 'undefined' ? {} : { mode: 'no-cors' as const }) });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** At most this many earlier pairings are offered for replacement, the latest first (the computer checks each). */
const MAX_PRIOR = 32;

/**
 * Pairs this device with a computer. Resolves once the user allowed it on the computer. `onConfirming` is called when
 * the computer has the request (the user now has to allow it there); `signal` gives up (reason 'cancelled'). `prior`:
 * the computers this device is already paired with; the computer among them replaces that pairing with this one.
 */
export function pairDevice(
  target: PairTarget,
  device: { name: string; platform: string },
  onConfirming?: () => void,
  signal?: AbortSignal,
  prior: PairedComputer[] = [],
): Promise<PairedComputer> {
  const url = relayEndpoint(target.relayUrl, '/v1/pair', target.via === 'qr' ? { desktop: target.desktopId } : { code: codeLookup(target.code) });
  const password = target.via === 'qr' ? fromB64u(target.secret) : codePassword(target.code);
  const ci = target.via === 'qr' ? pairingChannelId('qr', target.desktopId, '') : pairingChannelId('code', '', target.code);
  const me = xKeyPair();
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    let stage: 'pair0' | 'pair2' | 'tunnel' | 'done' = 'pair0';
    let cpace: CPace | null = null;
    let isk: Uint8Array | null = null;
    let tunnel: Tunnel | null = null;
    let opened = false;
    const fail = (reason: PairError['reason']) => {
      if (stage === 'done') return;
      stage = 'done';
      reject(new PairError(reason));
      try {
        ws.close();
      } catch {
        // already closed
      }
    };
    if (signal?.aborted) return fail('cancelled');
    signal?.addEventListener('abort', () => fail('cancelled'), { once: true });
    // Refused before it opened: the relay also refuses a computer that is not pairing (an expired or mistyped code, or
    // its Remote window closed), so only a relay that does not answer at all is unreachable.
    let refused = false;
    const notOpened = () => {
      if (refused) return;
      refused = true;
      void relayAnswers(url).then((up) => fail(up ? 'wrong-code' : 'unreachable'));
    };
    ws.onopen = () => (opened = true);
    ws.onerror = () => (opened ? fail('failed') : notOpened());
    ws.onclose = () => {
      if (!opened) return notOpened();
      // The answer may still be being decrypted when the computer closes the connection after it.
      const settled = tunnel ? tunnel.settled() : Promise.resolve();
      void settled.then(() => fail(stage === 'pair2' ? 'wrong-code' : 'failed'));
    };
    ws.onmessage = (ev) => {
      const frame = toBytes(ev.data);
      if (!frame) return;
      try {
        if (stage === 'pair0') {
          const m = readPlain(frame) as { t?: string; sid?: string; y?: string };
          if (m.t !== 'pair0' || !m.sid || !m.y) return fail('failed');
          cpace = new CPace(password, fromB64u(m.sid), ci);
          isk = cpace.finish('b', fromB64u(m.y));
          ws.send(wire(plainFrame({ t: 'pair1', y: b64u(cpace.share), mac: b64u(cpaceConfirm(isk, 'b')) })));
          stage = 'pair2';
        } else if (stage === 'pair2') {
          const m = readPlain(frame) as { t?: string; mac?: string };
          if (m.t !== 'pair2' || !m.mac || !isk || !equalBytes(cpaceConfirm(isk, 'a'), fromB64u(m.mac))) return fail('wrong-code');
          const keys = pairingKeys(isk);
          stage = 'tunnel';
          tunnel = new Tunnel(
            new Channel({ send: keys.b2a, receive: keys.a2b }),
            (f) => ws.send(wire(f)),
            (raw) => {
              const r = raw as { t?: string; deviceId?: string; desktopId?: string; desktopName?: string; desktopPub?: string; edPub?: string; sig?: string };
              if (r.t === 'denied') return fail('denied');
              if (r.t !== 'welcome' || !r.deviceId || !r.desktopId || !r.desktopPub || !r.edPub || !r.sig || !isk) return fail('failed');
              if (target.via === 'qr' && (r.desktopId !== target.desktopId || fingerprint(fromB64u(r.desktopPub)) !== target.fingerprint)) return fail('failed');
              // The id is the computer's only if it holds the key the id comes from (the relay lets only it sign in as it).
              const edPub = fromB64u(r.edPub);
              if (desktopIdOf(edPub) !== r.desktopId || !edVerify(edPub, welcomeMessage(isk, r.desktopId, r.deviceId, fromB64u(r.desktopPub)), fromB64u(r.sig))) return fail('failed');
              stage = 'done';
              resolve({
                desktopId: r.desktopId,
                desktopName: r.desktopName || 'Computer',
                desktopPub: r.desktopPub,
                deviceId: r.deviceId,
                deviceSecret: b64u(me.secret),
                relayUrl: target.relayUrl,
                addedAt: new Date().toISOString(),
              });
              ws.close();
            },
            () => fail('failed'),
          );
          void tunnel.send({ t: 'device', name: device.name, platform: device.platform, pub: b64u(me.pub), prior: priorProofs(isk, target, prior) });
          onConfirming?.();
        } else if (stage === 'tunnel') {
          tunnel?.receive(frame);
        }
      } catch {
        fail(stage === 'pair0' ? 'wrong-code' : 'failed');
      }
    };
  });
}

export type SessionState = 'connecting' | 'offline' | 'online' | 'removed';

export interface RemoteResponse {
  status: number;
  ct: string | null;
  cd: string | null;
  body: Uint8Array;
}

/**
 * A connection to a paired computer: encrypted requests to its local server and its event stream. Reconnects by itself
 * until closed or the computer removed this device.
 */
export class RemoteSession {
  state: SessionState = 'connecting';
  /**
   * 'removed' said inside the encrypted session (the computer itself). A refusal before it (the computer no longer
   * knows this device) is not authenticated, so it does not count as proof: keys are dropped only when this is true.
   */
  removedVerified = false;
  info: { desktopName: string; version: string } | null = null;
  private ws: WebSocket | null = null;
  private tunnel: Tunnel | null = null;
  private stopped = false;
  private subscribed = false;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (r: RemoteResponse) => void; reject: (e: Error) => void }>();
  private retry = 1000;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly stateListeners = new Set<(s: SessionState) => void>();
  private readonly eventListeners = new Set<(e: unknown) => void>();
  readonly computer: PairedComputer;

  constructor(computer: PairedComputer) {
    this.computer = computer;
  }

  onState(fn: (s: SessionState) => void): () => void {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  /** Server events of the computer (a 'hello' first, as on its own WebSocket). */
  onEvent(fn: (e: unknown) => void): () => void {
    this.eventListeners.add(fn);
    if (!this.subscribed) {
      this.subscribed = true;
      if (this.tunnel) void this.tunnel.send({ t: 'sub' });
    }
    return () => this.eventListeners.delete(fn);
  }

  private setState(s: SessionState) {
    if (this.state === s) return;
    this.state = s;
    for (const l of this.stateListeners) l(s);
    if (s !== 'online') this.failPending();
  }

  private failPending() {
    for (const p of this.pending.values()) p.reject(new Error('disconnected'));
    this.pending.clear();
  }

  connect(): void {
    if (this.stopped || this.ws) return;
    const ws = new WebSocket(relayEndpoint(this.computer.relayUrl, '/v1/device', { desktop: this.computer.desktopId }));
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    const secret = fromB64u(this.computer.deviceSecret);
    const ctx = { desktopId: this.computer.desktopId, deviceId: this.computer.deviceId, desktopPub: fromB64u(this.computer.desktopPub), devicePub: xPublic(secret) };
    let hs: ReturnType<typeof kkInitiate> | null = null;
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      if (typeof ev.data === 'string') {
        let m: { t?: string; online?: boolean };
        try {
          m = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (m.t !== 'presence') return;
        this.tunnel = null;
        if (m.online) {
          this.retry = 1000;
          hs = kkInitiate(ctx, secret);
          ws.send(wire(plainFrame({ t: 'kk1', device: this.computer.deviceId, ...hs.msg })));
          this.setState('connecting');
        } else {
          hs = null;
          this.setState('offline');
        }
        return;
      }
      const frame = toBytes(ev.data);
      if (!frame) return;
      if (frame[0] === FRAME_PLAIN) {
        let m: { t?: string; e?: string; tag?: string };
        try {
          m = readPlain(frame) as typeof m;
        } catch {
          return;
        }
        if (m.t === 'removed') {
          this.stopped = true;
          this.setState('removed');
          ws.close();
          return;
        }
        if (m.t === 'kk2' && hs && m.e && m.tag) {
          let keys: { send: Uint8Array; receive: Uint8Array };
          try {
            keys = hs.finish({ e: m.e, tag: m.tag });
          } catch {
            ws.close();
            return;
          }
          hs = null;
          const tunnel = new Tunnel(
            new Channel(keys),
            (f) => ws.readyState === WebSocket.OPEN && ws.send(wire(f)),
            // A message of a session that has since ended (decrypted late) is not this session's.
            (msg) => this.tunnel === tunnel && this.onMessage(msg),
            () => ws.close(),
          );
          this.tunnel = tunnel;
          // Online once the computer answers this under the session keys: until then the relay holds this connection
          // to a small budget, and a request (a file) sent now could end it.
          void tunnel.send({ t: 'hi' });
          if (this.subscribed) void tunnel.send({ t: 'sub' });
        }
        return;
      }
      this.tunnel?.receive(frame);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.tunnel = null;
      if (this.stopped) return;
      this.setState('connecting');
      this.timer = setTimeout(() => {
        this.timer = null;
        this.connect();
      }, this.retry);
      this.retry = Math.min(this.retry * 2, 30_000);
    };
    ws.onerror = () => {};
  }

  /** Connects again at once (the page came back to the foreground, the network changed). */
  reconnectNow(): void {
    if (this.stopped) return;
    this.retry = 1000;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.ws) this.connect();
  }

  close(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const ws = this.ws;
    this.ws = null;
    this.tunnel = null;
    ws?.close();
    this.failPending();
  }

  private onMessage(raw: unknown) {
    const m = raw as { t?: string; id?: number; status?: number; ct?: string | null; cd?: string | null; body?: string; e?: unknown; desktopName?: string; version?: string };
    if (m.t === 'res' && typeof m.id === 'number') {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      p.resolve({ status: m.status ?? 502, ct: m.ct ?? null, cd: m.cd ?? null, body: fromBase64(m.body ?? '') });
    } else if (m.t === 'ev') {
      for (const l of this.eventListeners) l(m.e);
    } else if (m.t === 'removed') {
      this.stopped = true;
      this.removedVerified = true;
      this.setState('removed');
      this.ws?.close();
    } else if (m.t === 'info') {
      this.info = { desktopName: m.desktopName ?? '', version: m.version ?? '' };
      if (this.state === 'online') for (const l of this.stateListeners) l(this.state);
      else this.setState('online');
    }
  }

  /** Waits (up to `waitMs`) for the connection when it is not up yet. */
  async request(method: string, path: string, init: { ct?: string | null; fname?: string | null; body?: Uint8Array | null } = {}, waitMs = 20_000): Promise<RemoteResponse> {
    if (this.state !== 'online' || !this.tunnel) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => {
          off();
          reject(new Error('offline'));
        }, waitMs);
        const off = this.onState((s) => {
          if (s === 'online') {
            clearTimeout(t);
            off();
            resolve();
          } else if (s === 'removed') {
            clearTimeout(t);
            off();
            reject(new Error('removed'));
          }
        });
      });
    }
    const id = this.nextId++;
    const tunnel = this.tunnel!;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      tunnel
        .send({ t: 'req', id, method, path, ct: init.ct ?? null, fname: init.fname ?? null, body: init.body ? toBase64(init.body) : null })
        .catch((e: Error) => {
          this.pending.delete(id);
          reject(e);
        });
    });
  }
}
