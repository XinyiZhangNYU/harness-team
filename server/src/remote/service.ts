import { request as httpRequest } from 'node:http';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { WebSocket, type RawData } from 'ws';
import type { RemoteDevice, RemotePairing, RemoteState } from '../../../shared/protocol.ts';
import { computerOrigin, pairDevice, PairError, RemoteSession, type PairedComputer } from '../../../shared/remote-client.ts';
import {
  b64u,
  Channel,
  codeLookup,
  codePassword,
  CPace,
  cpaceConfirm,
  type DesktopIdentity,
  desktopIdOf,
  edPublic,
  edSign,
  equalBytes,
  fingerprint,
  FRAME_PLAIN,
  fromB64u,
  kkRespond,
  newDesktopIdentity,
  newPairingCode,
  normalizeCode,
  pairingChannelId,
  pairingKeys,
  plainFrame,
  priorPairingProof,
  randomBytes,
  readPlain,
  relayChallengeMessage,
  splitConn,
  Tunnel,
  welcomeMessage,
  withConn,
  xPublic,
  xShared,
} from '../../../shared/remote-crypto.ts';
import type { EventBus } from '../events.ts';

export interface RemoteOptions {
  dataDir: string;
  /** Relay base, e.g. wss://relay.example.com (null = remote access unavailable in this build). */
  relayUrl: string | null;
  /** Where the phone page lives, e.g. https://app.example.com/remote.html (null = unavailable). */
  appUrl: string | null;
  bus: EventBus;
  /** The local server forwarded requests go to. */
  local: () => { url: string; token: string };
  serverVersion: string;
  desktopName?: string;
  /** Whether members operate this computer now (desktop control), for a page that subscribes meanwhile. */
  desktopBusy?: () => boolean;
  /** Tests: how long a pairing stays open. */
  pairingMs?: number;
}

interface StoredDevice {
  id: string;
  name: string;
  platform: string;
  /** x25519 static public key (base64url). */
  pub: string;
  addedAt: string;
  lastSeenAt: string | null;
}

interface Pairing {
  code: string;
  /** QR password (never leaves this computer except in the QR code). */
  secret: Uint8Array;
  expiresAt: number;
  timer: NodeJS.Timeout;
  failures: number;
  /** Relay accepted the code lookup. */
  registered: boolean;
  waiters: { resolve: () => void; reject: (e: Error) => void }[];
  /** `replaces`: the devices it proved to be (paired before); allowing it replaces them. */
  request: null | { id: string; conn: number; name: string; platform: string; pub: string; replaces: string[] };
  /** The user answered a request: the pairing is ending, and takes no other. */
  answered?: boolean;
}

interface Conn {
  id: number;
  kind: 'pair' | 'session';
  via?: 'qr' | 'code';
  /** `confirm`: KK answered, until the device's first message under its keys shows it holds them (a replayed `kk1` gets no further). */
  stage: 'cpace' | 'device' | 'decision' | 'kk' | 'confirm' | 'open';
  cpace?: CPace;
  /** Pairing: the CPace key, which proofs of earlier pairings are bound to. */
  isk?: Uint8Array;
  tunnel?: Tunnel;
  deviceId?: string;
  unsubscribe?: () => void;
}

export class RemoteError extends Error {
  readonly status: number;
  readonly zh: string;
  constructor(status: number, message: string, zh: string) {
    super(message);
    this.status = status;
    this.zh = zh;
  }
}

const PAIRING_MS = 10 * 60_000;
const MAX_PAIR_FAILURES = 5;
/** A connection that has not proven itself by then (CPace, the device's details, KK) is closed. */
const HANDSHAKE_MS = 15_000;
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const NAME_MAX = 64;
const PLATFORMS = new Set(['ios', 'android', 'windows', 'mac', 'linux', 'other']);
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
/** How long the other computers stay connected after the Remote dialog last asked (it asks again while open). */
const WATCH_MS = 45_000;
const OWN_PLATFORM = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : process.platform === 'linux' ? 'linux' : 'other';

/** Dictation on a device (open, send audio, end, drop): like transcribing, the recording is the device's own. */
function dictationCall(method: string, p: string): boolean {
  if (p === '/api/voice/dictations') return method === 'POST';
  if (/^\/api\/voice\/dictations\/[\w-]+$/.test(p)) return method === 'DELETE';
  return method === 'POST' && /^\/api\/voice\/dictations\/[\w-]+\/(?:audio|end)$/.test(p);
}

/** What a paired device may ask the local server for. */
export function remotePathAllowed(method: string, path: string): boolean {
  if (!METHODS.has(method)) return false;
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return false;
  // No "." or ".." segment (written plainly or escaped) in the path; the query may hold any text (a file named "a..b").
  if (path.split(/[?#]/, 1)[0]!.split('/').some((s) => /^(?:\.|%2e){1,2}$/i.test(s))) return false;
  let p: string;
  try {
    p = new URL(path, 'http://x').pathname;
  } catch {
    return false;
  }
  if ((method === 'GET' || method === 'HEAD') && (p === '/' || p === '/index.html' || p === '/favicon.svg' || /^\/assets\/[\w.-]+$/.test(p))) return true;
  // The server routes on the non-empty segments, so "/api//chat-providers" would reach the same handler as
  // "/api/chat-providers": only a path written the one way is checked below. (It does not decode the segments it
  // routes on, so an escaped name reaches no handler.)
  if (p.includes('//')) return false;
  if (!p.startsWith('/api/')) return false;
  if (p.startsWith('/api/browser-extension')) return false;
  if ((p === '/api/remote' || p.startsWith('/api/remote/')) && method !== 'GET') return false;
  // The open pairing's code and QR secret are for this computer's own screen.
  if (p.startsWith('/api/remote/pairing')) return false;
  if (p.startsWith('/api/chat-providers') && method !== 'GET') return false;
  // Desktop control: whether foreground steps ask and which apps are allowed for good are this computer's.
  if (p.startsWith('/api/desktop-settings') && method !== 'GET') return false;
  // Terminals: a device sees the tabs, types into them, opens and closes them (it can already approve members' commands
  // and change their permissions); the shell setting and the tabs' size are this computer's.
  if (p.startsWith('/api/terminal/') && method !== 'GET') return false;
  if (/^\/api\/rooms\/[^/]+\/terminals\/[^/]+\/resize$/.test(p)) return false;
  // Voice input: a device records and has it transcribed; installing or removing the component is this computer's.
  if ((p === '/api/voice' || p.startsWith('/api/voice/')) && method !== 'GET' && !(method === 'POST' && p === '/api/voice/transcribe') && !dictationCall(method, p)) return false;
  return true;
}

export class RemoteService {
  private readonly dir: string;
  private readonly identity: DesktopIdentity;
  readonly desktopId: string;
  private devices: StoredDevice[];
  private pairing: Pairing | null = null;
  private ws: WebSocket | null = null;
  private relay: RemoteState['relay'] = 'off';
  private readonly conns = new Map<number, Conn>();
  private reconnectTimer: NodeJS.Timeout | null = null;
  private backoff = 1000;
  private closed = false;
  private readonly desktopName: string;
  private readonly opts: RemoteOptions;
  /** Computers this one connects to, and the sessions kept to them while the list is watched. */
  private computers: PairedComputer[];
  private readonly watched = new Map<string, RemoteSession>();
  private watchTimer: NodeJS.Timeout | null = null;
  private joining: RemoteState['joining'] = null;
  private joinError: RemoteState['joinError'] = null;
  private joinAbort: AbortController | null = null;

  constructor(opts: RemoteOptions) {
    this.opts = opts;
    this.dir = join(opts.dataDir, 'remote');
    this.desktopName = (opts.desktopName ?? hostname()).slice(0, NAME_MAX) || 'Computer';
    this.identity = this.loadIdentity();
    this.desktopId = desktopIdOf(edPublic(this.identity.ed));
    this.devices = this.loadDevices();
    this.computers = this.loadComputers();
  }

  get available(): boolean {
    return !!this.opts.relayUrl && !!this.opts.appUrl;
  }

  /** The relay's site for share links (its origin), whether or not remote access is on; null without one. */
  shareSite(): string | null {
    try {
      return this.opts.appUrl ? new URL(this.opts.appUrl).origin : null;
    } catch {
      return null;
    }
  }

  /** Signs a share link request with this computer's own key (shares.ts). */
  signShare(message: Uint8Array): { pub: string; sig: string } {
    return { pub: b64u(edPublic(this.identity.ed)), sig: b64u(edSign(this.identity.ed, message)) };
  }

  start(): void {
    this.sync();
  }

  close(): void {
    this.closed = true;
    if (this.pairing) clearTimeout(this.pairing.timer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.ws?.terminate();
    this.ws = null;
    for (const c of this.conns.values()) c.unsubscribe?.();
    this.conns.clear();
    this.unwatch(false);
    this.joinAbort?.abort();
  }

  // ---- state ----

  private onlineIds(): Set<string> {
    const s = new Set<string>();
    for (const c of this.conns.values()) if (c.kind === 'session' && c.stage === 'open' && c.deviceId) s.add(c.deviceId);
    return s;
  }

  /** Devices with an open connection now (keeps the computer awake when that setting is on). */
  onlineCount(): number {
    return this.onlineIds().size;
  }

  state(): RemoteState {
    const online = this.onlineIds();
    return {
      available: this.available,
      relay: this.relay,
      desktopName: this.desktopName,
      devices: this.devices.map(
        (d): RemoteDevice => ({ id: d.id, name: d.name, platform: d.platform, addedAt: d.addedAt, lastSeenAt: d.lastSeenAt, online: online.has(d.id) }),
      ),
      pairing: this.pairing
        ? { expiresAt: new Date(this.pairing.expiresAt).toISOString(), request: this.pairing.request ? { id: this.pairing.request.id, name: this.pairing.request.name, platform: this.pairing.request.platform } : null }
        : null,
      computers: this.computers.map((c) => ({ desktopId: c.desktopId, name: c.desktopName, addedAt: c.addedAt, state: this.watched.get(c.desktopId)?.state ?? null })),
      joining: this.joining,
      joinError: this.joinError,
    };
  }

  private changed() {
    this.opts.bus.publish({ type: 'remote.updated', remote: this.state() });
  }

  // ---- storage ----

  private loadIdentity(): DesktopIdentity {
    const file = join(this.dir, 'identity.json');
    try {
      const v = JSON.parse(readFileSync(file, 'utf8'));
      const ed = fromB64u(v.ed);
      const x = fromB64u(v.x);
      if (ed.length === 32 && x.length === 32) return { ed, x };
    } catch {
      // made below
    }
    const id = newDesktopIdentity();
    this.writeFile('identity.json', JSON.stringify({ ed: b64u(id.ed), x: b64u(id.x) }));
    return id;
  }

  private loadDevices(): StoredDevice[] {
    try {
      const v = JSON.parse(readFileSync(join(this.dir, 'devices.json'), 'utf8'));
      return Array.isArray(v) ? v.filter((d) => typeof d?.id === 'string' && typeof d.pub === 'string' && typeof d.name === 'string') : [];
    } catch {
      return [];
    }
  }

  private saveDevices(list = this.devices) {
    this.writeFile('devices.json', JSON.stringify(list, null, 2));
  }

  private writeFile(name: string, text: string) {
    mkdirSync(this.dir, { recursive: true });
    const file = join(this.dir, name);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // Windows: the data folder is the user's own
    }
    renameSync(tmp, file);
  }

  // ---- computers this one connects to ----

  private loadComputers(): PairedComputer[] {
    try {
      const v = JSON.parse(readFileSync(join(this.dir, 'computers.json'), 'utf8'));
      return Array.isArray(v)
        ? v.filter(
            (c): c is PairedComputer =>
              typeof c?.desktopId === 'string' &&
              typeof c.desktopName === 'string' &&
              typeof c.desktopPub === 'string' &&
              typeof c.deviceId === 'string' &&
              typeof c.deviceSecret === 'string' &&
              typeof c.relayUrl === 'string',
          )
        : [];
    } catch {
      return [];
    }
  }

  private saveComputers(list = this.computers) {
    this.writeFile('computers.json', JSON.stringify(list, null, 2));
  }

  /**
   * Pairs with another computer by the code it shows. Returns at once; `joining` follows it until the user there allowed
   * it (the computer joins the list) or it failed (`joinError`).
   */
  joinComputer(text: string): RemoteState {
    if (!this.available) throw new RemoteError(503, 'remote access is not available in this build', '这个版本没有配置远程服务器');
    if (this.joining) throw new RemoteError(409, 'already connecting to a computer', '正在连接另一台电脑');
    const code = normalizeCode(text);
    if (!code) throw new RemoteError(400, 'that is not a valid code', '验证码格式不对');
    if (this.pairing?.code === code) throw new RemoteError(400, "that is this computer's own code", '这是本机的验证码');
    const abort = new AbortController();
    this.joinAbort = abort;
    this.joining = 'connecting';
    this.joinError = null;
    const fail = (en: string, zh: string) => {
      this.joinError = { en, zh };
    };
    void pairDevice(
      { via: 'code', relayUrl: this.opts.relayUrl!, code },
      { name: this.desktopName, platform: OWN_PLATFORM },
      () => {
        if (this.joinAbort !== abort) return;
        this.joining = 'confirming';
        this.changed();
      },
      abort.signal,
      this.computers,
    )
      .then(
        (c) => {
          if (this.closed) return;
          if (c.desktopId === this.desktopId) return fail("that is this computer's own code", '这是本机的验证码');
          const next = [...this.computers.filter((x) => x.desktopId !== c.desktopId), c];
          try {
            this.saveComputers(next);
          } catch {
            return fail('could not save the computer', '无法保存这台电脑');
          }
          this.computers = next;
          if (this.watchTimer) this.watchOne(c);
        },
        (err) => {
          const reason = err instanceof PairError ? err.reason : 'failed';
          if (reason === 'cancelled') return;
          if (reason === 'wrong-code') return fail('wrong or expired code', '验证码错误或已失效');
          if (reason === 'denied') return fail('the other computer declined', '对方拒绝了连接');
          if (reason === 'unreachable') return fail('could not reach the relay', '无法连接远程服务器');
          fail('could not connect', '连接失败');
        },
      )
      .finally(() => {
        if (this.joinAbort !== abort) return;
        this.joinAbort = null;
        this.joining = null;
        if (!this.closed) this.changed();
      });
    this.changed();
    return this.state();
  }

  /** Gives up connecting to a computer. */
  cancelJoin(): RemoteState {
    const abort = this.joinAbort;
    this.joinAbort = null;
    this.joining = null;
    abort?.abort();
    this.changed();
    return this.state();
  }

  /** Keeps a connection to each computer for a while, so the list shows which are online (asked again while shown). */
  watchComputers(): RemoteState {
    if (!this.available) return this.state();
    for (const c of this.computers) if (!this.watched.has(c.desktopId)) this.watchOne(c);
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = setTimeout(() => this.unwatch(true), WATCH_MS);
    this.watchTimer.unref?.();
    return this.state();
  }

  private watchOne(c: PairedComputer) {
    this.watched.get(c.desktopId)?.close();
    const s = new RemoteSession(c);
    this.watched.set(c.desktopId, s);
    s.onState((state) => {
      if (this.watched.get(c.desktopId) !== s) return;
      // That computer removed this one (said in the encrypted session): it is gone from the list too, unless paired again since.
      if (state === 'removed' && s.removedVerified) {
        if (this.computers.find((x) => x.desktopId === c.desktopId)?.deviceId === c.deviceId) this.forgetComputer(c.desktopId);
        else this.changed();
      } else this.changed();
    });
    s.connect();
  }

  private unwatch(notify: boolean) {
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = null;
    const had = this.watched.size > 0;
    const sessions = [...this.watched.values()];
    this.watched.clear();
    for (const s of sessions) s.close();
    if (notify && had) this.changed();
  }

  forgetComputer(desktopId: string): RemoteState {
    if (!this.computers.some((c) => c.desktopId === desktopId)) throw new RemoteError(404, 'no such computer', '没有这台电脑');
    const rest = this.computers.filter((c) => c.desktopId !== desktopId);
    this.saveComputers(rest);
    this.computers = rest;
    const s = this.watched.get(desktopId);
    this.watched.delete(desktopId);
    s?.close();
    this.changed();
    return this.state();
  }

  /**
   * The page that shows that computer, for a new window. Its keys go in the fragment (never sent to a server) and are
   * kept only by that window.
   */
  computerUrl(desktopId: string): string {
    const c = this.computers.find((x) => x.desktopId === desktopId);
    if (!c || !this.opts.appUrl) throw new RemoteError(404, 'no such computer', '没有这台电脑');
    const blob = Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
    return `${computerOrigin(this.opts.appUrl, c.desktopId)}/?c=${encodeURIComponent(c.desktopId)}#import=${blob}`;
  }

  // ---- devices ----

  renameDevice(id: string, name: string): RemoteState {
    const d = this.devices.find((x) => x.id === id);
    if (!d) throw new RemoteError(404, 'no such device', '没有这个设备');
    const n = name.trim().slice(0, NAME_MAX);
    if (!n) throw new RemoteError(400, 'name required', '名称不能为空');
    const next = this.devices.map((x) => (x === d ? { ...x, name: n } : x));
    this.saveDevices(next);
    this.devices = next;
    this.changed();
    return this.state();
  }

  async removeDevice(id: string): Promise<RemoteState> {
    if (!this.devices.some((x) => x.id === id)) throw new RemoteError(404, 'no such device', '没有这个设备');
    const rest = this.devices.filter((x) => x.id !== id);
    this.saveDevices(rest);
    this.devices = rest;
    // Tell its open connections before closing them (and the relay connection, when no device is left). From now on
    // they get nothing more: no events, and their requests are not run (onSessionMessage checks the list).
    const open = [...this.conns.values()].filter((c) => c.deviceId === id);
    for (const c of open) {
      c.unsubscribe?.();
      c.unsubscribe = undefined;
    }
    await Promise.all(open.map((c) => Promise.race([c.tunnel?.send({ t: 'removed' }).catch(() => {}), new Promise((r) => setTimeout(r, 2000))])));
    for (const c of open) this.closeConn(c.id);
    this.changed();
    this.sync();
    return this.state();
  }

  // ---- pairing ----

  async startPairing(): Promise<RemotePairing> {
    if (!this.available) throw new RemoteError(503, 'remote access is not available in this build', '这个版本没有配置远程服务器');
    this.endPairing(false);
    const code = newPairingCode();
    const secret = randomBytes(16);
    const ms = this.opts.pairingMs ?? PAIRING_MS;
    const p: Pairing = {
      code,
      secret,
      expiresAt: Date.now() + ms,
      timer: setTimeout(() => this.endPairing(true), ms),
      failures: 0,
      registered: false,
      waiters: [],
      request: null,
    };
    p.timer.unref?.();
    this.pairing = p;
    this.changed();
    const ready = new Promise<void>((resolve, reject) => p.waiters.push({ resolve, reject }));
    this.sync();
    if (this.relay === 'online') this.sendCode();
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new RemoteError(503, 'could not reach the relay', '无法连接远程服务器')), 10_000).unref?.());
    try {
      await Promise.race([ready, timeout]);
    } catch (err) {
      if (this.pairing === p) this.endPairing(true);
      throw err;
    }
    return this.pairingInfo(p);
  }

  /** The pairing still open (its code and QR link, for the Remote window opened again), if any. */
  currentPairing(): RemotePairing | null {
    const p = this.pairing;
    return p && p.registered ? this.pairingInfo(p) : null;
  }

  private pairingInfo(p: Pairing): RemotePairing {
    const fp = fingerprint(xPublic(this.identity.x));
    const url = `${this.opts.appUrl}#pair=${this.desktopId}.${b64u(p.secret)}.${fp}&r=${encodeURIComponent(this.opts.relayUrl!)}`;
    return { code: p.code, url, expiresAt: new Date(p.expiresAt).toISOString() };
  }

  cancelPairing(): RemoteState {
    this.endPairing(true);
    return this.state();
  }

  private endPairing(notify: boolean) {
    const p = this.pairing;
    if (!p) return;
    this.pairing = null;
    clearTimeout(p.timer);
    for (const w of p.waiters) w.reject(new RemoteError(409, 'pairing ended', '配对已结束'));
    for (const c of [...this.conns.values()]) if (c.kind === 'pair') this.closeConn(c.id);
    this.sendControl({ t: 'code-clear' });
    if (notify) this.changed();
    this.sync();
  }

  private sendCode() {
    if (this.pairing) this.sendControl({ t: 'code', lookup: codeLookup(this.pairing.code) });
  }

  /** `requestId`: the request the user answered (an answer never carries over to a request that came after it). */
  async decide(allow: boolean, requestId: string): Promise<RemoteState> {
    const p = this.pairing;
    const r = p?.request;
    if (!p || !r || r.id !== requestId) throw new RemoteError(409, 'no pairing request', '没有待确认的配对请求');
    // Answered once: a second answer (allow and deny sent together) finds no request while this one is still sending.
    p.request = null;
    const c = this.conns.get(r.conn);
    if (!c?.tunnel) {
      this.changed();
      throw new RemoteError(409, 'the device left', '设备已断开');
    }
    p.answered = true;
    if (allow) {
      // Paired before: this pairing takes the earlier one's place (and the name it was given here).
      const earlier = this.devices.find((x) => r.replaces.includes(x.id));
      const device: StoredDevice = {
        id: b64u(randomBytes(12)),
        name: earlier?.name ?? r.name,
        platform: r.platform,
        pub: r.pub,
        addedAt: new Date().toISOString(),
        lastSeenAt: null,
      };
      const before = this.devices;
      this.devices = [...this.devices.filter((x) => !r.replaces.includes(x.id)), device];
      try {
        this.saveDevices();
      } catch (e) {
        // Not saved (disk full, say): nothing changed, and the request can be answered again.
        this.devices = before;
        p.request = r;
        p.answered = false;
        this.changed();
        throw e;
      }
      for (const x of [...this.conns.values()]) if (x.deviceId && r.replaces.includes(x.deviceId)) this.closeConn(x.id);
      const desktopPub = xPublic(this.identity.x);
      const sig = c.isk ? edSign(this.identity.ed, welcomeMessage(c.isk, this.desktopId, device.id, desktopPub)) : new Uint8Array();
      await c.tunnel
        .send({
          t: 'welcome',
          deviceId: device.id,
          desktopId: this.desktopId,
          desktopName: this.desktopName,
          desktopPub: b64u(desktopPub),
          edPub: b64u(edPublic(this.identity.ed)),
          sig: b64u(sig),
        })
        .catch(() => {});
    } else {
      await c.tunnel.send({ t: 'denied' }).catch(() => {});
    }
    // One pairing per code: allowed or denied, it ends here (unless it ended, and another began, while sending).
    if (this.pairing === p) this.endPairing(true);
    return this.state();
  }

  // ---- relay connection ----

  private wanted(): boolean {
    return !this.closed && this.available && (this.devices.length > 0 || this.pairing !== null);
  }

  private sync() {
    if (this.wanted()) {
      if (!this.ws && !this.reconnectTimer) this.connect();
    } else if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.close();
      this.setRelay('off');
    } else if (this.relay !== 'off') {
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.setRelay('off');
    }
  }

  private setRelay(s: RemoteState['relay']) {
    if (this.relay === s) return;
    this.relay = s;
    this.changed();
  }

  private connect() {
    this.setRelay('connecting');
    const ws = new WebSocket(`${this.opts.relayUrl}/v1/desktop`, { maxPayload: 2 * 1024 * 1024, perMessageDeflate: false, handshakeTimeout: 15_000 });
    this.ws = ws;
    ws.on('message', (data, isBinary) => {
      if (this.ws !== ws) return;
      try {
        this.onRelayMessage(ws, data, isBinary);
      } catch {
        // a bad frame from a device must not end the relay connection
      }
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      for (const c of this.conns.values()) c.unsubscribe?.();
      const hadOnline = this.onlineCount() > 0;
      this.conns.clear();
      if (this.pairing) this.pairing.registered = false;
      if (this.ws !== ws) {
        if (hadOnline) this.changed();
        return;
      }
      this.ws = null;
      if (!this.wanted()) return this.setRelay('off');
      this.relay = 'offline';
      this.changed();
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.sync();
      }, this.backoff);
      this.reconnectTimer.unref?.();
      this.backoff = Math.min(this.backoff * 2, 60_000);
    });
  }

  private sendControl(msg: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN && this.relay === 'online') this.ws.send(JSON.stringify(msg));
  }

  private sendTo(conn: number, payload: Uint8Array) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(withConn(conn, payload));
  }

  private closeConn(id: number) {
    const c = this.conns.get(id);
    if (!c) return;
    this.conns.delete(id);
    c.unsubscribe?.();
    this.sendControl({ t: 'close', conn: id });
    if (this.pairing?.request?.conn === id) {
      this.pairing.request = null;
      this.changed();
    }
    if (c.kind === 'session' && c.stage === 'open') this.connGone(c);
  }

  /** Closes `id` unless it got past its handshake in time (a pairing waiting for the user's answer has). */
  private handshakeDeadline(id: number) {
    const c = this.conns.get(id);
    setTimeout(() => {
      if (c && this.conns.get(id) === c && (c.stage === 'cpace' || c.stage === 'device' || c.stage === 'kk' || c.stage === 'confirm')) this.closeConn(id);
    }, HANDSHAKE_MS).unref?.();
  }

  private connGone(c: Conn) {
    this.seen(c);
    this.changed();
  }

  private onRelayMessage(ws: WebSocket, data: RawData, isBinary: boolean) {
    const buf = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    if (isBinary) {
      const { conn, payload } = splitConn(new Uint8Array(buf.buffer, buf.byteOffset, buf.length));
      const c = this.conns.get(conn);
      if (c) this.onConnFrame(c, payload);
      return;
    }
    const msg = JSON.parse(buf.toString('utf8')) as { t: string; nonce?: string; conn?: number; kind?: string; via?: string; lookup?: string };
    switch (msg.t) {
      case 'challenge':
        ws.send(JSON.stringify({ t: 'auth', pub: b64u(edPublic(this.identity.ed)), sig: b64u(edSign(this.identity.ed, relayChallengeMessage(String(msg.nonce)))) }));
        return;
      case 'ready':
        this.backoff = 1000;
        this.setRelay('online');
        this.sendCode();
        return;
      case 'code-ok':
        if (this.pairing && msg.lookup === codeLookup(this.pairing.code)) {
          this.pairing.registered = true;
          for (const w of this.pairing.waiters.splice(0)) w.resolve();
        }
        return;
      case 'code-taken': {
        // Another computer uses these 3 symbols right now: take another code before anyone saw this one.
        const p = this.pairing;
        if (!p || p.registered || msg.lookup !== codeLookup(p.code)) return this.endPairing(true);
        p.code = newPairingCode();
        this.sendCode();
        return;
      }
      case 'code-expired':
        return this.endPairing(true);
      case 'open':
        if (typeof msg.conn !== 'number') return;
        if (msg.kind === 'pair') return this.openPair(msg.conn, msg.via === 'qr' ? 'qr' : 'code');
        if (msg.kind === 'session') {
          this.conns.set(msg.conn, { id: msg.conn, kind: 'session', stage: 'kk' });
          this.handshakeDeadline(msg.conn);
        }
        return;
      case 'closed': {
        const c = typeof msg.conn === 'number' ? this.conns.get(msg.conn) : undefined;
        if (!c) return;
        this.conns.delete(c.id);
        c.unsubscribe?.();
        if (this.pairing?.request?.conn === c.id) {
          this.pairing.request = null;
          this.changed();
        }
        if (c.kind === 'session' && c.stage === 'open') this.connGone(c);
        return;
      }
    }
  }

  // ---- pairing connection ----

  private openPair(conn: number, via: 'qr' | 'code') {
    const p = this.pairing;
    if (!p || p.request || p.answered) {
      this.sendControl({ t: 'close', conn });
      return;
    }
    const sid = randomBytes(16);
    const cpace = new CPace(via === 'qr' ? p.secret : codePassword(p.code), sid, pairingChannelId(via, this.desktopId, p.code));
    this.conns.set(conn, { id: conn, kind: 'pair', via, stage: 'cpace', cpace });
    this.handshakeDeadline(conn);
    this.sendTo(conn, plainFrame({ t: 'pair0', sid: b64u(sid), y: b64u(cpace.share) }));
  }

  private onConnFrame(c: Conn, payload: Uint8Array) {
    if (c.stage === 'cpace') return this.onPair1(c, payload);
    if (c.stage === 'kk') return this.onKk1(c, payload);
    c.tunnel?.receive(payload);
  }

  private onPair1(c: Conn, payload: Uint8Array) {
    const p = this.pairing;
    if (!p || !c.cpace) return this.closeConn(c.id);
    let isk: Uint8Array | null = null;
    try {
      const m = readPlain(payload) as { t?: string; y?: string; mac?: string };
      if (m.t !== 'pair1' || typeof m.y !== 'string' || typeof m.mac !== 'string') throw new Error('bad');
      const k = c.cpace.finish('a', fromB64u(m.y));
      if (equalBytes(cpaceConfirm(k, 'b'), fromB64u(m.mac))) isk = k;
    } catch {
      isk = null;
    }
    if (!isk) {
      this.closeConn(c.id);
      if (++p.failures >= MAX_PAIR_FAILURES) this.endPairing(true);
      return;
    }
    this.sendTo(c.id, plainFrame({ t: 'pair2', mac: b64u(cpaceConfirm(isk, 'a')) }));
    const keys = pairingKeys(isk);
    c.cpace = undefined;
    c.isk = isk;
    c.stage = 'device';
    c.tunnel = new Tunnel(
      new Channel({ send: keys.a2b, receive: keys.b2a }),
      (f) => this.sendTo(c.id, f),
      (m) => this.onPairMessage(c, m),
      () => this.closeConn(c.id),
    );
  }

  private onPairMessage(c: Conn, raw: unknown) {
    const p = this.pairing;
    const m = raw as { t?: string; name?: unknown; platform?: unknown; pub?: unknown; prior?: unknown };
    if (!p || c.stage !== 'device' || m.t !== 'device' || !c.isk) return;
    let pub: Uint8Array;
    try {
      pub = fromB64u(String(m.pub));
    } catch {
      return this.closeConn(c.id);
    }
    const name = typeof m.name === 'string' ? m.name.trim().slice(0, NAME_MAX) : '';
    if (pub.length !== 32 || !name || p.request || p.answered) return this.closeConn(c.id);
    const platform = typeof m.platform === 'string' && PLATFORMS.has(m.platform) ? m.platform : 'other';
    c.stage = 'decision';
    p.request = { id: b64u(randomBytes(12)), conn: c.id, name, platform, pub: b64u(pub), replaces: this.priorDevices(c.isk, m.prior) };
    this.changed();
  }

  /** The devices a pairing device proved to be (it was paired as them before); anything else is ignored. */
  private priorDevices(isk: Uint8Array, prior: unknown): string[] {
    const proofs = new Set((Array.isArray(prior) ? prior.slice(0, 32) : []).filter((x): x is string => typeof x === 'string' && x.length <= 64));
    if (!proofs.size) return [];
    const out: string[] = [];
    for (const d of this.devices) {
      try {
        const ss = xShared(this.identity.x, fromB64u(d.pub));
        if (proofs.has(b64u(priorPairingProof(isk, ss, this.desktopId, d.id)))) out.push(d.id);
      } catch {
        // a damaged entry
      }
    }
    return out;
  }

  // ---- session connection ----

  private onKk1(c: Conn, payload: Uint8Array) {
    let m: { t?: string; device?: string; e?: string; tag?: string };
    try {
      if (payload[0] !== FRAME_PLAIN) throw new Error('bad');
      m = readPlain(payload) as typeof m;
    } catch {
      return this.closeConn(c.id);
    }
    const d = this.devices.find((x) => x.id === m.device);
    if (m.t !== 'kk1' || typeof m.e !== 'string' || typeof m.tag !== 'string') return this.closeConn(c.id);
    if (!d) {
      this.sendTo(c.id, plainFrame({ t: 'removed' }));
      return this.closeConn(c.id);
    }
    let r: ReturnType<typeof kkRespond>;
    try {
      r = kkRespond({ desktopId: this.desktopId, deviceId: d.id, desktopPub: xPublic(this.identity.x), devicePub: fromB64u(d.pub) }, this.identity.x, { e: m.e, tag: m.tag });
    } catch {
      return this.closeConn(c.id);
    }
    this.sendTo(c.id, plainFrame({ t: 'kk2', ...r.reply }));
    c.stage = 'confirm';
    c.deviceId = d.id;
    c.tunnel = new Tunnel(
      new Channel(r.keys),
      (f) => this.sendTo(c.id, f),
      (msg) => this.onSessionMessage(c, msg),
      () => this.closeConn(c.id),
    );
  }

  /** The device's first message under the session keys: it is the device, and online. */
  private confirmed(c: Conn) {
    c.stage = 'open';
    // The relay counts this connection's traffic against this computer from now on (before, only its own small budget).
    this.sendControl({ t: 'authed', conn: c.id });
    this.seen(c);
    this.changed();
  }

  /** When the device was last online: shown in the list, saved when it can be (a failed write does not end anything). */
  private seen(c: Conn) {
    const d = this.devices.find((x) => x.id === c.deviceId);
    if (!d) return;
    d.lastSeenAt = new Date().toISOString();
    try {
      this.saveDevices();
    } catch {
      // kept here; saved with the next change
    }
  }

  private onSessionMessage(c: Conn, raw: unknown) {
    const m = raw as { t?: string; id?: unknown; method?: unknown; path?: unknown; ct?: unknown; fname?: unknown; body?: unknown };
    const tunnel = c.tunnel;
    if (!tunnel || !this.conns.has(c.id) || !this.devices.some((d) => d.id === c.deviceId)) return;
    if (c.stage === 'confirm') this.confirmed(c);
    if (m.t === 'hi') {
      void tunnel.send({ t: 'info', desktopName: this.desktopName, version: this.opts.serverVersion, deviceId: c.deviceId });
    } else if (m.t === 'sub') {
      if (c.unsubscribe) return;
      void tunnel.send({ t: 'ev', e: { type: 'hello', serverVersion: this.opts.serverVersion, eventSeq: this.opts.bus.currentSeq, desktopBusy: this.opts.desktopBusy?.() ?? false } });
      c.unsubscribe = this.opts.bus.subscribe((e) => void tunnel.send({ t: 'ev', e }).catch(() => {}));
    } else if (m.t === 'req' && typeof m.id === 'number') {
      const id = m.id;
      this.forward({
        method: String(m.method ?? 'GET').toUpperCase(),
        path: String(m.path ?? ''),
        ct: typeof m.ct === 'string' ? m.ct : null,
        fname: typeof m.fname === 'string' ? m.fname : null,
        body: typeof m.body === 'string' ? m.body : null,
      })
        .then((res) => tunnel.send({ t: 'res', id, ...res }))
        .catch(() => tunnel.send({ t: 'res', id, status: 502, ct: 'application/json', cd: null, body: Buffer.from('{"error":"forward failed"}').toString('base64') }))
        .catch(() => {});
    }
  }

  /** Runs a device's request against the local server, as the desktop window would. */
  private forward(r: { method: string; path: string; ct: string | null; fname: string | null; body: string | null }): Promise<{ status: number; ct: string | null; cd: string | null; body: string }> {
    if (!remotePathAllowed(r.method, r.path)) {
      return Promise.resolve({ status: 403, ct: 'application/json; charset=utf-8', cd: null, body: Buffer.from('{"error":"not available remotely"}').toString('base64') });
    }
    const { url, token } = this.opts.local();
    const body = r.body ? Buffer.from(r.body, 'base64') : null;
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (r.ct && /^[\w.+/-]+(;\s*charset=[\w-]+)?$/i.test(r.ct)) headers['content-type'] = r.ct;
    if (r.fname && r.fname.length < 1024 && /^[\x21-\x7e]*$/.test(r.fname)) headers['x-filename'] = r.fname;
    if (body) headers['content-length'] = String(body.length);
    return new Promise((resolve, reject) => {
      const req = httpRequest(`${url}${r.path}`, { method: r.method, headers }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (ch: Buffer) => {
          size += ch.length;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy();
            reject(new Error('response too large'));
            return;
          }
          chunks.push(ch);
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 502,
            ct: typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : null,
            cd: typeof res.headers['content-disposition'] === 'string' ? res.headers['content-disposition'] : null,
            body: Buffer.concat(chunks).toString('base64'),
          }),
        );
        res.on('error', reject);
      });
      req.on('error', reject);
      req.setTimeout(120_000, () => req.destroy(new Error('timeout')));
      req.end(body ?? undefined);
    });
  }
}
