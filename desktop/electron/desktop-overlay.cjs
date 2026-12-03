'use strict';
// The desktop control overlay (#26123), shown while members operate this computer: a frame in the app's accent color
// around every display and, at the top of each, "Harness Team is using your computer · Esc to stop" (a click on it
// stops too). Click-through, never takes the focus, and left out of screenshots (the user's and the members'), like the
// one Codex shows.
const path = require('node:path');
const { BrowserWindow, ipcMain, screen } = require('electron');

/**
 * @param {{
 *   text: () => { what: string, key: string },
 *   colors: () => { accent: string, accentText: string },
 *   onStop: () => void,
 * }} opts
 */
function createDesktopOverlay(opts) {
  /** @type {Map<number, BrowserWindow>} display id → its window */
  const wins = new Map();
  let shown = false;
  let listening = false;
  const payload = () => ({ ...opts.colors(), ...opts.text() });
  const ours = (sender) => [...wins.values()].find((w) => !w.isDestroyed() && w.webContents === sender) ?? null;

  const build = () => {
    for (const d of screen.getAllDisplays()) {
      if (wins.has(d.id)) continue;
      const w = new BrowserWindow({
        ...d.bounds,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        focusable: false,
        skipTaskbar: true,
        hasShadow: false,
        show: false,
        title: 'Harness Team',
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(__dirname, 'desktop-overlay-preload.cjs') },
      });
      w.setAlwaysOnTop(true, 'screen-saver');
      w.setIgnoreMouseEvents(true, { forward: true });
      // Windows: excluded from capture (WDA_EXCLUDEFROMCAPTURE), so no screenshot shows the frame or the text.
      w.setContentProtection(true);
      // Placed again once created: a display with another scale factor than the primary one.
      w.setBounds(d.bounds);
      w.webContents.on('did-finish-load', () => {
        if (w.isDestroyed()) return;
        w.webContents.send('overlay:update', payload());
        if (shown) w.showInactive();
      });
      void w.loadFile(path.join(__dirname, 'desktop-overlay.html'));
      wins.set(d.id, w);
    }
  };
  const destroyAll = () => {
    for (const w of wins.values()) if (!w.isDestroyed()) w.destroy();
    wins.clear();
  };
  const rebuild = () => {
    if (!shown) return;
    destroyAll();
    build();
  };

  // The pointer over the text makes it clickable; elsewhere clicks go through to the windows below.
  ipcMain.removeAllListeners('overlay:interactive');
  ipcMain.on('overlay:interactive', (event, on) => {
    const w = ours(event.sender);
    if (w) w.setIgnoreMouseEvents(!on, { forward: true });
  });
  ipcMain.removeAllListeners('overlay:stop');
  ipcMain.on('overlay:stop', (event) => {
    if (ours(event.sender)) opts.onStop();
  });

  return {
    show() {
      if (shown) return;
      shown = true;
      if (!listening) {
        listening = true;
        screen.on('display-added', rebuild);
        screen.on('display-removed', rebuild);
        screen.on('display-metrics-changed', rebuild);
      }
      build();
      for (const w of wins.values()) if (!w.isDestroyed() && !w.webContents.isLoading()) w.showInactive();
    },
    hide() {
      if (!shown) return;
      shown = false;
      destroyAll();
    },
    /** The accent color or the language changed. */
    update() {
      for (const w of wins.values()) if (!w.isDestroyed()) w.webContents.send('overlay:update', payload());
    },
  };
}

module.exports = { createDesktopOverlay };
