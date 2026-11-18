'use strict';
// In-app updates for the Windows desktop app. The latest release of the public repository is read from the GitHub
// API; its installer (Harness-Team-Setup-<version>.exe) is downloaded when the user asks or, with automatic updates on,
// when a scheduled check finds it; it is checked against the SHA-256 digest GitHub lists for that file, and run
// silently (it updates the existing installation and starts the app again) only when the user chooses to restart.
// Development builds (a version such as 0.16.7-dev.2) read the releases of the private development repository instead,
// with the GitHub sign-in already on this computer (`token`: asked for at each check and download, never stored or
// logged, and sent to api.github.com only). Nothing is published, signed in to or sent anywhere.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const REPO = 'XinyiZhangNYU/harness-team';
const LATEST_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`;
const DEV_REPO = 'XinyiZhangNYU/harness-team-dev';
const DEV_RELEASES_URL = `https://api.github.com/repos/${DEV_REPO}/releases?per_page=30`;
/** A development installer is read through the API (the repository is private): its asset URL starts so. */
const DEV_ASSET_PREFIX = `https://api.github.com/repos/${DEV_REPO}/releases/assets/`;
const MAX_INSTALLER_BYTES = 600 * 1024 * 1024;
const USER_AGENT = 'Harness-Team-Updater';
const API_HEADERS = { Accept: 'application/vnd.github+json', 'User-Agent': USER_AGENT };

/** "v1.2.3" / "1.2.3-beta.1" → comparable parts; null when it is not a version. */
function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v || '').trim());
  return m ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || null } : null;
}

/** Negative when a is older than b, positive when newer, 0 when equal; null when either is not a version. */
function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] - y.nums[i];
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  // Semantic versioning: the dot-separated identifiers in turn, numbers by value (dev.10 after dev.2) and before words.
  const p = x.pre.split('.');
  const q = y.pre.split('.');
  for (let i = 0; i < Math.min(p.length, q.length); i++) {
    if (p[i] === q[i]) continue;
    const pn = /^\d+$/.test(p[i]);
    const qn = /^\d+$/.test(q[i]);
    if (pn && qn) return Number(p[i]) - Number(q[i]) || (p[i] < q[i] ? -1 : 1);
    if (pn !== qn) return pn ? -1 : 1;
    return p[i] < q[i] ? -1 : 1;
  }
  return p.length - q.length;
}

/** A development build: its version's prerelease part starts with "dev" (0.16.7-dev.2). */
function isDevVersion(v) {
  const x = parseVersion(v);
  return !!(x && x.pre && /^dev(?:[.-]|$)/.test(x.pre));
}

/**
 * What one release offers over `current` from `repo`, or null. The installer must be the release's own Setup file for
 * that version, with a SHA-256 digest, from that repository's releases: its public download URL or, `api` (a private
 * repository), its API asset URL.
 * @returns {{ version: string, url: string, size: number, sha256: string, page: string, api: boolean } | null}
 */
function offerOf(release, current, repo, api) {
  if (!release || release.draft) return null;
  const version = String(release.tag_name || '').replace(/^v/, '');
  const newer = compareVersions(version, current);
  if (newer === null || newer <= 0) return null;
  const name = `Harness-Team-Setup-${version}.exe`;
  const asset = (Array.isArray(release.assets) ? release.assets : []).find((a) => a && a.name === name);
  if (!asset) return null;
  const url = String((api ? asset.url : asset.browser_download_url) || '');
  const digest = /^sha256:([0-9a-f]{64})$/i.exec(String(asset.digest || ''));
  const size = Number(asset.size);
  const prefix = api ? `https://api.github.com/repos/${repo}/releases/assets/` : `https://github.com/${repo}/releases/download/`;
  if (!url.startsWith(prefix) || !digest || !(size > 0 && size <= MAX_INSTALLER_BYTES)) return null;
  const page = String(release.html_url || '');
  return { version, url, size, sha256: digest[1].toLowerCase(), page: page.startsWith(`https://github.com/${repo}/`) ? page : `https://github.com/${repo}/releases`, api };
}

/** The update a "latest release" answer of the public repository offers over `current` (never a prerelease), or null. */
function pickUpdate(release, current) {
  if (!release || release.prerelease) return null;
  return offerOf(release, current, REPO, false);
}

/** The newest update a release list of the development repository offers over `current` (prereleases too), or null. */
function pickDevUpdate(releases, current) {
  let best = null;
  for (const r of Array.isArray(releases) ? releases : []) {
    const o = offerOf(r, current, DEV_REPO, true);
    if (o && (!best || compareVersions(o.version, best.version) > 0)) best = o;
  }
  return best;
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (c) => h.update(c))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * The update state machine of the shell. `fetch` is the shell's (Electron's net.fetch: system proxy settings apply).
 * A development build also needs `token` (the GitHub sign-in of this computer, or null) and `redirectOf` (the location
 * a request answers with a redirect, not followed: the private installer is served from another host, which must not
 * get the sign-in).
 * States: idle → checking → idle | available → downloading → ready, or error (with the step that failed).
 */
function createUpdater({ currentVersion, dir, fetch, log, onState, token, redirectOf }) {
  const dev = isDevVersion(currentVersion);
  async function signIn() {
    const t = token ? await token() : null;
    if (!t) throw new Error('No GitHub sign-in on this computer');
    return `Bearer ${t}`;
  }
  /** The newest release's offer; `none` when the public repository has no release yet. */
  async function latest() {
    if (!dev) {
      const res = await fetch(LATEST_URL, { headers: API_HEADERS });
      if (res.status === 404) return { none: true, found: null };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { none: false, found: pickUpdate(await res.json(), currentVersion) };
    }
    const res = await fetch(DEV_RELEASES_URL, { headers: { ...API_HEADERS, Authorization: await signIn() } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { none: false, found: pickDevUpdate(await res.json(), currentVersion) };
  }
  /** Where the installer is downloaded from: a private one's API URL answers with a short-lived link elsewhere. */
  async function source(o) {
    if (!o.api) return o.url;
    if (!redirectOf) throw new Error('no download location');
    const to = String((await redirectOf(o.url, { Accept: 'application/octet-stream', 'User-Agent': USER_AGENT, Authorization: await signIn() })) || '');
    if (!to.startsWith('https://')) throw new Error('unexpected download location');
    return to;
  }
  /** @type {{ state: string, version?: string, percent?: number, error?: string, step?: string }} */
  let st = { state: 'idle' };
  /** @type {ReturnType<typeof pickUpdate>} */
  let offer = null;
  let file = null;
  let checking = null;
  let downloading = null;
  const set = (next) => {
    st = next;
    onState({ ...st });
  };

  /**
   * Reads the latest release. While an installer is downloaded and waits for the restart (ready), the check still
   * runs, without leaving that state: a newer release than the downloaded one replaces it (available again, the old
   * file is dropped by the next download); otherwise the downloaded one stays. A running download is left alone.
   */
  async function check() {
    if (checking) return checking;
    if (st.state === 'downloading') return { update: offer };
    checking = (async () => {
      const before = st;
      const ready = before.state === 'ready';
      if (!ready) set({ state: 'checking' });
      try {
        const { none, found } = await latest();
        // No release published yet.
        if (none && !ready) {
          offer = null;
          set({ state: 'idle' });
          return { update: null };
        }
        if (none) throw new Error('HTTP 404');
        if (ready) {
          // The downloaded installer stays unless the release is newer than it.
          if (!found || !offer || !(compareVersions(found.version, offer.version) > 0)) return { update: offer };
          log(`[update] ${found.version} replaces the downloaded ${offer.version}`);
          file = null;
        }
        offer = found;
        set(offer ? { state: 'available', version: offer.version } : { state: 'idle' });
        return { update: offer };
      } catch (e) {
        log(`[update] check failed: ${e && e.message}`);
        set(before.state === 'available' || ready ? before : { state: 'idle' });
        return { update: offer, error: String((e && e.message) || e) };
      } finally {
        checking = null;
      }
    })();
    return checking;
  }

  async function download() {
    if (downloading) return downloading;
    if (!offer) return false;
    const o = offer;
    downloading = (async () => {
      const target = path.join(dir, `Harness-Team-Setup-${o.version}.exe`);
      const part = `${target}.part`;
      set({ state: 'downloading', version: o.version, percent: 0 });
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });
        const res = await fetch(await source(o), { headers: { 'User-Agent': USER_AGENT } });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const h = crypto.createHash('sha256');
        const out = fs.createWriteStream(part);
        // A write that fails (disk full, no access) ends the download, never the app: the stream closes itself.
        let writeError = null;
        out.on('error', (e) => {
          writeError = e;
        });
        const settled = (event) => new Promise((r) => {
          out.once(event, r);
          out.once('close', r);
        });
        let got = 0;
        let shown = 0;
        try {
          for await (const chunk of res.body) {
            if (writeError) throw writeError;
            got += chunk.length;
            if (got > o.size) throw new Error('larger than listed');
            h.update(chunk);
            if (!out.write(chunk)) await settled('drain');
            const pct = Math.floor((got / o.size) * 100);
            if (pct !== shown) {
              shown = pct;
              set({ state: 'downloading', version: o.version, percent: pct });
            }
          }
        } finally {
          if (!out.closed) {
            const closed = settled('close');
            out.end();
            await closed;
          }
        }
        if (writeError) throw writeError;
        if (got !== o.size) throw new Error('incomplete download');
        if (h.digest('hex') !== o.sha256) throw new Error('SHA-256 mismatch');
        fs.renameSync(part, target);
        file = target;
        log(`[update] ${o.version} downloaded and verified`);
        set({ state: 'ready', version: o.version });
        return true;
      } catch (e) {
        log(`[update] download failed: ${e && e.message}`);
        try {
          fs.rmSync(part, { force: true });
        } catch {
          // Left for the next download, which empties the folder first.
        }
        set({ state: 'error', step: 'download', version: o.version, error: String((e && e.message) || e) });
        return false;
      } finally {
        downloading = null;
      }
    })();
    return downloading;
  }

  /** The verified installer to run at quit, checked again now; null (state error) when it changed or is gone. */
  async function installer() {
    if (st.state !== 'ready' || !file || !offer) return null;
    try {
      if ((await sha256File(file)) === offer.sha256) return file;
      throw new Error('SHA-256 mismatch');
    } catch (e) {
      log(`[update] installer check failed: ${e && e.message}`);
      file = null;
      set({ state: 'error', step: 'download', version: offer.version, error: String((e && e.message) || e) });
      return null;
    }
  }

  return { check, download, installer, state: () => ({ ...st }), offer: () => offer };
}

/**
 * Runs the NSIS installer silently, detached, as the app exits: it replaces the installed app and starts it again
 * (the same arguments electron-builder's own updater passes).
 */
function launchInstaller(file) {
  const child = spawn(file, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}

module.exports = { compareVersions, isDevVersion, pickUpdate, pickDevUpdate, createUpdater, launchInstaller, sha256File, LATEST_URL, DOWNLOAD_PREFIX, DEV_RELEASES_URL, DEV_ASSET_PREFIX };
