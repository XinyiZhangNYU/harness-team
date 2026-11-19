'use strict';
// Limits for the pages the desktop shell shows: the local UI, and another computer's UI (Remote → Computers) in a
// window of its own. Neither gets browser permissions it does not use; a computer's window stays on that computer's
// page and opens nothing by itself.

/** What the local UI uses: copying to the clipboard, notifications (permission requests), full screen. */
const LOCAL_PERMISSIONS = new Set(['clipboard-sanitized-write', 'notifications', 'fullscreen']);
/** Another computer's UI: copying and full screen only (no notifications, camera, microphone, reading the clipboard…). */
const COMPUTER_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen']);

/**
 * Grants a session only the permissions listed, when asked and when checked.
 * @param {Electron.Session} ses
 * @param {Set<string>} allowed
 */
function allowOnly(ses, allowed) {
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));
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

module.exports = { LOCAL_PERMISSIONS, COMPUTER_PERMISSIONS, allowOnly, guardComputerPage, pairedComputer };
