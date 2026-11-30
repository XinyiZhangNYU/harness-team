'use strict';
// Limits for the pages the desktop shell shows: the local UI, and another computer's UI (Remote → Computers) in a
// window of its own. Neither gets browser permissions it does not use; a computer's window stays on that computer's
// page and opens nothing by itself. The microphone (voice input) is a separate gate: see `allowOnly`'s `mic`.

/** What the local UI uses: copying to the clipboard, notifications (permission requests), full screen. */
const LOCAL_PERMISSIONS = new Set(['clipboard-sanitized-write', 'notifications', 'fullscreen']);
/** Another computer's UI: copying and full screen only (no notifications, camera, reading the clipboard…). */
const COMPUTER_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen']);

/**
 * The microphone for voice input (docs/VOICE_INPUT_DESIGN.md §7). `ask` runs when a page asks for it and decides (the
 * user's one-time consent, kept by the shell); `granted` answers the browser's checks once given.
 * @typedef {{ ask: () => Promise<boolean>, granted: () => boolean }} MicGate
 */

/** A request for the microphone alone (never the camera or the screen). */
function audioOnly(details) {
  const types = details && Array.isArray(details.mediaTypes) ? details.mediaTypes : [];
  return types.length > 0 && types.every((t) => t === 'audio');
}

/**
 * Grants a session only the permissions listed, when asked and when checked. With `mic`, a request for the microphone
 * alone goes to `mic.ask`; anything else under "media" (camera, screen) is refused as before.
 * @param {Electron.Session} ses
 * @param {Set<string>} allowed
 * @param {MicGate | null} [mic]
 */
function allowOnly(ses, allowed, mic = null) {
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    if (permission === 'media' && mic && audioOnly(details)) {
      Promise.resolve()
        .then(() => mic.ask())
        .then(
          (ok) => callback(ok === true),
          () => callback(false),
        );
      return;
    }
    callback(allowed.has(permission));
  });
  ses.setPermissionCheckHandler((_wc, permission, _origin, details) => {
    if (permission === 'media' && mic) return !!details && details.mediaType === 'audio' && mic.granted() === true;
    return allowed.has(permission);
  });
}

/** @param {unknown} url @param {string} origin */
function onOrigin(url, origin) {
  return typeof url === 'string' && url.startsWith(origin + '/');
}

/**
 * A computer's window: links ask first (`askOpen`), and nothing leaves that computer's page by itself: not a
 * navigation, not a redirect the server answers a same-origin address with, not a frame.
 * @param {Electron.WebContents} wc
 * @param {string} pageOrigin
 * @param {(url: string) => void} askOpen
 */
function guardComputerPage(wc, pageOrigin, askOpen) {
  wc.setWindowOpenHandler(({ url }) => {
    askOpen(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (onOrigin(url, pageOrigin)) return;
    e.preventDefault();
    askOpen(url);
  });
  wc.on('will-redirect', (e, legacyUrl) => {
    const url = /** @type {{ url?: string }} */ (e).url ?? legacyUrl;
    if (onOrigin(url, pageOrigin)) return;
    e.preventDefault();
  });
  wc.on('will-frame-navigate', (e) => {
    const d = /** @type {{ url: string, isMainFrame: boolean }} */ (/** @type {unknown} */ (e));
    // The main frame is will-navigate's; a frame of the page's own (or an empty one) may load.
    if (d.isMainFrame || onOrigin(d.url, pageOrigin) || /^about:(blank|srcdoc)$/.test(d.url)) return;
    e.preventDefault();
  });
}

/**
 * The computers this one connects to, from Core (`GET /api/remote`): a computer's page opens in a window of its own
 * only for one of them, so a link in a message that looks like one does not. Its name titles that window.
 * @param {unknown} state
 * @param {string | null} id
 * @returns {{ name: string } | null}
 */
function pairedComputer(state, id) {
  const list = state && typeof state === 'object' ? /** @type {{ computers?: unknown }} */ (state).computers : null;
  if (!id || !Array.isArray(list)) return null;
  const c = list.find((c) => c && typeof c === 'object' && /** @type {{ desktopId?: unknown }} */ (c).desktopId === id);
  if (!c) return null;
  const name = /** @type {{ name?: unknown }} */ (c).name;
  return { name: typeof name === 'string' ? name.trim().slice(0, 200) : '' };
}

module.exports = { LOCAL_PERMISSIONS, COMPUTER_PERMISSIONS, allowOnly, audioOnly, guardComputerPage, pairedComputer };
