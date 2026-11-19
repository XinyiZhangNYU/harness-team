import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { L, NoticeError } from '../../../../shared/notices.ts';

/**
 * Encrypts provider keys with the operating system's key store (Electron safeStorage: DPAPI on Windows, the Keychain on
 * macOS). The Core runs in a utility process without safeStorage, so the desktop shell does the work and answers over
 * the parent port. Without the desktop shell (running from source) there is no box: only environment variables work.
 */
export interface SecretBox {
  encrypt(plain: string): Promise<Buffer>;
  decrypt(cipher: Buffer): Promise<string>;
}

/** The shell reports that the system key store cannot be used (none, or Linux without GNOME Keyring / KWallet). */
export class KeyStoreUnavailableError extends NoticeError {
  constructor() {
    super(
      L(
        '系统密钥存储不可用，无法加密保存 Key（Linux 需要 GNOME Keyring 或 KWallet）。可以改用环境变量。',
        'The system key store is not available, so the key cannot be stored encrypted (on Linux this needs GNOME Keyring or KWallet). Use an environment variable instead.',
      ),
    );
    this.name = 'KeyStoreUnavailableError';
  }
}

type Port = { on(e: 'message', f: (ev: { data: unknown }) => void): void; postMessage(m: unknown): void };

const TIMEOUT_MS = 10_000;

/** A SecretBox served by the desktop shell over the utility process's parent port (see desktop/electron/main.cjs). */
export function parentPortSecretBox(port: Port): SecretBox {
  let next = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  port.on('message', (ev) => {
    const m = ev.data as { type?: string; id?: number; ok?: boolean; data?: string; error?: string; unavailable?: boolean } | null;
    if (!m || m.type !== 'secret-result' || typeof m.id !== 'number') return;
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.ok && typeof m.data === 'string') p.resolve(m.data);
    else p.reject(m.unavailable === true ? new KeyStoreUnavailableError() : new Error(m.error || 'the system key store refused the request'));
  });
  const call = (op: 'encrypt' | 'decrypt', data: string) =>
    new Promise<string>((resolve, reject) => {
      const id = next++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('the desktop app did not answer the key request'));
      }, TIMEOUT_MS);
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      port.postMessage({ type: 'secret', id, op, data });
    });
  return {
    encrypt: async (plain) => Buffer.from(await call('encrypt', plain), 'base64'),
    // The plain key comes back only to be used in a request header; it is never logged or stored.
    decrypt: async (cipher) => call('decrypt', cipher.toString('base64')),
  };
}

/**
 * Encrypted keys, one file per provider in <dataDir>/secrets (never in the database, the repository or a log).
 * `prefix` names the kind of key in the file name (chat provider keys: "chat").
 */
export class KeyFiles {
  private readonly dir: string;
  private readonly prefix: string;
  private readonly cache = new Map<string, string>();

  readonly box: SecretBox | null;

  constructor(dataDir: string, box: SecretBox | null, prefix = 'chat') {
    this.box = box;
    this.dir = join(dataDir, 'secrets');
    this.prefix = prefix;
  }

  private file(providerId: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(providerId)) throw new Error('invalid provider id');
    return join(this.dir, `${this.prefix}-${providerId}.bin`);
  }

  /** A key is saved for it (without decrypting it). */
  has(providerId: string): boolean {
    return this.cache.has(providerId) || existsSync(this.file(providerId));
  }

  async save(providerId: string, key: string): Promise<void> {
    if (!this.box) throw new Error('no key store');
    const cipher = await this.box.encrypt(key);
    mkdirSync(this.dir, { recursive: true });
    const f = this.file(providerId);
    writeFileSync(`${f}.tmp`, cipher, { mode: 0o600 });
    renameSync(`${f}.tmp`, f);
    this.cache.set(providerId, key);
  }

  async load(providerId: string): Promise<string | null> {
    const hit = this.cache.get(providerId);
    if (hit !== undefined) return hit;
    if (!this.box) return null;
    const f = this.file(providerId);
    if (!existsSync(f)) return null;
    const key = await this.box.decrypt(readFileSync(f));
    this.cache.set(providerId, key);
    return key;
  }

  remove(providerId: string): void {
    this.cache.delete(providerId);
    rmSync(this.file(providerId), { force: true });
  }
}
