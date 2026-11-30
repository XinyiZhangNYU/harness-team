/**
 * Remote access cryptography, shared by the desktop server and the phone page.
 *
 * - Pairing: CPace (balanced PAKE) over ristretto255. The password is the QR secret or the part of the pairing code the
 *   relay never sees, so a relay can neither learn it offline nor sit in the middle with more than one guess per try.
 * - Sessions: a Noise-KK-like handshake over x25519 static keys exchanged while pairing, with fresh ephemeral keys
 *   (forward secrecy), then AES-256-GCM with counter nonces in each direction.
 */
import { ristretto255, ristretto255_hasher, x25519, ed25519 } from '@noble/curves/ed25519.js';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js';

export { randomBytes };

// ---- encoding ----

export function b64u(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64u(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('bad base64url');
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Standard base64 (request and response bodies). */
export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Length-prefixed (2 bytes, big-endian) concatenation, so different splits never hash the same. */
function lv(...parts: (Uint8Array | string)[]): Uint8Array {
  return concatBytes(
    ...parts.flatMap((p) => {
      const b = typeof p === 'string' ? utf8ToBytes(p) : p;
      return [new Uint8Array([b.length >> 8, b.length & 0xff]), b];
    }),
  );
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

// ---- pairing code ----

/** 32 symbols without 0/O/1/I, so a code read aloud or typed is hard to get wrong. */
export const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
/** The first 3 symbols find the computer at the relay; the last 5 are the password the relay never sees. */
export const CODE_LOOKUP_LEN = 3;
export const CODE_LEN = 8;

export function newPairingCode(): string {
  const r = randomBytes(CODE_LEN);
  let s = '';
  for (const b of r) s += CODE_ALPHABET[b & 31];
  return s;
}

/** 'ABCD-EFGH' for display; accepts any case, spaces and dashes. Returns null when it is not a code. */
export function normalizeCode(text: string): string | null {
  const s = text.toUpperCase().replace(/[\s-]/g, '');
  if (s.length !== CODE_LEN || [...s].some((c) => !CODE_ALPHABET.includes(c))) return null;
  return s;
}

export function formatCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function codeLookup(code: string): string {
  return code.slice(0, CODE_LOOKUP_LEN);
}

export function codePassword(code: string): string {
  return code.slice(CODE_LOOKUP_LEN);
}

// ---- identities ----

export interface DesktopIdentity {
  /** Ed25519 secret: signs the relay challenge. */
  ed: Uint8Array;
  /** X25519 secret: the static key of the session handshake. */
  x: Uint8Array;
}

export function newDesktopIdentity(): DesktopIdentity {
  return { ed: ed25519.utils.randomSecretKey(), x: x25519.utils.randomSecretKey() };
}

export function edPublic(secret: Uint8Array): Uint8Array {
  return ed25519.getPublicKey(secret);
}

export function edSign(secret: Uint8Array, msg: Uint8Array): Uint8Array {
  return ed25519.sign(msg, secret);
}

export function edVerify(pub: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean {
  try {
    return ed25519.verify(sig, msg, pub);
  } catch {
    return false;
  }
}

/** The relay address of a computer: derived from its Ed25519 public key, so only its holder can sign in under it. */
export function desktopIdOf(edPub: Uint8Array): string {
  return b64u(sha256(edPub)).slice(0, 22);
}

export function xKeyPair(): { secret: Uint8Array; pub: Uint8Array } {
  const secret = x25519.utils.randomSecretKey();
  return { secret, pub: x25519.getPublicKey(secret) };
}

export function xPublic(secret: Uint8Array): Uint8Array {
  return x25519.getPublicKey(secret);
}

/** Short fingerprint of a public key, carried in the QR code so the phone can check the computer's key. */
export function fingerprint(pub: Uint8Array): string {
  return b64u(sha256(lv('HT-fp', pub))).slice(0, 16);
}

/** The text the relay challenge signature covers. */
export function relayChallengeMessage(nonce: string): Uint8Array {
  return lv('HT-relay-auth-v1', nonce);
}

/**
 * What a computer signs for a shared chat page on the relay (docs/DETAILED_DESIGN.md, share links): `put` with the
 * SHA-256 (hex) of the encrypted page, when it expires and the time; `delete` with the share id and the time.
 */
export function shareMessage(action: 'put' | 'delete', ...fields: string[]): Uint8Array {
  return lv('HT-share-v1', action, ...fields);
}

// ---- CPace ----

const CPACE_DST = 'HT-CPace-v1-ristretto255';

/**
 * One side of a CPace exchange. `a` is the computer (sends first), `b` is the device.
 * `password` is the QR secret or the code's password part; `sid` is chosen at random by the computer for each try;
 * `ci` binds the channel (the computer's relay id).
 */
export class CPace {
  private readonly y: bigint;
  readonly share: Uint8Array;
  private readonly sid: Uint8Array;

  constructor(password: Uint8Array | string, sid: Uint8Array, ci: string) {
    const prs = typeof password === 'string' ? utf8ToBytes(password) : password;
    const g = ristretto255_hasher.hashToCurve(lv('HT-CPace-gen', prs, sid, ci), { DST: CPACE_DST });
    this.y = ristretto255_hasher.hashToScalar(randomBytes(64), { DST: `${CPACE_DST}-scalar` });
    this.share = g.multiply(this.y).toBytes();
    this.sid = sid;
  }

  /** The shared key once both shares are known; throws on an invalid or identity share. */
  finish(own: 'a' | 'b', other: Uint8Array): Uint8Array {
    const p = ristretto255.Point.fromBytes(other);
    if (p.is0()) throw new Error('invalid share');
    const k = p.multiply(this.y);
    if (k.is0()) throw new Error('invalid share');
    const [ya, yb] = own === 'a' ? [this.share, other] : [other, this.share];
    return sha512(lv('HT-CPace-ISK', this.sid, k.toBytes(), ya, yb));
  }
}

/** What a pairing try is bound to: the computer's relay id from the QR code, or the code's lookup part. */
export function pairingChannelId(via: 'qr' | 'code', desktopId: string, code: string): string {
  return via === 'qr' ? `qr:${desktopId}` : `code:${codeLookup(code)}`;
}

/** Key confirmation tag for side 'a' or 'b' of a finished CPace exchange. */
export function cpaceConfirm(isk: Uint8Array, side: 'a' | 'b'): Uint8Array {
  return hmac(sha256, isk, lv('HT-CPace-confirm', side));
}

/** Channel keys for the rest of the pairing exchange (a → b, b → a). */
export function pairingKeys(isk: Uint8Array): { a2b: Uint8Array; b2a: Uint8Array } {
  const k = hkdf(sha256, isk, undefined, utf8ToBytes('HT-pair-keys'), 64);
  return { a2b: k.slice(0, 32), b2a: k.slice(32) };
}

/** The x25519 key two static keys share (a device's pairing key and the computer's). */
export function xShared(secret: Uint8Array, pub: Uint8Array): Uint8Array {
  return x25519.getSharedSecret(secret, pub);
}

/**
 * Proves, inside one pairing (`isk`), that the device was already paired with that computer as `deviceId` (`ss`: the
 * key its earlier pairing shares with the computer), so the computer replaces that pairing instead of adding another.
 */
export function priorPairingProof(isk: Uint8Array, ss: Uint8Array, desktopId: string, deviceId: string): Uint8Array {
  return hmac(sha256, hkdf(sha256, ss, isk, utf8ToBytes('HT-prior-v1'), 32), lv(desktopId, deviceId));
}

/**
 * What the computer signs (Ed25519, the key its relay id is derived from) when it welcomes a device: a computer cannot
 * claim another computer's id, and the signature is bound to this pairing (`isk`) and its keys.
 */
export function welcomeMessage(isk: Uint8Array, desktopId: string, deviceId: string, desktopPub: Uint8Array): Uint8Array {
  return lv('HT-pair-welcome-v1', sha256(isk), desktopId, deviceId, desktopPub);
}

/**
 * Shows the list of computers that a computer's page (which holds that pairing's keys) saw the computer remove this
 * device: another page sending the list to the same address cannot make it forget a computer.
 */
export function forgetToken(deviceSecret: Uint8Array, desktopId: string, deviceId: string): string {
  return b64u(hmac(sha256, deviceSecret, lv('HT-forget-v1', desktopId, deviceId)));
}

// ---- session handshake (KK) ----

export interface KkContext {
  desktopId: string;
  deviceId: string;
  /** Computer's static x25519 public key. */
  desktopPub: Uint8Array;
  /** Device's static x25519 public key. */
  devicePub: Uint8Array;
}

function kkPrefix(c: KkContext, eI: Uint8Array): Uint8Array {
  return sha256(lv('HT-KK-v1', c.desktopId, c.deviceId, c.desktopPub, c.devicePub, eI));
}

function kk1Key(c: KkContext, es: Uint8Array, ss: Uint8Array, eI: Uint8Array): Uint8Array {
  return hkdf(sha256, concatBytes(es, ss), kkPrefix(c, eI), utf8ToBytes('HT-KK-1'), 32);
}

function kkFinal(c: KkContext, dh: Uint8Array, eI: Uint8Array, eR: Uint8Array) {
  const h = sha256(concatBytes(kkPrefix(c, eI), lv(eR)));
  const k = hkdf(sha256, dh, h, utf8ToBytes('HT-KK-keys'), 96);
  return { i2r: k.slice(0, 32), r2i: k.slice(32, 64), confirm: k.slice(64) };
}

/** Device side: first message. */
export function kkInitiate(c: KkContext, deviceSecret: Uint8Array) {
  const e = xKeyPair();
  const es = x25519.getSharedSecret(e.secret, c.desktopPub);
  const ss = x25519.getSharedSecret(deviceSecret, c.desktopPub);
  const tag = hmac(sha256, kk1Key(c, es, ss, e.pub), utf8ToBytes('kk1'));
  return {
    msg: { e: b64u(e.pub), tag: b64u(tag) },
    /** Reads the computer's answer; returns the transport keys (send, receive) or throws. */
    finish(reply: { e: string; tag: string }) {
      const eR = fromB64u(reply.e);
      const ee = x25519.getSharedSecret(e.secret, eR);
      const se = x25519.getSharedSecret(deviceSecret, eR);
      const f = kkFinal(c, concatBytes(es, ss, ee, se), e.pub, eR);
      if (!equalBytes(hmac(sha256, f.confirm, utf8ToBytes('kk2')), fromB64u(reply.tag))) throw new Error('handshake failed');
      return { send: f.i2r, receive: f.r2i };
    },
  };
}

/** Computer side: checks the device's first message and answers; throws when it is not from that device. */
export function kkRespond(c: KkContext, desktopSecret: Uint8Array, msg: { e: string; tag: string }) {
  const eI = fromB64u(msg.e);
  const es = x25519.getSharedSecret(desktopSecret, eI);
  const ss = x25519.getSharedSecret(desktopSecret, c.devicePub);
  if (!equalBytes(hmac(sha256, kk1Key(c, es, ss, eI), utf8ToBytes('kk1')), fromB64u(msg.tag))) throw new Error('handshake failed');
  const e = xKeyPair();
  const ee = x25519.getSharedSecret(e.secret, eI);
  const se = x25519.getSharedSecret(e.secret, c.devicePub);
  const f = kkFinal(c, concatBytes(es, ss, ee, se), eI, e.pub);
  return {
    reply: { e: b64u(e.pub), tag: b64u(hmac(sha256, f.confirm, utf8ToBytes('kk2'))) },
    keys: { send: f.r2i, receive: f.i2r },
  };
}

// ---- transport ----

/** Frame kinds: the first byte of every tunnel frame. */
export const FRAME_PLAIN = 1;
export const FRAME_SEALED = 2;

export function plainFrame(msg: unknown): Uint8Array {
  return concatBytes(new Uint8Array([FRAME_PLAIN]), enc.encode(JSON.stringify(msg)));
}

export function readPlain(frame: Uint8Array): unknown {
  if (frame[0] !== FRAME_PLAIN) throw new Error('expected a plain frame');
  return JSON.parse(dec.decode(frame.subarray(1)));
}

/**
 * AES-256-GCM in both directions with a 64-bit message counter as nonce. Sealing and opening are each serialized, so
 * frames are produced and consumed in call order; a dropped, repeated or reordered frame fails to open.
 */
export class Channel {
  private sendN = 0n;
  private recvN = 0n;
  private sendChain: Promise<unknown> = Promise.resolve();
  private recvChain: Promise<unknown> = Promise.resolve();
  private readonly sendKey: Promise<CryptoKey>;
  private readonly recvKey: Promise<CryptoKey>;

  constructor(keys: { send: Uint8Array; receive: Uint8Array }) {
    const imp = (k: Uint8Array, use: KeyUsage) => crypto.subtle.importKey('raw', k as Uint8Array<ArrayBuffer>, 'AES-GCM', false, [use]);
    this.sendKey = imp(keys.send, 'encrypt');
    this.recvKey = imp(keys.receive, 'decrypt');
  }

  private static nonce(n: bigint): Uint8Array<ArrayBuffer> {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, n);
    return iv;
  }

  seal(text: string): Promise<Uint8Array> {
    const data = enc.encode(text);
    const p = this.sendChain.then(async () => {
      const iv = Channel.nonce(this.sendN++);
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await this.sendKey, data));
      return concatBytes(new Uint8Array([FRAME_SEALED]), ct);
    });
    this.sendChain = p.catch(() => undefined);
    return p;
  }

  /** Resolves once every frame passed to open() so far is handled. */
  settled(): Promise<void> {
    return this.recvChain.then(() => undefined);
  }

  open(frame: Uint8Array): Promise<string> {
    const p = this.recvChain.then(async () => {
      if (frame[0] !== FRAME_SEALED) throw new Error('expected a sealed frame');
      const iv = Channel.nonce(this.recvN++);
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await this.recvKey, frame.subarray(1) as Uint8Array<ArrayBuffer>);
      return dec.decode(pt);
    });
    this.recvChain = p.catch(() => undefined);
    return p;
  }
}

/** Plaintext longer than this is sent in several frames (the relay limits frames to 1 MiB). */
const FRAGMENT_CHARS = 192 * 1024;
const MAX_MESSAGE_CHARS = 96 * 1024 * 1024;

/**
 * JSON messages over a Channel. Each plaintext starts with 'M' (a whole message), 'F' (a fragment, more follow) or
 * 'L' (the last fragment). Messages are sent and delivered in call order.
 */
export class Tunnel {
  private parts: string[] = [];
  private partsLen = 0;
  private failed = false;
  private readonly channel: Channel;
  private readonly sendFrame: (frame: Uint8Array) => void;
  private readonly onMessage: (msg: unknown) => void;
  private readonly onError: (err: Error) => void;

  constructor(channel: Channel, sendFrame: (frame: Uint8Array) => void, onMessage: (msg: unknown) => void, onError: (err: Error) => void) {
    this.channel = channel;
    this.sendFrame = sendFrame;
    this.onMessage = onMessage;
    this.onError = onError;
  }

  send(msg: unknown): Promise<void> {
    const text = JSON.stringify(msg);
    const pieces: string[] = [];
    if (text.length <= FRAGMENT_CHARS) pieces.push(`M${text}`);
    else for (let i = 0; i < text.length; i += FRAGMENT_CHARS) pieces.push(`${i + FRAGMENT_CHARS >= text.length ? 'L' : 'F'}${text.slice(i, i + FRAGMENT_CHARS)}`);
    const sealed = pieces.map((p) => this.channel.seal(p).then((f) => this.sendFrame(f)));
    return Promise.all(sealed).then(() => undefined);
  }

  receive(frame: Uint8Array): void {
    if (this.failed) return;
    this.channel.open(frame).then(
      (text) => {
        if (this.failed) return;
        const kind = text[0];
        const body = text.slice(1);
        if (kind === 'M' && !this.parts.length) return this.deliver(body);
        if (kind !== 'F' && kind !== 'L') throw new Error('bad frame');
        this.parts.push(body);
        this.partsLen += body.length;
        if (this.partsLen > MAX_MESSAGE_CHARS) throw new Error('message too large');
        if (kind === 'L') {
          const whole = this.parts.join('');
          this.parts = [];
          this.partsLen = 0;
          this.deliver(whole);
        }
      },
    ).catch((err: Error) => {
      this.failed = true;
      this.onError(err);
    });
  }

  /** Resolves once every frame received so far is delivered (or failed). */
  settled(): Promise<void> {
    return this.channel.settled().then(() => new Promise<void>((r) => setTimeout(r, 0)));
  }

  private deliver(text: string) {
    this.onMessage(JSON.parse(text));
  }
}

/** Tunnel connection ids at the relay: the first 4 bytes of a binary frame between the relay and the computer. */
export function withConn(conn: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + payload.length);
  new DataView(out.buffer).setUint32(0, conn);
  out.set(payload, 4);
  return out;
}

export function splitConn(frame: Uint8Array): { conn: number; payload: Uint8Array } {
  if (frame.length < 4) throw new Error('short frame');
  return { conn: new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0), payload: frame.subarray(4) };
}
