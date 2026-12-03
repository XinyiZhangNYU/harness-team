'use strict';
// Harness Team desktop shell (Electron, Windows-first evaluation build).
//
// The shell only hosts the existing local UI: it starts the unchanged Core (server/src/main.ts) in an Electron
// utility process, waits for its "ready" message, and shows the loopback page in a window. The page gets no Node access
// and no credentials; its only additions over the browser are the native folder picker, opening / showing attached
// files (preload.cjs, attachment-open.cjs) and the application menu (menu.cjs; on Windows the page draws the title
// bar with its ☰ button). Claude Code / Codex
// keep using the user's own installed CLIs and logins exactly as in the localhost mode (which keeps working without
// this shell).

const { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, net, powerMonitor, powerSaveBlocker, safeStorage, screen, shell, Tray, utilityProcess } = require('electron');

/**
 * Stops desktop control (#25930, #26123): Esc, taken only while members operate this computer (their turns, also between
 * steps), so the key stays free otherwise; meanwhile it reaches no other app, as in Claude's and Codex's computer use.
 * Members send Esc in the background, which no shortcut sees; Core refuses it in the foreground.
 */
const DESKTOP_STOP_KEY = 'Escape';
let desktopStopTarget = null;
/** Whether Esc is ours while desktop control is under way (another app may hold it as its own shortcut). */
let desktopStopKeyHeld = false;
/** The overlay shown meanwhile (desktop-overlay.cjs), made once the app is ready. */
let desktopOverlay = null;
function stopDesktopControl() {
  if (desktopStopTarget?.pid) desktopStopTarget.postMessage({ type: 'desktop-stop' });
}
function desktopStopKey(child, on) {
  if (on && !desktopStopTarget) {
    desktopStopTarget = child;
    try {
      desktopStopKeyHeld = globalShortcut.register(DESKTOP_STOP_KEY, stopDesktopControl);
    } catch {
      desktopStopKeyHeld = false;
    }
    // Esc taken by another app: the overlay offers its click only (#26405).
    desktopOverlay?.show();
  } else if (!on && desktopStopTarget === child) {
    desktopStopTarget = null;
    try {
      if (desktopStopKeyHeld) globalShortcut.unregister(DESKTOP_STOP_KEY);
    } catch {
      // already gone
    }
    desktopStopKeyHeld = false;
    desktopOverlay?.hide();
  }
}
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { recordSystemEnd } = require('../../shared/system-end.ts');
const { attachmentPath, localFilePath, mayOpenDirectly } = require('./attachment-open.cjs');
const { COMPUTER_PERMISSIONS, LOCAL_PERMISSIONS, allowOnly, guardComputerPage, pairedComputer } = require('./remote-window.cjs');
const { editorArgs, findEditors, looksLikeText } = require('./editors.cjs');
const { readState, restoreBounds, writeState } = require('./window-state.cjs');
const { keepAwakeWanted, readPrefs, writePrefs } = require('./prefs.cjs');
const { REMOVED_NOTE, loginEnabled, openAtLoginAtStart } = require('./login-item.cjs');
const { createUpdater, launchInstaller } = require('./updater.cjs');
const { createEmbeddedBrowser } = require('./embedded-browser.cjs');
const { createDesktopOverlay } = require('./desktop-overlay.cjs');
/** Updates from the private repository of development builds (github-signin.cjs); a build without that file updates
 *  from public releases only. */
const devSignIn = (() => {
  try {
    return require('./github-signin.cjs');
  } catch {
    return null;
  }
})();
const { PAGE_COMMANDS, REPO_URL, secondLaunchNotice, cleanMenuState, diagnosticsText, emptyMenuState, isSettingsKey, menuTemplate, osLabel } = require('./menu.cjs');

const PREFERRED_PORT = 4317;
/** The relay installed builds use for remote access (HT_REMOTE_RELAY overrides it; development runs use none unless set). */
const DEFAULT_REMOTE_RELAY = 'wss://harness-team.com';
const SHUTDOWN_TIMEOUT_MS = 15_000;
const ATTENTION_POLL_MS = 3_000;
/** In-app updates: the installed Windows app only (the installer is the NSIS Setup of each release). */
const UPDATES = process.platform === 'win32' && app.isPackaged;
const UPDATE_FIRST_CHECK_MS = 30_000;
const UPDATE_CHECK_EVERY_MS = 6 * 60 * 60_000;
/** Settings → open at login: the installed app only (a development run would register the bare Electron binary). */
const LOGIN_ITEM = app.isPackaged && (process.platform === 'win32' || process.platform === 'darwin');
/** Windows: the page draws the window's title bar (☰ menu); preload.cjs gives the page the same height. */
const CUSTOM_TITLE_BAR = process.platform === 'win32';
const TITLE_BAR_HEIGHT = 36;
/** Settings → close to the tray: Windows / Linux (on macOS closing the window already keeps the app running). */
const CLOSE_TO_TRAY = process.platform !== 'darwin';
/** Narrower than this the composer and the header no longer fit (the page itself handles phone widths). With a height
 * too: on Linux (X11) a minimum size with either side 0 is not set at all. */
const MIN_WIDTH = 360;
const MIN_HEIGHT = 320;

/**
 * Linux: whether the desktop shows tray icons, i.e. a StatusNotifierItem host is on the session bus (plain GNOME has
 * none). Asked with gdbus; when it cannot be asked the answer is yes, as before.
 */
function linuxTrayHost() {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(
        'gdbus',
        ['call', '--session', '--dest', 'org.freedesktop.DBus', '--object-path', '/org/freedesktop/DBus', '--method', 'org.freedesktop.DBus.NameHasOwner', 'org.kde.StatusNotifierWatcher'],
        { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
      );
    } catch {
      return resolve(true);
    }
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => resolve(true));
    child.on('close', (code) => resolve(code === 0 && /\(false,?\)/.test(out) ? false : true));
  });
}
/** Right-click on a cited file: "Copy Contents" is offered for text files up to this size. */
const COPY_TEXT_MAX = 1024 * 1024;
/** "Attach to Message": the attachment limit for files (shared/protocol.ts ATTACHMENT_LIMITS.fileBytes). */
const ATTACH_MAX = 20 * 1024 * 1024;

/** Same folder, as the platform's default file system compares names. */
const samePath = (a, b) => (process.platform === 'win32' || process.platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b);
const DATA_DIR = process.env.HT_DATA_DIR || path.join(app.getPath('userData'), 'data');
const REMOTE_RELAY = (process.env.HT_REMOTE_RELAY || (app.isPackaged ? DEFAULT_REMOTE_RELAY : '')).trim().replace(/\/+$/, '');
/** Origin of the page that shows another computer (the server's HT_REMOTE_APP, by default the relay's own site). */
const REMOTE_APP_ORIGIN = (() => {
  if (!REMOTE_RELAY) return null;
  try {
    return new URL(process.env.HT_REMOTE_APP || `${REMOTE_RELAY.replace(/^ws/, 'http')}/`).origin;
  } catch {
    return null;
  }
})();

/** shared/remote-client.ts computerLabel / computerOrigin (kept in step). */
function computerLabel(desktopId) {
  const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
  let out = '';
  let value = 0;
  let bits = 0;
  for (const byte of Buffer.from(desktopId, 'utf8')) {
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
function computerOrigin(siteUrl, desktopId) {
  const u = new URL(siteUrl);
  return /^(\d{1,3}\.){3}\d{1,3}$|^\[/.test(u.hostname) ? u.origin : `${u.protocol}//${computerLabel(desktopId)}.${u.host}`;
}

// One window at a time. A second launch focuses the running window; one that asked for another data folder is also
// told that it was not opened (macOS `open` without -n reuses the running app and starts no second process at all).
if (!app.requestSingleInstanceLock({ dataDir: path.resolve(DATA_DIR) })) {
  app.quit();
} else {
  app.setAppUserModelId('dev.harness-team.desktop');
  main();
}

function main() {
  /** @type {Electron.UtilityProcess | null} */
  let core = null;
  /** @type {{ url: string, launchUrl: string, dataDir: string } | null} */
  let info = null;
  /** @type {BrowserWindow | null} */
  let win = null;
  const embeddedBrowser = process.platform === 'win32' ? createEmbeddedBrowser({
    dataDir: DATA_DIR, window: () => win, coreUrl: () => info?.url,
    initialBlockPrivate: true,
    notify: (channel, data) => { if (win && !win.isDestroyed()) win.webContents.send(channel, data); },
  }) : null;
  let quitting = false;
  let coreExited = false;
  const systemTheme = () => nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  const notifySystemTheme = () => {
    if (!coreExited && core?.pid) core.postMessage({ type: 'host-system-theme', theme: systemTheme() });
  };
  nativeTheme.on('updated', notifySystemTheme);
  /** The quit question being asked, if any: a second Cmd+Q / close joins it instead of opening another. */
  let confirming = null;
  /** @type {AbortController | null} closes that question's dialog. */
  let questionAbort = null;
  /** The system is logging out, restarting or shutting down. */
  let systemEnding = false;
  let windowsEndQueryAt = null;
  /** Reads Core's attention counts every ATTENTION_POLL_MS while the window exists. */
  let attentionTimer = null;
  let polling = false;
  /** powerSaveBlocker id while members work (and the user turned keep-awake on), else null. */
  let keepAwakeId = null;
  /** The shell's own settings; read once the app is ready (userData). */
  let prefs = null;
  /** @type {Tray | null} the notification-area icon, there while "close to the tray" is on. */
  let tray = null;
  let prefsFile = null;
  /** Core's last /api/attention counts, so a changed setting takes effect at once. */
  let lastAttention = null;
  let lastApprovals = 0;
  /** A device was asking to pair at the last poll (a new request brings the window up). */
  let lastPairingRequest = false;
  /** @type {Electron.NativeImage | null} */
  let overlayDot = null;
  /** What the application menu lists, as the page last reported it. */
  let menuState = emptyMenuState();
  /** A downloaded, verified installer to run as the app exits (set by "Restart to update"). */
  let installOnQuit = null;
  let updateTimer = null;
  let firstUpdateTimer = null;

  const dataDir = DATA_DIR;
  // With HT_DATA_DIR (a separate instance's data), its logs stay with that data instead of joining the default ones.
  const logDir = process.env.HT_DATA_DIR ? path.join(dataDir, 'logs') : path.join(app.getPath('userData'), 'logs');
  const log = openLog(logDir);

  // Dialog language: the page's language (Settings → Language) when the window is up, remembered for the next start;
  // before that, the last one seen, else the system's.
  const langFile = path.join(app.getPath('userData'), 'ui-lang');
  let uiLang = null;
  try {
    const saved = fs.readFileSync(langFile, 'utf8').trim();
    if (saved === 'zh' || saved === 'en') uiLang = saved;
  } catch {
    // not saved yet
  }
  const lang = () => uiLang || (/^zh/i.test(app.getLocale()) ? 'zh' : 'en');
  const tr = (zh, en) => (lang() === 'zh' ? zh : en);
  /** The page's accent color (#rrggbb, and the text on it) for the desktop control overlay; the default palette's before. */
  let accentColors = null;
  desktopOverlay = createDesktopOverlay({
    text: () => ({ what: tr('Harness Team 正在使用你的电脑', 'Harness Team is using your computer'), key: desktopStopKeyHeld ? tr('Esc 停止', 'Esc to stop') : tr('停止', 'Stop') }),
    colors: () => accentColors ?? (nativeTheme.shouldUseDarkColors ? { accent: '#7c74ff', accentText: '#111113' } : { accent: '#4f46e5', accentText: '#ffffff' }),
    onStop: stopDesktopControl,
  });

  const updater = UPDATES
    ? createUpdater({
        currentVersion: app.getVersion(),
        dir: path.join(app.getPath('userData'), 'updates'),
        fetch: (url, init) => net.fetch(url, init),
        token: devSignIn ? () => devSignIn.githubToken() : undefined,
        redirectOf: devSignIn ? (url, headers) => devSignIn.redirectOf(net, url, headers) : undefined,
        log: (s) => log.write(s),
        onState: (s) => {
          if (win && !win.isDestroyed()) win.webContents.send('ht:update', s);
        },
      })
    : null;
  async function syncPageLang() {
    if (!win || win.isDestroyed()) return;
    try {
      const l = String(await win.webContents.executeJavaScript('document.documentElement.lang'));
      const next = /^zh/i.test(l) ? 'zh' : 'en';
      if (next !== uiLang) {
        uiLang = next;
        desktopOverlay?.update();
        fs.writeFileSync(langFile, next);
      }
    } catch {
      // page not ready: keep the current choice
    }
  }

  app.on('second-instance', (_e, _argv, _cwd, extra) => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
    const requested = extra && typeof extra.dataDir === 'string' ? extra.dataDir : null;
    const notice = secondLaunchNotice(lang(), path.resolve(dataDir), requested, samePath);
    if (notice) void dialog.showMessageBox(win, { type: 'info', ...notice });
  });

  // macOS: clicking the Dock icon brings back the window that closing only hid.
  app.on('activate', () => {
    if (!win || win.isDestroyed()) return;
    win.show();
    win.focus();
  });

  app.whenReady().then(async () => {
    // macOS ignores the window `icon`. The packaged app gets its .icns from electron-builder, but `npm run desktop`
    // runs the stock Electron.app, so set the Dock icon here.
    if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(path.join(__dirname, '..', 'icons', 'icon.png'));
    // macOS / Linux: logging out, restarting or shutting down quits without asking, since a Cancel there would hold up
    // the system; a question already open is closed. Unfinished turns are marked Interrupted at the next start, as
    // with "Quit anyway". preventDefault asks the system to wait while Core stops its harness processes.
    powerMonitor.on('shutdown', (e) => {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      onSystemEnding();
    });
    updateMenu();
    try {
      info = await startCore(PREFERRED_PORT).catch((e) => (e && e.portInUse ? startCore(0) : Promise.reject(e)));
    } catch (e) {
      dialog.showErrorBox(tr('Harness Team 无法启动', 'Harness Team could not start'), `${(e && e.message) || e}\n\n${tr('日志：', 'Log: ')}${log.file}`);
      app.exit(1);
      return;
    }
    createWindow();
  });

  /**
   * Chat member API keys: the Core (a utility process) has no safeStorage, so it asks here. Data is base64; the plain
   * key passes only through this IPC channel and is never logged.
   */
  function answerSecret(child, m) {
    const reply = (r) => child.postMessage({ type: 'secret-result', id: m.id, ...r });
    const unavailable = () => Object.assign(new Error('the system key store is not available'), { unavailable: true });
    try {
      if (typeof m.id !== 'number' || typeof m.data !== 'string') throw new Error('bad request');
      if (!safeStorage.isEncryptionAvailable()) throw unavailable();
      // Linux without a keyring (GNOME Keyring / KWallet) falls back to a fixed built-in password: not a key store.
      if (process.platform === 'linux' && ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())) throw unavailable();
      if (m.op === 'encrypt') reply({ ok: true, data: safeStorage.encryptString(m.data).toString('base64') });
      else if (m.op === 'decrypt') reply({ ok: true, data: safeStorage.decryptString(Buffer.from(m.data, 'base64')) });
      else throw new Error('bad request');
    } catch (e) {
      reply({ ok: false, error: e && e.message ? String(e.message) : 'failed', ...(e && e.unavailable ? { unavailable: true } : {}) });
    }
  }

  function startCore(port) {
    return new Promise((resolve, reject) => {
      const entry = path.join(app.getAppPath(), 'server', 'src', 'main.ts');
      const args = ['--port', String(port), '--data-dir', dataDir];
      log.write(`[shell] starting Core: ${entry} --port ${port} --data-dir ${dataDir}`);
      const child = utilityProcess.fork(entry, args, {
        stdio: 'pipe',
        serviceName: 'Harness Team Core',
        // Language of Core's startup error, which the dialog below shows.
        env: {
          ...process.env,
          ...(REMOTE_RELAY ? { HT_REMOTE_RELAY: REMOTE_RELAY } : {}),
          HT_LANG: lang(),
          HT_HOST_SYSTEM_THEME: systemTheme(),
          // The Windows installer's voice input checkbox (desktop/installer.nsh), read and removed by Core at its start.
          // Not for a separate instance's data (HT_DATA_DIR): the installer chose for the default one.
          ...(process.env.HT_DATA_DIR ? {} : { HT_VOICE_CHOICE_FILE: path.join(app.getPath('userData'), 'voice-choice') }),
        },
      });
      let stderr = '';
      let settled = false;
      const out = log.lines();
      const errLines = log.lines();
      child.stdout?.on('data', (d) => out.write(String(d)));
      child.stderr?.on('data', (d) => {
        stderr = (stderr + String(d)).slice(-4000);
        errLines.write(String(d));
      });
      child.on('message', (m) => {
        if (m && m.type === 'secret') {
          answerSecret(child, m);
          return;
        }
        if (embeddedBrowser && m?.type === 'embedded-browser-request') {
          const reply = (result) => {
            if (child.pid) child.postMessage({ type: 'embedded-browser-result', id: m.id, ...result });
          };
          void embeddedBrowser.request(m).then((value) => reply({ value }), (err) => reply({ error: err?.message || 'Browser operation failed' }));
          return;
        }
        if (m?.type === 'desktop-busy') desktopStopKey(child, !!m.busy);
        if (m?.type === 'embedded-browser-release') embeddedBrowser?.release(m.turnId);
        if (m?.type === 'embedded-browser-cancel') embeddedBrowser?.cancel(m.id);
        if (embeddedBrowser && m?.type === 'embedded-browser-remove-room') {
          void embeddedBrowser.removeRoom(m.roomId).catch((err) => log.write(`[shell] embedded browser cleanup: ${err?.message || err}`));
        }
        if (m && m.type === 'ready' && !settled) {
          settled = true;
          core = child;
          notifySystemTheme();
          resolve(m);
        }
      });
      child.on('exit', (code) => {
        if (desktopStopTarget === child) desktopStopKey(child, false);
        out.flush();
        errLines.flush();
        if (!settled) {
          settled = true;
          const err = new Error(stderr.trim().split('\n').slice(-3).join('\n') || `Core exited with code ${code}`);
          err.portInUse = /已被占用|is already in use/.test(stderr);
          reject(err);
          return;
        }
        coreExited = true;
        log.write(`[shell] Core exited with code ${code}`);
        if (!quitting) {
          dialog.showErrorBox(
            tr('Harness Team 已停止', 'Harness Team stopped'),
            tr(
              `本地服务意外退出（代码 ${code}）。正在运行的成员回合会在下次启动时标为「已中断」，不会自动重跑。\n\n日志：${log.file}`,
              `The local service exited unexpectedly (code ${code}). Member turns that were running are marked “Interrupted” at the next start and are not rerun automatically.\n\nLog: ${log.file}`,
            ),
          );
          app.exit(1);
        }
      });
    });
  }

  const windowStateFile = path.join(app.getPath('userData'), 'window-state.json');
  prefsFile = path.join(app.getPath('userData'), 'prefs.json');
  prefs = readPrefs(prefsFile);
  /** What the system's open-at-login entry does now, remembered for an installation again (login-item.cjs). */
  const rememberLogin = (on) => {
    if (on === prefs.openAtLogin) return;
    const next = { ...prefs, openAtLogin: on };
    if (writePrefs(prefsFile, next)) prefs = next;
  };
  if (LOGIN_ITEM) {
    const note = path.join(app.getPath('userData'), REMOVED_NOTE);
    const removedByUninstall = fs.existsSync(note);
    const r = openAtLoginAtStart({
      read: () => app.getLoginItemSettings(),
      set: (on) => app.setLoginItemSettings({ openAtLogin: on }),
      platform: process.platform,
      saved: prefs.openAtLogin,
      removedByUninstall,
    });
    if (r.restored) log.write('[shell] open at login: put back after installing again');
    if (r.error) log.write(`[shell] open at login: ${r.error} (tried again at the next start)`);
    if (r.record !== null) rememberLogin(r.record);
    if (removedByUninstall && r.clearNote) {
      try {
        fs.unlinkSync(note);
      } catch {
        // read again at the next start: the entry is there by then, so nothing more is done
      }
    }
  }
  /** The desktop can show the tray icon (Linux: checked at start and whenever Settings asks). */
  let trayHost = process.platform !== 'linux';
  const checkTrayHost = async () => {
    if (process.platform !== 'linux') return trayHost;
    const now = await linuxTrayHost();
    if (now !== trayHost) {
      trayHost = now;
      log.write(`[shell] tray icons: ${now ? 'shown by the desktop' : 'not shown by this desktop'}`);
      syncTray();
    }
    return trayHost;
  };
  if (process.platform === 'linux') void checkTrayHost();
  let saveStateTimer = null;
  function saveWindowState() {
    clearTimeout(saveStateTimer);
    if (!win || win.isDestroyed()) return;
    writeState(windowStateFile, win.getNormalBounds(), win.isMaximized());
  }

  /**
   * Remote → Computers opens another computer's page (`<label>.<relay site>/?c=<id>#import=…`, shared/remote-client.ts
   * computerOrigin) in a window of its own.
   */
  function isComputerPage(url) {
    if (!REMOTE_APP_ORIGIN) return false;
    try {
      const u = new URL(url);
      const id = u.searchParams.get('c');
      return !!id && u.pathname === '/' && u.origin === computerOrigin(REMOTE_APP_ORIGIN, id);
    } catch {
      return false;
    }
  }

  /**
   * Voice input's microphone (docs/VOICE_INPUT_DESIGN.md §7). Windows shows no permission prompt of its own, so the
   * first recording in a window asks here, once per page (`local`, or `computer:<id>` for another computer's window),
   * and the answer "Allow" is kept in prefs.json. This computer's window also needs its own voice component installed:
   * without it no page here gets the microphone, whatever was allowed before.
   * @param {string} key
   * @param {() => Electron.BrowserWindow | null} parent
   * @param {string | null} computerName another computer's name (its window), null for this computer's
   */
  function micGate(key, parent, computerName) {
    /** @type {Promise<boolean> | null} */
    let asking = null;
    const allowed = () => !!prefs && Array.isArray(prefs.micAllowed) && prefs.micAllowed.includes(key);
    /** This computer's window: its voice component must be ready (asked again after the question, which may take long). */
    const componentReady = async () => {
      if (computerName !== null) return true;
      try {
        const voice = await coreGet('/api/voice');
        return !!voice && voice.status === 'ready';
      } catch {
        return false;
      }
    };
    return {
      granted: allowed,
      ask: async () => {
        if (!(await componentReady())) return false;
        if (allowed()) return true;
        const w = parent();
        if (!w || w.isDestroyed()) return false;
        asking ??= dialog
          .showMessageBox(w, {
            type: 'question',
            buttons: [tr('允许', 'Allow'), tr('不允许', 'Don’t Allow')],
            defaultId: 0,
            cancelId: 1,
            message: computerName === null
              ? tr('允许 Harness Team 使用麦克风进行语音输入？', 'Allow Harness Team to use the microphone for voice input?')
              : tr(`允许「${computerName || '另一台电脑'}」的窗口使用麦克风进行语音输入？`, `Allow the window of “${computerName || 'another computer'}” to use the microphone for voice input?`),
            detail: computerName === null
              ? tr('只在你点麦克风按钮时录音。录音在这台电脑上转成文字，不上传、不保存。', 'Recording happens only when you click the microphone. It is turned into text on this computer and is not uploaded or kept.')
              : tr('只在你点麦克风按钮时录音。录音会发到那台电脑上转成文字。', 'Recording happens only when you click the microphone. The recording is sent to that computer to be turned into text.'),
          })
          .then(async (r) => {
            if (r.response !== 0) return false;
            if (prefs && !allowed()) {
              const next = { ...prefs, micAllowed: [...(prefs.micAllowed || []), key] };
              if (writePrefs(prefsFile, next)) prefs = next;
            }
            log.write(`[shell] microphone allowed for voice input: ${key}`);
            return componentReady();
          })
          .catch(() => false)
          .finally(() => {
            asking = null;
          });
        return asking;
      },
    };
  }

  const computerWindows = new Map();
  function openComputerWindow(url, name) {
    const id = new URL(url).searchParams.get('c');
    const open = computerWindows.get(id);
    if (open && !open.isDestroyed()) {
      if (open.isMinimized()) open.restore();
      open.focus();
      return;
    }
    const pageOrigin = new URL(url).origin;
    // Another computer's UI: no preload (none of this computer's desktop features), sandboxed like a browser tab.
    const w = new BrowserWindow({
      width: 1280,
      height: 840,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      title: name || 'Harness Team',
      icon: path.join(__dirname, '..', 'icons', 'icon-256.png'),
      autoHideMenuBar: true,
      // A session of its own per computer (in memory): its pages share nothing with another computer's.
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, partition: `remote-${id}` },
    });
    computerWindows.set(id, w);
    // Named after that computer, not its page's title, so the Window menu and the taskbar tell the windows apart.
    if (name) w.on('page-title-updated', (e) => e.preventDefault());
    w.on('closed', () => {
      if (computerWindows.get(id) === w) computerWindows.delete(id);
    });
    // That computer's page may not open anything on this one by itself: each link asks first (one question at a time).
    let asking = false;
    const askOpen = (u) => {
      if (asking || !/^https?:\/\//i.test(u) || u.startsWith(pageOrigin + '/')) return;
      asking = true;
      void dialog
        .showMessageBox(w, {
          type: 'question',
          buttons: [tr('打开', 'Open'), tr('取消', 'Cancel')],
          defaultId: 1,
          cancelId: 1,
          message: tr('在浏览器中打开这个链接？', 'Open this link in your browser?'),
          detail: u.length > 2000 ? `${u.slice(0, 2000)}…` : u,
        })
        .then((r) => {
          if (r.response === 0) void shell.openExternal(u);
        })
        .catch(() => {})
        .finally(() => {
          asking = false;
        });
    };
    allowOnly(w.webContents.session, COMPUTER_PERMISSIONS, micGate(`computer:${id}`, () => w, name || ''));
    guardComputerPage(w.webContents, pageOrigin, askOpen);
    void w.loadURL(url);
  }

  /** A computer's page opens in a window of its own only for a computer this one connects to; else it is a link. */
  async function openComputerIfPaired(url) {
    let state;
    try {
      state = await coreGet('/api/remote');
    } catch {
      return; // Core busy or stopping: nothing is opened (the page carries this computer's keys for that one)
    }
    const paired = pairedComputer(state, new URL(url).searchParams.get('c'));
    if (paired) openComputerWindow(url, paired.name);
    else void shell.openExternal(url);
  }

  /**
   * A chat in a window of its own (the chat's menu, or its header button): the local UI on `/?chat=<id>`, showing that
   * chat alone. One window per chat; it has the local UI's links, right-click menu and file actions (opened over it),
   * while the application menu, the title bar, the built-in browser and the app's settings stay the main window's.
   */
  const chatWindows = new Map();
  function openChatWindow(roomId) {
    const open = chatWindows.get(roomId);
    if (open && !open.isDestroyed()) {
      if (open.isMinimized()) open.restore();
      open.focus();
      return;
    }
    const origin = new URL(info.url).origin;
    const w = new BrowserWindow({
      width: 980,
      height: 820,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      title: 'Harness Team',
      icon: path.join(__dirname, '..', 'icons', 'icon-256.png'),
      show: false,
      autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(__dirname, 'preload.cjs') },
    });
    chatWindows.set(roomId, w);
    w.once('ready-to-show', () => !w.isDestroyed() && w.show());
    w.on('closed', () => {
      if (chatWindows.get(roomId) === w) chatWindows.delete(roomId);
    });
    guardLocalPage(w, origin);
    void w.loadURL(`${origin}/?chat=${encodeURIComponent(roomId)}`);
  }

  /** Links open in the user's browser, the page never leaves the local UI, and right-click gets the usual items. */
  function guardLocalPage(w, origin) {
    w.webContents.setWindowOpenHandler(({ url }) => {
      if (isComputerPage(url)) void openComputerIfPaired(url);
      else if (/^https?:\/\//i.test(url) && !url.startsWith(origin + '/')) void shell.openExternal(url);
      return { action: 'deny' };
    });
    // The UI is one page: a link in a message that points back at the server (`/api/…`) must not replace it either.
    w.webContents.on('will-navigate', (e, url) => {
      e.preventDefault();
      if (/^https?:\/\//i.test(url) && !url.startsWith(origin + '/')) void shell.openExternal(url);
    });
    // Right-click: Electron shows no menu of its own. An image gets "Copy Image", selected text "Copy", a text field the
    // usual edit items. Places with their own menu (a cited file) stop the event in the page, so it does not come here.
    w.webContents.on('context-menu', (_e, params) => {
      const wc = !w.isDestroyed() && w.webContents;
      if (!wc) return;
      const f = params.editFlags;
      /** @type {Electron.MenuItemConstructorOptions[]} */
      let items = [];
      if (params.isEditable) {
        items = [
          { label: tr('剪切', 'Cut'), enabled: f.canCut, click: () => wc.cut() },
          { label: tr('复制', 'Copy'), enabled: f.canCopy, click: () => wc.copy() },
          { label: tr('粘贴', 'Paste'), enabled: f.canPaste, click: () => wc.paste() },
          { type: 'separator' },
          { label: tr('全选', 'Select All'), enabled: f.canSelectAll, click: () => wc.selectAll() },
        ];
      } else {
        if (params.mediaType === 'image' && params.hasImageContents) {
          const src = params.srcURL;
          // Only the page's own images (attachments, avatars, previews drawn in the page).
          const own = src.startsWith(origin + '/') || src.startsWith('data:image/') || src.startsWith(`blob:${origin}/`);
          items.push({ label: tr('复制图片', 'Copy Image'), click: () => wc.copyImageAt(params.x, params.y) });
          if (own) {
            items.push({
              label: tr('保存图片…', 'Save Image…'),
              click: () => {
                // The download asks where to save (no save path is set); the attachment's own name is the default.
                const ses = wc.session;
                const onDownload = (_ev, item) => {
                  ses.removeListener('will-download', onDownload);
                  item.setSaveDialogOptions({ title: tr('保存图片', 'Save Image'), defaultPath: path.join(app.getPath('downloads'), item.getFilename() || 'image.png') });
                };
                ses.on('will-download', onDownload);
                wc.downloadURL(src);
              },
            });
            items.push({ label: tr('添加到聊天', 'Add to Chat'), click: () => wc.send('ht:command', 'attach-image', src) });
          }
        }
        if (params.selectionText.trim()) items.push({ label: tr('复制', 'Copy'), click: () => wc.copy() });
      }
      if (items.length) Menu.buildFromTemplate(items).popup({ window: w });
    });
  }

  function createWindow() {
    const origin = new URL(info.url).origin;
    const saved = restoreBounds(readState(windowStateFile), screen.getAllDisplays().map((d) => d.workArea));
    win = new BrowserWindow({
      width: saved ? saved.width : 1320,
      height: saved ? saved.height : 860,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      ...(saved ? { x: saved.x, y: saved.y } : {}),
      title: 'Harness Team',
      icon: path.join(__dirname, '..', 'icons', 'icon-256.png'),
      show: false,
      // Windows: the page draws the title bar (☰ opens the application menu); Windows still draws the window buttons
      // over its right end, in the page's colors. Elsewhere the system title bar stays.
      ...(CUSTOM_TITLE_BAR
        ? { titleBarStyle: 'hidden', titleBarOverlay: { ...startTitleBarColors(), height: TITLE_BAR_HEIGHT } }
        : { autoHideMenuBar: true }),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload: path.join(__dirname, 'preload.cjs'),
      },
    });
    if (saved && saved.maximized) win.maximize();
    win.once('ready-to-show', () => win && win.show());
    win.on('closed', () => embeddedBrowser?.setLayout(null));
    // Size and position are remembered for the next start (written shortly after the last move or resize).
    const saveSoon = () => {
      clearTimeout(saveStateTimer);
      saveStateTimer = setTimeout(saveWindowState, 500);
    };
    for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) win.on(ev, saveSoon);
    // Links in chat open in the user's browser; the window itself never leaves the local UI.
    allowOnly(win.webContents.session, LOCAL_PERMISSIONS, micGate('local', () => win, null));
    guardLocalPage(win, origin);
    // Ctrl+, opens Settings on Windows / Linux, where the menu item cannot show that shortcut (menu.cjs).
    if (process.platform !== 'darwin') {
      win.webContents.on('before-input-event', (e, input) => {
        if (!isSettingsKey(input)) return;
        e.preventDefault();
        runCommand('settings');
      });
    }
    // Native "choose folder" dialog for the member's working directory. Only the local UI's own page may ask, and it
    // only gets back the path the user picked (the dialog itself is the user's choice; nothing is read here).
    /** The local UI's window that sent it (the main one or a chat's own), for file actions and their dialogs. */
    const localWindowOf = (event) => {
      const from = event.senderFrame && event.senderFrame.url;
      if (!from || !from.startsWith(origin + '/')) return null;
      if (win && event.sender === win.webContents) return win;
      for (const w of chatWindows.values()) if (!w.isDestroyed() && event.sender === w.webContents) return w;
      return null;
    };
    ipcMain.removeHandler('ht:pick-folder');
    ipcMain.handle('ht:pick-folder', async (event, defaultPath) => {
      const owner = localWindowOf(event);
      if (!owner) return null;
      const start = typeof defaultPath === 'string' && path.isAbsolute(defaultPath) && fs.existsSync(defaultPath) ? defaultPath : undefined;
      await syncPageLang();
      const r = await dialog.showOpenDialog(owner, {
        title: tr('选择文件夹', 'Choose a folder'),
        buttonLabel: tr('选择此文件夹', 'Choose this folder'),
        defaultPath: start,
        properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
      });
      return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
    });
    // "Open" / "Show in folder" on an attached file. The page names the attachment; the path is rebuilt under the data
    // directory and must be an existing file there. Programs, scripts and pages are only shown in their folder.
    ipcMain.removeHandler('ht:attachment');
    ipcMain.handle('ht:attachment', async (event, action, ref) => {
      if (!localWindowOf(event)) return { ok: false, error: 'denied' };
      if (action !== 'open' && action !== 'reveal') return { ok: false, error: 'denied' };
      const p = attachmentPath(dataDir, ref);
      if (!p) return { ok: false, error: 'missing' };
      if (action === 'open' && mayOpenDirectly(p, false)) {
        const err = await shell.openPath(p);
        if (!err) return { ok: true, revealed: false };
        log.write(`[shell] open attachment failed: ${err}`);
      }
      shell.showItemInFolder(p);
      return { ok: true, revealed: true };
    });
    // A file or folder a member cited in its reply: same rules as attachments, for a plain local path (localFilePath).
    // A folder opens in the file manager.
    ipcMain.removeHandler('ht:local-file');
    ipcMain.handle('ht:local-file', async (event, action, raw) => {
      if (!localWindowOf(event)) return { ok: false, error: 'denied' };
      if (action !== 'open' && action !== 'reveal') return { ok: false, error: 'denied' };
      const p = localFilePath(raw);
      if (!p) return { ok: false, error: 'missing' };
      let folder = false;
      try {
        folder = fs.lstatSync(p).isDirectory();
      } catch {
        return { ok: false, error: 'missing' };
      }
      if (action === 'open' && mayOpenDirectly(p, folder)) {
        const err = await shell.openPath(p);
        if (!err) return { ok: true, revealed: false };
        log.write(`[shell] open cited file failed: ${err}`);
      }
      shell.showItemInFolder(p);
      return { ok: true, revealed: true };
    });
    const fromPage = (event) => {
      const from = event.senderFrame && event.senderFrame.url;
      return !!win && event.sender === win.webContents && !!from && from.startsWith(origin + '/');
    };
    // Right-click on a file or folder a member cited: a native menu with what Claude Code and Codex offer there. Open
    // (same rules as a click), open in an installed code editor (at the cited line) or, on Windows, another app the
    // user picks, show it in its folder, copy its path or text, save a copy, attach it to the message being written.
    // The path is checked as for ht:local-file; programs and scripts are never handed to "another app".
    ipcMain.removeHandler('ht:open-chat-window');
    ipcMain.handle('ht:open-chat-window', (event, roomId) => {
      if (!localWindowOf(event) || typeof roomId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(roomId)) return false;
      openChatWindow(roomId);
      return true;
    });
    ipcMain.removeAllListeners('ht:browser-layout');
    ipcMain.on('ht:browser-layout', (event, layout) => { if (fromPage(event)) embeddedBrowser?.setLayout(layout); });
    ipcMain.removeHandler('ht:browser-ui');
    ipcMain.handle('ht:browser-ui', (event, roomId, action, value) => {
      if (!embeddedBrowser || !fromPage(event) || typeof roomId !== 'string' || typeof action !== 'string') throw new Error('Browser is unavailable');
      return embeddedBrowser.ui(roomId, action, typeof value === 'string' ? value.slice(0, 8192) : undefined);
    });
    ipcMain.removeHandler('ht:local-file-menu');
    ipcMain.handle('ht:local-file-menu', async (event, raw, rawLine) => {
      const owner = localWindowOf(event);
      if (!owner) return { ok: false, error: 'denied' };
      const p = localFilePath(raw);
      if (!p) return { ok: false, error: 'missing' };
      let st;
      try {
        st = fs.lstatSync(p);
      } catch {
        return { ok: false, error: 'missing' };
      }
      const folder = st.isDirectory();
      const line = Number.isInteger(rawLine) && rawLine > 0 && rawLine < 1e9 ? rawLine : null;
      let text = false;
      if (!folder && st.size > 0 && st.size <= COPY_TEXT_MAX) {
        try {
          text = looksLikeText(fs.readFileSync(p));
        } catch {
          // not offered
        }
      }
      await syncPageLang();
      const direct = mayOpenDirectly(p, folder);
      const started = (child) =>
        new Promise((resolve, reject) => {
          child.once('spawn', () => {
            child.unref();
            resolve({ ok: true });
          });
          child.once('error', reject);
        });
      const openWith = [
        ...findEditors().map((e) => ({
          label: e.name,
          run: () => started(spawn(e.command, editorArgs(e, p, folder ? null : line), { detached: true, stdio: 'ignore', env: { ...process.env, ...e.env } })),
        })),
        ...(process.platform === 'win32' && !folder && direct
          ? [
              { type: 'separator' },
              {
                label: tr('其他应用…', 'Choose Another App…'),
                run: () => started(spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenWith.exe'), [p], { detached: true, stdio: 'ignore' })),
              },
            ]
          : []),
      ];
      const items = [
        {
          label: tr('打开', 'Open'),
          run: async () => {
            if (direct) {
              const err = await shell.openPath(p);
              if (!err) return { ok: true, revealed: false };
              log.write(`[shell] open cited file failed: ${err}`);
            }
            shell.showItemInFolder(p);
            return { ok: true, revealed: true };
          },
        },
        ...(openWith.length ? [{ label: tr('打开方式', 'Open With'), submenu: openWith }] : []),
        {
          label:
            process.platform === 'darwin'
              ? tr('在访达中显示', 'Show in Finder')
              : process.platform === 'win32'
                ? tr('在资源管理器中显示', 'Show in Explorer')
                : tr('在文件夹中显示', 'Show in Folder'),
          run: () => {
            shell.showItemInFolder(p);
            return { ok: true };
          },
        },
        { type: 'separator' },
        {
          label: tr('复制路径', 'Copy Path'),
          run: () => {
            clipboard.writeText(p);
            return { ok: true };
          },
        },
        ...(text
          ? [
              {
                label: tr('复制文件内容', 'Copy Contents'),
                run: async () => {
                  clipboard.writeText((await fs.promises.readFile(p, 'utf8')).replace(/^\uFEFF/, ''));
                  return { ok: true };
                },
              },
            ]
          : []),
        ...(folder
          ? []
          : [
              { type: 'separator' },
              {
                label: tr('另存为…', 'Save As…'),
                run: async () => {
                  const r = await dialog.showSaveDialog(owner, { defaultPath: path.join(app.getPath('downloads'), path.basename(p)) });
                  if (r.canceled || !r.filePath || samePath(path.resolve(r.filePath), p)) return { ok: true };
                  await fs.promises.copyFile(p, r.filePath);
                  return { ok: true };
                },
              },
              ...(st.size > 0 && st.size <= ATTACH_MAX
                ? [
                    {
                      label: tr('添加为附件', 'Attach to Message'),
                      run: async () => ({ ok: true, attach: { name: path.basename(p), data: await fs.promises.readFile(p) } }),
                    },
                  ]
                : []),
            ]),
      ];
      return new Promise((resolve) => {
        let picked = false;
        const toMenu = (list) =>
          list.map((it) => {
            if (it.type === 'separator') return it;
            if (it.submenu) return { label: it.label, submenu: toMenu(it.submenu) };
            return {
              label: it.label,
              click: () => {
                picked = true;
                Promise.resolve()
                  .then(it.run)
                  .then(resolve, (e) => {
                    log.write(`[shell] cited file menu: ${e && e.message ? e.message : e}`);
                    resolve({ ok: false, error: 'failed' });
                  });
              },
            };
          });
        // On some systems the menu reports closing before the click: a pick within half a second still counts.
        Menu.buildFromTemplate(toMenu(items)).popup({ window: owner, callback: () => setTimeout(() => !picked && resolve({ ok: true }), 500) });
      });
    });
    // The page reports what the application menu lists: its chats in sidebar order, the open one, that chat's project
    // folder and the UI language.
    ipcMain.removeAllListeners('ht:menu-state');
    ipcMain.on('ht:menu-state', (event, raw) => {
      if (!fromPage(event)) return;
      menuState = cleanMenuState(raw);
      if (menuState.lang && menuState.lang !== uiLang) {
        uiLang = menuState.lang;
        desktopOverlay?.update();
        try {
          fs.writeFileSync(langFile, uiLang);
        } catch {
          // remembered next time
        }
      }
      updateMenu();
    });
    // Windows: the ☰ button (or Alt / F10) opens the application menu below the button (page pixels → window pixels).
    // Alt+Space opens the Windows window menu while Alt is still down; the page never sees the Space, so releasing Alt
    // would open this menu on top of it. Windows reports that menu loop (WM_ENTERMENULOOP with wParam FALSE, i.e. not
    // a TrackPopupMenu menu like ours), and an Alt release during it or just after it closes is ignored.
    let systemMenuOpen = false;
    let systemMenuClosedAt = 0;
    if (process.platform === 'win32') {
      const WM_ENTERMENULOOP = 0x0211;
      const WM_EXITMENULOOP = 0x0212;
      const word = (b) => (Buffer.isBuffer(b) && b.length >= 4 ? b.readUInt32LE(0) : 0);
      win.hookWindowMessage(WM_ENTERMENULOOP, (wParam) => {
        if (!word(wParam)) systemMenuOpen = true;
      });
      win.hookWindowMessage(WM_EXITMENULOOP, (wParam) => {
        if (word(wParam) || !systemMenuOpen) return;
        systemMenuOpen = false;
        systemMenuClosedAt = Date.now();
      });
    }
    ipcMain.removeAllListeners('ht:show-menu');
    ipcMain.on('ht:show-menu', (event, x, y) => {
      if (!fromPage(event)) return;
      if (systemMenuOpen || Date.now() - systemMenuClosedAt < 400) return;
      const menu = Menu.getApplicationMenu();
      const zoom = win.webContents.getZoomFactor();
      if (menu) menu.popup({ window: win, x: Math.round((Number(x) || 0) * zoom), y: Math.round((Number(y) || 0) * zoom) });
    });
    // The desktop control overlay takes the page's accent color (theme and palette).
    ipcMain.removeAllListeners('ht:accent-colors');
    ipcMain.on('ht:accent-colors', (event, accent, accentText) => {
      if (!fromPage(event)) return;
      const hex = /^#[0-9a-f]{6}$/i;
      if (!hex.test(String(accent)) || !hex.test(String(accentText))) return;
      accentColors = { accent, accentText };
      desktopOverlay?.update();
    });
    // Windows: the window buttons take the page's title bar colors (theme and palette).
    ipcMain.removeAllListeners('ht:title-bar-colors');
    ipcMain.on('ht:title-bar-colors', (event, color, symbolColor) => {
      if (!fromPage(event) || !CUSTOM_TITLE_BAR) return;
      const hex = /^#[0-9a-f]{6}$/i;
      if (hex.test(String(color)) && hex.test(String(symbolColor))) win.setTitleBarOverlay({ color, symbolColor, height: TITLE_BAR_HEIGHT });
    });
    // Windows: the same for logging off, restarting or shutting down. While Windows asks whether it may end the
    // session, an open quit question is dismissed (as Cancel) so it never holds up the system; when the session
    // really ends, quit as above.
    win.on('query-session-end', () => {
      windowsEndQueryAt = Date.now();
      if (questionAbort) questionAbort.abort();
    });
    win.on('session-end', () => onSystemEnding());
    win.on('focus', () => win && !win.isDestroyed() && win.flashFrame(false));
    win.on('close', (e) => {
      saveWindowState();
      if (quitting) return;
      e.preventDefault();
      // macOS: closing the window keeps the app (and members' turns) running, as Mac apps do; Cmd+Q quits.
      if (process.platform === 'darwin') {
        if (win.isFullScreen()) {
          win.once('leave-full-screen', () => win && win.hide());
          win.setFullScreen(false);
        } else win.hide();
        return;
      }
      // Settings → close to the tray: the window hides and members keep working; the tray icon brings it back.
      if (tray) {
        win.hide();
        return;
      }
      void confirmAndQuit();
    });
    // Updates: the page shows the state in the title bar and asks for the download and the restart.
    // Settings → keep the computer awake while members work (off unless the user turns it on).
    ipcMain.removeHandler('ht:keep-awake-get');
    ipcMain.handle('ht:keep-awake-get', (event) => (fromPage(event) && prefs ? prefs.keepAwake : null));
    ipcMain.removeHandler('ht:keep-awake-set');
    ipcMain.handle('ht:keep-awake-set', (event, on) => {
      if (!fromPage(event) || !prefs || typeof on !== 'boolean') return null;
      const next = { ...prefs, keepAwake: on };
      if (!writePrefs(prefsFile, next)) return prefs.keepAwake;
      prefs = next;
      log.write(`[shell] keep awake while members work: ${on ? 'on' : 'off'}`);
      setKeepAwake(lastAttention ? keepAwakeWanted(prefs, lastAttention) : false);
      return prefs.keepAwake;
    });
    // Settings → remote: keep the computer awake while a paired device is connected (on unless turned off).
    ipcMain.removeHandler('ht:remote-keep-awake-get');
    ipcMain.handle('ht:remote-keep-awake-get', (event) => (fromPage(event) && prefs ? prefs.remoteKeepAwake : null));
    ipcMain.removeHandler('ht:remote-keep-awake-set');
    ipcMain.handle('ht:remote-keep-awake-set', (event, on) => {
      if (!fromPage(event) || !prefs || typeof on !== 'boolean') return null;
      const next = { ...prefs, remoteKeepAwake: on };
      if (!writePrefs(prefsFile, next)) return prefs.remoteKeepAwake;
      prefs = next;
      log.write(`[shell] keep awake while a device is connected remotely: ${on ? 'on' : 'off'}`);
      setKeepAwake(lastAttention ? keepAwakeWanted(prefs, lastAttention) : false);
      return prefs.remoteKeepAwake;
    });
    // Settings → updates: scheduled checks that download a found update (on unless turned off).
    ipcMain.removeHandler('ht:auto-update-get');
    ipcMain.handle('ht:auto-update-get', (event) => (fromPage(event) && updater && prefs ? prefs.autoUpdate : null));
    ipcMain.removeHandler('ht:auto-update-set');
    ipcMain.handle('ht:auto-update-set', (event, on) => {
      if (!fromPage(event) || !updater || !prefs || typeof on !== 'boolean') return null;
      const next = { ...prefs, autoUpdate: on };
      if (!writePrefs(prefsFile, next)) return prefs.autoUpdate;
      prefs = next;
      log.write(`[shell] automatic updates: ${on ? 'on' : 'off'}`);
      scheduleUpdates(0);
      return prefs.autoUpdate;
    });
    // Settings → close to the tray (off unless the user turns it on).
    ipcMain.removeHandler('ht:close-to-tray-get');
    // Not offered where the desktop shows no tray icons: the hidden window could only come back by launching again.
    ipcMain.handle('ht:close-to-tray-get', async (event) => (fromPage(event) && CLOSE_TO_TRAY && prefs && (await checkTrayHost()) ? prefs.closeToTray : null));
    ipcMain.removeHandler('ht:close-to-tray-set');
    ipcMain.handle('ht:close-to-tray-set', (event, on) => {
      if (!fromPage(event) || !CLOSE_TO_TRAY || !trayHost || !prefs || typeof on !== 'boolean') return null;
      const next = { ...prefs, closeToTray: on };
      if (!writePrefs(prefsFile, next)) return prefs.closeToTray;
      prefs = next;
      log.write(`[shell] close to the tray: ${on ? 'on' : 'off'}`);
      syncTray();
      return prefs.closeToTray;
    });
    // Settings → open at login: kept by the system (Windows: the user's Run key; macOS: Login Items).
    ipcMain.removeHandler('ht:open-at-login-get');
    ipcMain.handle('ht:open-at-login-get', (event) => (fromPage(event) && LOGIN_ITEM ? loginEnabled(app.getLoginItemSettings(), process.platform) : null));
    ipcMain.removeHandler('ht:open-at-login-set');
    ipcMain.handle('ht:open-at-login-set', (event, on) => {
      if (!fromPage(event) || !LOGIN_ITEM || typeof on !== 'boolean') return null;
      try {
        app.setLoginItemSettings({ openAtLogin: on });
      } catch (e) {
        log.write(`[shell] open at login failed: ${e && e.message}`);
      }
      const now = loginEnabled(app.getLoginItemSettings(), process.platform);
      log.write(`[shell] open at login: ${now ? 'on' : 'off'}`);
      rememberLogin(now);
      return now;
    });
    ipcMain.removeHandler('ht:update-get');
    ipcMain.handle('ht:update-get', (event) => (fromPage(event) && updater ? updater.state() : null));
    ipcMain.removeAllListeners('ht:update-action');
    ipcMain.on('ht:update-action', (event, action) => {
      if (!fromPage(event) || !updater) return;
      if (action === 'download') {
        if (!installOnQuit) void updater.download();
      } else if (action === 'restart') void restartToUpdate();
      else if (action === 'check') void checkUpdatesNow();
    });
    void win.loadURL(info.launchUrl);
    if (!attentionTimer) attentionTimer = setInterval(() => void pollAttention(), ATTENTION_POLL_MS);
    if (!updateTimer && !firstUpdateTimer) scheduleUpdates(UPDATE_FIRST_CHECK_MS);
  }

  function onSystemEnding() {
    if (systemEnding) return;
    if (process.platform === 'win32') {
      try {
        recordSystemEnd(DATA_DIR, windowsEndQueryAt);
      } catch (e) {
        log.write(`[shell] could not record system session end: ${e.message}`);
      }
    }
    log.write('[shell] system is logging out or shutting down');
    systemEnding = true;
    if (questionAbort) questionAbort.abort();
    void quit();
  }

  /** GET from the local Core with the launch token (never written anywhere). */
  async function coreGet(pathname) {
    const token = new URL(info.launchUrl).searchParams.get('token');
    const res = await fetch(`${info.url}${pathname}`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`${pathname}: ${res.status}`);
    return res.json();
  }

  // ---- Outside the window: keep the computer awake while members work (if turned on), show approvals waiting ----
  async function pollAttention() {
    if (quitting || polling || !info) return;
    polling = true;
    try {
      const a = await coreGet('/api/attention');
      if (quitting) return;
      lastAttention = a;
      setKeepAwake(prefs ? keepAwakeWanted(prefs, a) : false);
      showApprovals(a.approvals);
      showPairingRequest(!!a.pairingRequest);
    } catch {
      // Core busy or stopping: try again at the next tick
    } finally {
      polling = false;
    }
  }

  /**
   * Idle sleep (and App Nap) would cut members' turns off; the display may still sleep. Lid close still sleeps. Only
   * when the user turned it on in Settings, and not while every working member waits for the user's approval.
   */
  function setKeepAwake(on) {
    if (on && keepAwakeId === null) {
      keepAwakeId = powerSaveBlocker.start('prevent-app-suspension');
      log.write('[shell] members are working or a device is connected: keeping the computer awake');
    } else if (!on && keepAwakeId !== null) {
      powerSaveBlocker.stop(keepAwakeId);
      keepAwakeId = null;
      log.write('[shell] no member is working and no device is connected: the computer may sleep again');
    }
  }

  /**
   * The pairing outlives the Remote window: a device asking brings the app to the front with the window (which opens
   * Remote), also when it was hidden or minimized. Where the system keeps another app in front (Windows), the taskbar
   * button flashes instead.
   */
  function showPairingRequest(on) {
    const w = win && !win.isDestroyed() ? win : null;
    if (on && !lastPairingRequest && w && !(w.isVisible() && w.isFocused())) {
      showWindow();
      if (process.platform === 'darwin') app.focus({ steal: true });
      else if (!w.isFocused()) w.flashFrame(true);
    }
    lastPairingRequest = on;
  }

  /** Number of approvals on the Dock icon (macOS) / a dot on the taskbar button (Windows); a nudge when one arrives. */
  function showApprovals(n) {
    const w = win && !win.isDestroyed() ? win : null;
    if (process.platform === 'darwin') app.dock?.setBadge(n > 0 ? String(n) : '');
    else if (process.platform === 'win32') {
      if (w) w.setOverlayIcon(n > 0 ? approvalDot() : null, n > 0 ? tr(`${n} 个待审批`, `${n} waiting for approval`) : '');
    } else app.setBadgeCount(n);
    if (n > lastApprovals && !(w && w.isVisible() && w.isFocused())) {
      if (process.platform === 'darwin') app.dock?.bounce('informational');
      else if (w) w.flashFrame(true);
    }
    if (n === 0 && w) w.flashFrame(false);
    if (n !== lastApprovals) {
      lastApprovals = n;
      updateMenu(); // the Chat menu shows the count
    }
  }

  /** A 16×16 dot for the taskbar overlay, drawn here (BGRA, premultiplied) so no extra asset is needed. */
  function approvalDot() {
    if (overlayDot) return overlayDot;
    const size = 16;
    const buf = Buffer.alloc(size * size * 4);
    const [r, g, b] = [0xe5, 0x48, 0x4d];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const d = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2);
        const alpha = Math.max(0, Math.min(1, size / 2 - 0.5 - d + 0.5));
        const i = (y * size + x) * 4;
        buf[i] = Math.round(b * alpha);
        buf[i + 1] = Math.round(g * alpha);
        buf[i + 2] = Math.round(r * alpha);
        buf[i + 3] = Math.round(255 * alpha);
      }
    }
    overlayDot = nativeImage.createFromBitmap(buf, { width: size, height: size });
    return overlayDot;
  }

  // ---- Application menu (menu.cjs): menu bar on macOS, the title bar's ☰ on Windows ----
  function updateMenu() {
    const template = menuTemplate({ platform: process.platform, zh: lang() === 'zh', state: menuState, approvals: lastApprovals, run: runCommand, updates: !!updater });
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    syncTray();
  }

  /** The tray icon while "close to the tray" is on: click shows the window; its menu shows the window or quits. */
  function syncTray() {
    if (!CLOSE_TO_TRAY || !trayHost || !prefs || !prefs.closeToTray || quitting) {
      if (tray) {
        tray.destroy();
        tray = null;
      }
      return;
    }
    if (!tray) {
      const icon =
        process.platform === 'win32'
          ? path.join(__dirname, '..', 'icons', 'icon.ico')
          : nativeImage.createFromPath(path.join(__dirname, '..', 'icons', 'icon-256.png')).resize({ width: 32, height: 32 });
      tray = new Tray(icon);
      tray.on('click', showWindow);
    }
    tray.setToolTip(lastApprovals > 0 ? `Harness Team · ${tr(`${lastApprovals} 个待审批`, `${lastApprovals} waiting for approval`)}` : 'Harness Team');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: tr('打开 Harness Team', 'Open Harness Team'), click: showWindow },
        { type: 'separator' },
        { label: tr('退出', 'Quit'), click: () => void confirmAndQuit() },
      ]),
    );
  }

  function showWindow() {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  }

  function runCommand(id, arg) {
    if (PAGE_COMMANDS.has(id)) {
      if (!win || win.isDestroyed()) return;
      if (!win.isVisible()) win.show();
      win.focus();
      win.webContents.send('ht:command', id, arg ?? null);
      return;
    }
    if (id === 'open-folder') void openFolder(menuState.folder);
    else if (id === 'open-logs') void openFolder(logDir);
    else if (id === 'open-data') void openFolder(dataDir);
    else if (id === 'releases') void shell.openExternal(`${REPO_URL}/releases`);
    else if (id === 'issues') void shell.openExternal(`${REPO_URL}/issues`);
    else if (id === 'about') void showAbout();
    else if (id === 'check-updates') void checkUpdatesNow();
    else if (id === 'diagnostics') void copyDiagnostics();
    else if (id === 'quit') void confirmAndQuit();
  }

  // noLink: Windows would otherwise draw buttons it doesn't recognize ("好", "Quit anyway") as "→" command links.
  function message(opts) {
    const o = { noLink: true, ...opts };
    return win && !win.isDestroyed() ? dialog.showMessageBox(win, o) : dialog.showMessageBox(o);
  }

  async function openFolder(dir) {
    let ok = false;
    try {
      ok = !!dir && fs.statSync(dir).isDirectory();
    } catch {
      // missing
    }
    if (!ok) {
      await message({ type: 'warning', buttons: [tr('好', 'OK')], message: tr('找不到这个文件夹', 'This folder was not found'), detail: String(dir || '') });
      return;
    }
    // On macOS a folder with an extension may be a package (an .app, .prefpane, .pkg…), which opening would launch or
    // install: it is selected in Finder instead. Judged by where a link leads, not by the link's own name.
    let real = path.resolve(dir);
    try {
      real = fs.realpathSync(dir);
    } catch {
      // judged by the name given
    }
    if (!mayOpenDirectly(real, true)) {
      shell.showItemInFolder(path.resolve(dir));
      return;
    }
    const err = await shell.openPath(dir);
    if (err) log.write(`[shell] open folder failed: ${err}`);
  }

  /** Help › Check for Updates: says what it found; a found update can be downloaded right away. */
  async function checkUpdatesNow() {
    if (!updater || installOnQuit) return;
    await syncPageLang();
    const r = await updater.check();
    if (r.error && !r.update) {
      await message({ type: 'warning', buttons: [tr('好', 'OK')], title: tr('检查更新', 'Check for Updates'), message: tr('无法检查更新', 'Could not check for updates'), detail: r.error });
      return;
    }
    if (!r.update) {
      await message({ type: 'info', buttons: [tr('好', 'OK')], title: tr('检查更新', 'Check for Updates'), message: tr(`Harness Team ${app.getVersion()} 已是最新版本`, `Harness Team ${app.getVersion()} is up to date`) });
      return;
    }
    const s = updater.state();
    if (s.state === 'downloading') {
      await message({ type: 'info', buttons: [tr('好', 'OK')], title: tr('检查更新', 'Check for Updates'), message: tr(`正在下载 Harness Team ${s.version}`, `Downloading Harness Team ${s.version}`) });
      return;
    }
    if (s.state === 'ready') {
      const a = await message({
        type: 'info',
        buttons: [tr('重启以更新', 'Restart to Update'), tr('稍后', 'Later')],
        defaultId: 0,
        cancelId: 1,
        title: tr('检查更新', 'Check for Updates'),
        message: tr(`Harness Team ${s.version} 已下载（当前 ${app.getVersion()}）`, `Harness Team ${s.version} is downloaded (you have ${app.getVersion()})`),
      });
      if (a.response === 0) void restartToUpdate();
      return;
    }
    if (installOnQuit) return;
    const a = await message({
      type: 'info',
      buttons: [tr('下载', 'Download'), tr('稍后', 'Later'), tr('查看说明', 'Release Notes')],
      defaultId: 0,
      cancelId: 1,
      title: tr('检查更新', 'Check for Updates'),
      message: tr(`Harness Team ${r.update.version} 可用（当前 ${app.getVersion()}）`, `Harness Team ${r.update.version} is available (you have ${app.getVersion()})`),
    });
    if (a.response === 0) void updater.download();
    else if (a.response === 2) void shell.openExternal(r.update.page);
  }

  /**
   * Scheduled update checks while automatic updates are on: the first after `firstMs`, then every
   * UPDATE_CHECK_EVERY_MS; turning them off stops both. Help › Check for Updates works either way.
   */
  function scheduleUpdates(firstMs) {
    clearTimeout(firstUpdateTimer);
    clearInterval(updateTimer);
    firstUpdateTimer = null;
    updateTimer = null;
    if (!updater || !prefs || !prefs.autoUpdate || quitting) return;
    firstUpdateTimer = setTimeout(() => {
      firstUpdateTimer = null;
      void autoUpdateCheck();
    }, firstMs);
    updateTimer = setInterval(() => void autoUpdateCheck(), UPDATE_CHECK_EVERY_MS);
  }

  /** A scheduled check; a found update is downloaded and verified, and waits for the user's "Restart to update". */
  async function autoUpdateCheck() {
    // After "Restart to update" the chosen installer is kept until the app quits.
    if (!updater || !prefs || !prefs.autoUpdate || installOnQuit) return;
    const r = await updater.check();
    if (r.update && prefs.autoUpdate && !quitting && !installOnQuit && updater.state().state === 'available') void updater.download();
  }

  /** "Restart to update": quits as the window's close does (asking when members work); the installer runs on exit. */
  async function restartToUpdate() {
    if (!updater || quitting) return;
    const file = await updater.installer();
    if (!file) return;
    installOnQuit = file;
    await confirmAndQuit();
    if (!quitting) installOnQuit = null;
  }

  function osName() {
    return osLabel(process.platform, process.getSystemVersion(), process.arch);
  }

  function showAbout() {
    return message({
      type: 'info',
      buttons: [tr('好', 'OK')],
      title: tr('关于 Harness Team', 'About Harness Team'),
      message: `Harness Team ${app.getVersion()}`,
      detail: `Electron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node}\n${osName()}\n\n${REPO_URL}`,
    });
  }

  /** Versions and each harness's detection result, for a bug report; no paths, logins or chat content. */
  async function copyDiagnostics() {
    let runtimes = null;
    let chatProviders = null;
    try {
      runtimes = (await coreGet('/api/runtimes')).runtimes ?? null;
    } catch {
      // reported as unavailable in the text
    }
    try {
      // Only how many providers a Chat member can use (as Add member counts them); no names, URLs or keys.
      const list = (await coreGet('/api/chat-providers')).providers;
      if (Array.isArray(list)) chatProviders = list.filter((p) => p && p.enabled && !p.legacy && Array.isArray(p.models) && p.models.some((m) => m && m.enabled)).length;
    } catch {
      // left out of the text
    }
    const text = diagnosticsText({ appVersion: app.getVersion(), packaged: app.isPackaged, os: osName(), versions: process.versions, runtimes, chatProviders });
    clipboard.writeText(text);
    await message({
      type: 'info',
      buttons: [tr('好', 'OK')],
      title: tr('复制诊断信息', 'Copy Diagnostic Info'),
      message: tr('诊断信息已复制到剪贴板。', 'Diagnostic info was copied to the clipboard.'),
      detail: text,
    });
  }

  /** Title bar colors before the page reports its own: the default palette's sidebar in the system's tone. */
  function startTitleBarColors() {
    return nativeTheme.shouldUseDarkColors ? { color: '#111113', symbolColor: '#ececef' } : { color: '#f7f7f8', symbolColor: '#18181b' };
  }

  function confirmAndQuit() {
    if (confirming) {
      if (win && !win.isDestroyed()) {
        if (!win.isVisible()) win.show();
        win.focus();
      }
      return confirming;
    }
    confirming = askAndQuit().finally(() => {
      confirming = null;
    });
    return confirming;
  }

  async function askAndQuit() {
    let busy = [];
    try {
      const agents = (await coreGet('/api/agents')).agents || [];
      busy = agents.filter((a) => a.status === 'working' || a.status === 'waiting');
    } catch {
      // Core unreachable: nothing to protect
    }
    if (systemEnding) return quit();
    await syncPageLang();
    if (busy.length && win && !systemEnding) {
      if (!win.isVisible()) win.show(); // the question is a sheet on the window, which may be hidden on macOS
      const names = busy.map((a) => '@' + a.handle);
      questionAbort = new AbortController();
      const r = await dialog.showMessageBox(win, {
        signal: questionAbort.signal,
        noLink: true,
        type: 'warning',
        buttons: [tr('退出，下次启动后继续', 'Quit and continue next time'), tr('仍然退出', 'Quit anyway'), tr('取消', 'Cancel')],
        defaultId: 2,
        cancelId: 2,
        title: tr('有成员正在工作', 'Members are working'),
        message: tr(`${names.join('、')} 仍在工作或等待中。`, `${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} still working or waiting.`),
        detail: tr(
          '退出会停止 Harness Team 和它为成员启动的 Harness 进程，正在进行的回合会中断。',
          'Quitting stops Harness Team and the harness processes it started for members; the running turns are interrupted.',
        ),
      }).finally(() => {
        questionAbort = null;
      });
      if (systemEnding) return quit();
      if (r.response === 2) return;
      return quit({ resume: r.response === 0 });
    }
    await quit();
  }

  /** `resume`: the running turns are continued at the next start. */
  async function quit({ resume = false } = {}) {
    if (quitting) return;
    quitting = true;
    syncTray();
    if (attentionTimer) clearInterval(attentionTimer);
    setKeepAwake(false);
    if (win) win.hide();
    clearInterval(updateTimer);
    clearTimeout(firstUpdateTimer);
    await stopCore(resume);
    if (installOnQuit) {
      try {
        launchInstaller(installOnQuit);
        log.write('[shell] quit to install an update');
      } catch (e) {
        log.write(`[shell] could not start the update installer: ${e && e.message}`);
      }
    }
    log.write('[shell] quit');
    app.exit(0);
  }

  function stopCore(resume = false) {
    return new Promise((resolve) => {
      if (!core || coreExited) return resolve();
      const timer = setTimeout(() => {
        log.write('[shell] Core did not stop in time; killing it');
        core.kill();
        resolve();
      }, SHUTDOWN_TIMEOUT_MS);
      core.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      core.postMessage({ type: 'shutdown', resume });
    });
  }

  app.on('window-all-closed', () => void quit());
  app.on('before-quit', (e) => {
    if (quitting) return;
    e.preventDefault();
    // macOS: Cmd+Q, the app menu and the Dock's Quit arrive here, not at the window's close, so ask the same way
    // (but not while the system is logging out or shutting down).
    void (process.platform === 'darwin' && !systemEnding ? confirmAndQuit() : quit());
  });
}

/** Core output goes to <logDir>/core.log (the launch link with its token is never written). */
function openLog(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'core.log');
  try {
    if (fs.statSync(file).size > 2 * 1024 * 1024) fs.renameSync(file, file + '.1');
  } catch {
    // no previous log
  }
  const log = {
    file,
    /**
     * A writer for one output stream that only logs whole lines, so a line split across two chunks is still redacted
     * as one.
     */
    lines() {
      let rest = '';
      return {
        write(chunk) {
          const text = rest + chunk;
          const end = text.lastIndexOf('\n');
          rest = end === -1 ? text : text.slice(end + 1);
          if (rest.length > 64 * 1024) {
            log.write(rest);
            rest = '';
          }
          if (end !== -1) log.write(text.slice(0, end));
        },
        flush() {
          if (rest) log.write(rest);
          rest = '';
        },
      };
    },
    write(text) {
      const safe = String(text)
        .split(/\r?\n/)
        .filter((l) => l.length > 0)
        .map((l) => l.replace(/token=[0-9a-f]+/gi, 'token=<redacted>'))
        .map((l) => `${new Date().toISOString()} ${l}`)
        .join('\n');
      if (!safe) return;
      try {
        fs.appendFileSync(file, safe + '\n');
      } catch {
        // logging must never stop the app
      }
    },
  };
  return log;
}
