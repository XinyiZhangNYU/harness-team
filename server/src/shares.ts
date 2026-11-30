import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { shareMessage } from '../../shared/remote-crypto.ts';
import type { ShareLink } from '../../shared/protocol.ts';

/**
 * Share links (docs/DETAILED_DESIGN.md): a chat's page, encrypted in the browser, kept on the relay until it expires.
 * The upload and the removal are signed with this computer's own key (the one remote access uses; it exists whether or
 * not remote access is on). The links made here are listed in `shares.json` so they can be copied or removed later.
 *
 * A link is written down before its page is sent (under an id chosen here), so a page the relay keeps is always one this
 * computer can remove: when the upload fails or its answer is lost, or the chat is deleted, the page is removed from the
 * relay, at once or as soon as it can be reached.
 */
export const SHARE_MAX_BYTES = 10 * 1024 * 1024;
export const SHARE_MAX_DAYS = 30;
/** The key's length (32 bytes, base64url), sent before the page in the upload's body. */
export const SHARE_KEY_CHARS = 43;
const DAY = 24 * 3600_000;
const RETRY_MS = 10 * 60_000;

export interface ShareSigner {
  /** The relay's site (https://…), or null when this build has none. */
  site(): string | null;
  sign(message: Uint8Array): { pub: string; sig: string };
}

export class ShareError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * `uploading`: its page is being sent (on disk at a start: an upload that never finished, so to be removed).
 * `removing`: to be removed from the relay (an upload that failed, a deleted chat's link).
 */
type Stored = ShareLink & { state?: 'uploading' | 'removing' };

const publicLink = ({ state: _state, ...link }: Stored): ShareLink => link;

export class Shares {
  private readonly file: string;
  private list: Stored[];
  private readonly signer: ShareSigner;
  private readonly fetchImpl: typeof fetch;
  private timer: NodeJS.Timeout | null = null;
  private retrying: Promise<void> | null = null;
  /** Uploads running now (by link id); `cancelled` when their chat was deleted meanwhile. */
  private readonly uploads = new Map<string, { roomId: string; cancelled: boolean }>();

  constructor(dataDir: string, signer: ShareSigner, fetchImpl: typeof fetch = fetch) {
    this.signer = signer;
    this.fetchImpl = fetchImpl;
    this.file = join(dataDir, 'shares.json');
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      this.list = Array.isArray(raw) ? (raw as Stored[]).filter((s) => s && typeof s.id === 'string' && typeof s.link === 'string') : [];
    } catch {
      this.list = [];
    }
    // No upload runs yet: one written down as running stopped with the last run.
    for (const s of this.list) if (s.state === 'uploading') s.state = 'removing';
    if (this.list.some((s) => s.state)) this.schedule(0);
  }

  get available(): boolean {
    return !!this.signer.site();
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** The links still valid, newest first (of one chat when given). */
  links(roomId?: string): ShareLink[] {
    this.forgetExpired();
    return this.list
      .filter((s) => !s.state && (!roomId || s.roomId === roomId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(publicLink);
  }

  /** Puts the encrypted page on the relay and keeps its link (`key`: the fragment, made in the browser). */
  async create(input: { roomId: string; roomName: string; days: number; key: string; messages: number; skipped: number; body: Buffer }): Promise<ShareLink> {
    const site = this.signer.site();
    if (!site) throw new ShareError(409, 'share links are not available in this build');
    if (!Number.isInteger(input.days) || input.days < 1 || input.days > SHARE_MAX_DAYS) throw new ShareError(400, `days must be 1–${SHARE_MAX_DAYS}`);
    if (!new RegExp(`^[A-Za-z0-9_-]{${SHARE_KEY_CHARS}}$`).test(input.key)) throw new ShareError(400, 'invalid key');
    if (!input.body.length || input.body.length > SHARE_MAX_BYTES) throw new ShareError(413, 'the page is too large');
    const id = randomBytes(16).toString('base64url');
    const now = Date.now();
    // Written down first: until the relay has answered, this page is one to take back.
    const rec: Stored = {
      id,
      roomId: input.roomId,
      roomName: input.roomName.slice(0, 200),
      link: `${site}/s/${id}#${input.key}`,
      createdAt: new Date(now).toISOString(),
      // Until the relay says (it counts the days from when it takes the page).
      expiresAt: new Date(now + input.days * DAY + 3600_000).toISOString(),
      messages: input.messages,
      skipped: input.skipped,
      state: 'uploading',
    };
    this.list.push(rec);
    try {
      this.save();
    } catch (e) {
      this.list = this.list.filter((x) => x !== rec);
      throw new ShareError(500, `could not save the list of share links: ${(e as Error).message}`);
    }
    const upload = { roomId: input.roomId, cancelled: false };
    this.uploads.set(id, upload);
    let expiresAt: number;
    try {
      expiresAt = await this.upload(site, id, input.days, input.body);
    } catch (e) {
      this.uploads.delete(id);
      // The relay may have kept it all the same (its answer lost): removed now, or later.
      await this.takeBack(rec);
      throw e;
    }
    this.uploads.delete(id);
    if (upload.cancelled) {
      // The chat was deleted while its page was sent: the page goes with it.
      await this.takeBack(rec);
      throw new ShareError(404, 'the chat was deleted');
    }
    rec.expiresAt = new Date(expiresAt).toISOString();
    delete rec.state;
    try {
      this.save();
    } catch (e) {
      // Not written down as kept: it would be removed at the next start. Removed now instead, and the failure told.
      await this.takeBack(rec);
      throw new ShareError(500, `could not save the list of share links: ${(e as Error).message}`);
    }
    return publicLink(rec);
  }

  /** Removes the page from the relay and forgets the link (forgotten also when the relay no longer has it). */
  async remove(id: string): Promise<void> {
    const s = this.list.find((x) => x.id === id && !x.state);
    if (!s) throw new ShareError(404, 'no such share link');
    await this.removeRemote(s);
    this.list = this.list.filter((x) => x !== s);
    try {
      this.save();
    } catch (e) {
      throw new ShareError(500, `the link was revoked, but the list of share links could not be saved: ${(e as Error).message}`);
    }
  }

  /**
   * A deleted chat's links: removed from the relay now, or as soon as it can be reached. A link of the chat still being
   * sent is taken back when its upload ends (and its creation fails).
   */
  async removeRoom(roomId: string): Promise<void> {
    for (const u of this.uploads.values()) if (u.roomId === roomId) u.cancelled = true;
    const mine = this.list.filter((s) => s.roomId === roomId && !s.state);
    if (!mine.length) return;
    for (const s of mine) s.state = 'removing';
    try {
      this.save();
    } catch {
      // still removed below; a failure is retried while this app runs
    }
    await this.retry();
  }

  /** Removes the pages marked for removal that the relay may still have (exported for tests). */
  async retry(): Promise<void> {
    if (this.retrying) return this.retrying;
    this.retrying = (async () => {
      this.forgetExpired();
      // Not the uploads running now: they end on their own (kept, or taken back).
      for (const s of this.list.filter((x) => x.state === 'removing' || (x.state === 'uploading' && !this.uploads.has(x.id)))) {
        try {
          await this.removeRemote(s);
          this.list = this.list.filter((x) => x !== s);
        } catch {
          // tried again later
        }
      }
      try {
        this.save();
      } catch {
        // written with the next change
      }
      if (this.list.some((s) => s.state === 'removing')) this.schedule(RETRY_MS);
    })().finally(() => {
      this.retrying = null;
    });
    return this.retrying;
  }

  private schedule(ms: number): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.retry();
    }, ms);
    this.timer.unref?.();
  }

  /** Takes back a page whose upload did not finish (or could not be kept); kept marked when that fails. */
  private async takeBack(rec: Stored): Promise<void> {
    rec.state = 'removing';
    try {
      await this.removeRemote(rec);
      this.list = this.list.filter((x) => x !== rec);
    } catch {
      this.schedule(RETRY_MS);
    }
    try {
      this.save();
    } catch {
      // the record on disk is still marked for removal (or absent, the page then already gone)
    }
  }

  private forgetExpired(): void {
    const now = Date.now();
    const live = this.list.filter((s) => Date.parse(s.expiresAt) > now);
    if (live.length === this.list.length) return;
    this.list = live;
    try {
      this.save();
    } catch {
      // written with the next change
    }
  }

  /** PUT /v1/share/<id>; the time it expires, as the relay set it. */
  private async upload(site: string, id: string, days: number, body: Buffer): Promise<number> {
    const time = String(Date.now());
    const sha = createHash('sha256').update(body).digest('hex');
    const { pub, sig } = this.signer.sign(shareMessage('put', id, sha, String(days), time));
    let res: Response;
    try {
      res = await this.fetchImpl(`${site}/v1/share/${id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream', 'x-ht-desktop': pub, 'x-ht-sig': sig, 'x-ht-time': time, 'x-ht-days': String(days) },
        body: new Uint8Array(body),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e) {
      throw new ShareError(502, `could not reach the share server: ${(e as Error).message}`);
    }
    const answer = (await res.json().catch(() => ({}))) as { id?: unknown; expiresAt?: unknown; error?: unknown };
    if (!res.ok || answer.id !== id || typeof answer.expiresAt !== 'number' || !Number.isFinite(answer.expiresAt)) {
      const why = typeof answer.error === 'string' ? answer.error : `HTTP ${res.status}`;
      throw new ShareError([413, 429, 503, 507].includes(res.status) ? res.status : 502, `the share server refused: ${why}`);
    }
    return answer.expiresAt;
  }

  /** DELETE /v1/share/<id>; gone already counts as removed. */
  private async removeRemote(s: Stored): Promise<void> {
    const site = new URL(s.link).origin;
    const time = String(Date.now());
    const { pub, sig } = this.signer.sign(shareMessage('delete', s.id, time));
    let res: Response;
    try {
      res = await this.fetchImpl(`${site}/v1/share/${s.id}`, { method: 'DELETE', headers: { 'x-ht-desktop': pub, 'x-ht-sig': sig, 'x-ht-time': time }, signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      throw new ShareError(502, `could not reach the share server: ${(e as Error).message}`);
    }
    if (!res.ok && res.status !== 404) throw new ShareError(502, `the share server refused: HTTP ${res.status}`);
  }

  private save(): void {
    mkdirSync(join(this.file, '..'), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.list, null, 1));
    renameSync(`${this.file}.tmp`, this.file);
  }
}
