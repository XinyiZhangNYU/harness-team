'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { WebContentsView, session } = require('electron');
const { privateLiteral, startBrowserNetworkProxy } = require('./browser-network.cjs');

const WEB_URL = /^(https?):\/\//i;
const NETWORK_URL = /^(?:https?|wss?):\/\//i;
const BLANK = 'about:blank';
const TAB_LIMIT = 20;
const ROOM_ID = /^[A-Za-z0-9_-]{1,100}$/;
const PRESENTATION_TOOLS = new Set(['browser_navigate', 'browser_click', 'browser_hover', 'browser_type', 'browser_press_key', 'browser_take_screenshot']);
const tabList = (name, args) => name === 'browser_tabs' && args.action === 'list';
/** host[:port] of a web page, lower case (as the server's pageHost); null for anything else. */
function webHost(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.host.toLowerCase() : null;
  } catch {
    return null;
  }
}
// Annotation mode (browser-annotate.js) runs in its own world of the page, apart from the page's scripts.
const ANNOTATE_WORLD = 1717;
const ANNOTATE_SCRIPT = fs.readFileSync(path.join(__dirname, 'browser-annotate.js'), 'utf8');
const SELECT_OPTIONS = `function(values) {
  if (!(this instanceof HTMLSelectElement) || this.disabled) throw new Error('Not an enabled dropdown');
  const options = Array.from(this.options).filter(o => !o.disabled && !o.closest('optgroup:disabled'));
  const matches = values.map(value => options.find(o => o.value === value) ?? options.find(o => o.label === value));
  if (!matches.length || matches.some(o => !o)) throw new Error('Option not found');
  if (this.multiple) for (const o of this.options) o.selected = matches.includes(o);
  else this.selectedIndex = matches[0].index;
  this.dispatchEvent(new Event('input', {bubbles: true})); this.dispatchEvent(new Event('change', {bubbles: true}));
}`;

function createEmbeddedBrowser({ dataDir, window, coreUrl, notify, initialBlockPrivate = false }) {
  const rooms = new Map();
  const leases = new Map();
  const requests = new Map();
  const ended = new Set();
  const removed = new Set();
  const folder = path.join(dataDir, 'browser', 'embedded-tabs');
  let layout = null;
  let attached = null;
  let presentation = Promise.resolve();
  let blockPrivate = initialBlockPrivate;
  let proxy;

  function allowed(raw) {
    if (!WEB_URL.test(raw)) return false;
    try {
      const url = new URL(raw);
      const core = coreUrl();
      const corePort = core && new URL(core).port;
      const local = /^(?:127\.|0\.0\.0\.0$|(?:[^.]+\.)*localhost\.?$|\[::|\[0*:)/i.test(url.hostname);
      return !url.username && !url.password && !(local && corePort && url.port === corePort);
    } catch {
      return false;
    }
  }

  function configureNetwork(r, blocked) {
    const version = r.networkVersion = (r.networkVersion ?? 0) + 1;
    r.networkProtected = false;
    r.network = r.network.catch(() => {}).then(async () => {
      if (blocked) {
        proxy ??= startBrowserNetworkProxy().catch((err) => { proxy = undefined; throw err; });
        const { port } = await proxy;
        await r.session.setProxy({ mode: 'fixed_servers', proxyRules: `http://127.0.0.1:${port}`, proxyBypassRules: '<-loopback>' });
      } else await r.session.setProxy({ mode: 'system' });
      // Connections opened under the previous policy must not survive a policy change.
      await r.session.closeAllConnections();
      if (r.networkVersion === version) r.networkProtected = blocked;
    });
    void r.network.catch(() => {});
    return r.network;
  }

  async function setBlockPrivate(blocked) {
    if (blockPrivate === blocked) {
      await Promise.all([...rooms.values()].map((r) => r.network.catch(() => configureNetwork(r, blocked))));
      return;
    }
    blockPrivate = blocked;
    await Promise.all([...rooms.values()].map((r) => configureNetwork(r, blocked)));
  }

  /** A tab worth remembering: a web page it may open, or a new blank one (exactly about:blank, #17244). */
  const remembered = (url) => url === BLANK || allowed(url);
  const state = (r) => ({ roomId: r.id, active: r.active?.id ?? null, tabs: r.tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, busy: !!t.owner, ...(t.annotate && { annotating: true }) })) });
  function publish(r) {
    notify('ht:browser-state', state(r));
  }
  function save(r) {
    try {
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, `${r.id}.json`);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ active: r.active?.id, tabs: r.tabs.filter((t) => remembered(t.url)).map(({ id, url, title }) => ({ id, url, title })) }));
      fs.renameSync(`${file}.tmp`, file);
    } catch {
      // The current session is still usable if the tabs cannot be remembered on disk.
    }
  }
  function tab(record = {}) {
    return { id: record.id ?? randomUUID(), refNamespace: randomUUID().slice(0, 8), url: record.url ?? BLANK, title: record.title ?? '', view: null, revision: 0,
      owner: null, wake: new Set(), refs: new Map(), chooser: null, retiring: false };
  }
  function room(id) {
    if (!ROOM_ID.test(id) || removed.has(id)) throw new Error('Chat is unavailable');
    if (rooms.has(id)) return rooms.get(id);
    const r = { id, tabs: [], active: null, partition: `persist:ht-browser-${id}`, network: Promise.resolve(), networkProtected: false };
    try {
      const saved = JSON.parse(fs.readFileSync(path.join(folder, `${id}.json`), 'utf8'));
      r.tabs = saved.tabs.slice(0, TAB_LIMIT).filter((t) => ROOM_ID.test(t.id) && typeof t.url === 'string' && remembered(t.url)).map(tab);
      r.active = r.tabs.find((t) => t.id === saved.active) ?? r.tabs[0] ?? null;
    } catch { /* new chat or unreadable tabs */ }
    const s = session.fromPartition(r.partition);
    r.session = s;
    s.setPermissionRequestHandler((_wc, _permission, done) => done(false));
    s.setPermissionCheckHandler(() => false);
    s.on('will-download', (event) => event.preventDefault());
    s.webRequest.onBeforeRequest((details, done) => {
      if (!NETWORK_URL.test(details.url)) { done({ cancel: details.url.startsWith('file:') }); return; }
      const url = details.url.replace(/^ws(s?):/i, 'http$1:');
      const cancel = !allowed(url) || (blockPrivate && (!r.networkProtected || privateLiteral(new URL(url))));
      done({ cancel });
    });
    if (blockPrivate) configureNetwork(r, true);
    rooms.set(id, r);
    return r;
  }

  function detach() {
    if (attached && !attached.window.isDestroyed()) {
      attached.view.setVisible(false);
      attached.window.contentView.removeChildView(attached.view);
    }
    attached = null;
  }
  function mount() {
    const win = window();
    const r = layout?.bounds && rooms.get(layout.roomId);
    const t = r && r.active;
    if (!win || win.isDestroyed() || !t?.view || t.retiring || !layout?.bounds) { detach(); return; }
    if (attached?.view !== t.view) {
      detach();
      win.contentView.addChildView(t.view);
      attached = { window: win, view: t.view };
    }
    const [width, height] = win.getContentSize();
    const zoom = win.webContents.getZoomFactor();
    const x = Math.max(0, Math.round(layout.bounds.x * zoom));
    const y = Math.max(0, Math.round(layout.bounds.y * zoom));
    const w = Math.min(width - x, Math.round(layout.bounds.width * zoom));
    const h = Math.min(height - y, Math.round(layout.bounds.height * zoom));
    if (w <= 0 || h <= 0) { detach(); return; }
    t.view.setBounds({ x, y, width: w, height: h });
    // The host renderer fills an empty tab with its own welcome panel.
    t.view.setVisible(t.url !== BLANK);
  }
  function setLayout(value) {
    const bounds = value?.bounds;
    if (!value || !ROOM_ID.test(value.roomId)) layout = null;
    else layout = { roomId: value.roomId, bounds: bounds && ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(bounds[key])) ? bounds : null };
    mount();
  }

  function checkPageAvailable(t) {
    if (t.retiring) throw new Error('The previous browser page is still closing; this tab is unavailable');
  }

  async function view(r, t) {
    await r.network;
    checkPageAvailable(t);
    if (t.view?.webContents.isDestroyed()) t.view = null;
    if (t.view) { const wc = t.view.webContents; await t.loading; return wc; }
    const v = new WebContentsView({ webPreferences: { partition: r.partition, nodeIntegration: false, contextIsolation: true, sandbox: true, focusOnNavigation: false } });
    t.view = v;
    const wc = v.webContents;
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    const block = (event, url) => { if (!allowed(typeof url === 'string' ? url : event.url)) event.preventDefault(); };
    wc.on('will-navigate', block);
    wc.on('will-redirect', block);
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    const current = () => t.view === v && !t.retiring;
    function changed(url) {
      if (!current()) return;
      t.annotate?.stop();
      t.url = allowed(url) ? url : BLANK;
      t.revision++;
      t.refs.clear();
      t.chooser = null;
      save(r);
      publish(r);
      if (layout?.roomId === r.id && r.active === t) mount();
    }
    wc.on('did-navigate', (_event, url) => changed(url));
    wc.on('did-navigate-in-page', (_event, url, main) => { if (main) changed(url); });
    wc.on('page-title-updated', (_event, title) => { if (current()) { t.title = title; save(r); publish(r); } });
    wc.on('render-process-gone', () => { if (current()) { t.revision++; t.refs.clear(); t.chooser = null; } });
    wc.debugger.on('detach', () => { if (current()) { t.refs.clear(); t.chooser = null; } });
    wc.debugger.on('message', (_event, method, params) => {
      if (current() && method === 'Page.fileChooserOpened') t.chooser = params.backendNodeId ?? null;
    });
    mount();
    t.loading = wc.loadURL(t.url).finally(() => { if (t.view === v) t.loading = null; });
    await t.loading;
    return wc;
  }

  /** An interrupted evaluation can still run timers in this document. Never let a new lease use it. */
  async function retirePage(r, t, wc, priorUrl) {
    const retired = t.view;
    if (!retired || retired.webContents !== wc || t.retiring) return;
    t.retiring = true;
    t.revision++;
    t.refs.clear();
    t.chooser = null;
    t.url = priorUrl;
    if (attached?.view === retired) detach();

    const { promise: closed, resolve: destroyed } = Promise.withResolvers();
    const finish = () => {
      if (t.view === retired) {
        t.view = null;
        t.loading = null;
        t.retiring = false;
        save(r);
        publish(r);
        if (r.active === t && layout?.roomId === r.id && layout.bounds) void view(r, t).catch(() => {});
      }
      destroyed();
    };
    if (wc.isDestroyed()) finish();
    else {
      wc.once('destroyed', finish);
      try { wc.close({ waitForBeforeUnload: false }); } catch { /* Keep the page quarantined unless destruction is confirmed. */ }
    }
    // Bound the tool's cleanup wait. The tab stays quarantined if Electron hasn't confirmed destruction.
    await Promise.race([closed, delay(2_000, undefined, { ref: false })]);
  }

  function add(r) {
    if (r.tabs.length >= TAB_LIMIT) throw new Error('This chat has reached its browser tab limit');
    const t = tab();
    r.tabs.push(t);
    r.active = t;
    publish(r);
    return t;
  }
  async function closeTab(r, t, showReplacement = true) {
    t.annotate?.stop();
    if (attached?.view === t.view) detach();
    const i = r.tabs.indexOf(t);
    if (i < 0) return;
    r.tabs.splice(i, 1);
    if (r.active === t) r.active = r.tabs[Math.min(i, r.tabs.length - 1)] ?? null;
    if (t.owner) releaseLease(t.owner);
    t.view?.webContents.close();
    t.view = null;
    save(r);
    publish(r);
    if (showReplacement && layout?.roomId === r.id && layout.bounds && r.active) await view(r, r.active).catch(() => {});
    mount();
  }

  function releaseLease(turnId) {
    const lease = leases.get(turnId);
    if (!lease) return;
    leases.delete(turnId);
    lease.tab.owner = null;
    for (const wake of lease.tab.wake) wake();
    publish(lease.room);
  }
  /** refuse(t), checked once the tab is free and before it is taken: true leaves it untaken (returns false). */
  async function take(r, t, target, signal, refuse = null) {
    const id = target.turnId;
    signal.throwIfAborted();
    checkPageAvailable(t);
    if (leases.get(id)?.tab !== t) releaseLease(id);
    while (t.owner && t.owner !== id) {
      signal.throwIfAborted();
      await new Promise((resolve, reject) => {
        const done = () => { t.wake.delete(done); signal.removeEventListener('abort', abort); resolve(); };
        const abort = () => { t.wake.delete(done); reject(signal.reason); };
        t.wake.add(done);
        signal.addEventListener('abort', abort, { once: true });
      });
    }
    signal.throwIfAborted();
    if (ended.has(id) || !r.tabs.includes(t)) throw new Error('Browser tab is no longer available');
    checkPageAvailable(t);
    if (leases.get(id)?.tab === t) return null;
    if (refuse?.(t)) return false;
    const lease = { tab: t, room: r };
    // A member taking the tab ends the user's annotation mode in it.
    t.annotate?.stop();
    t.owner = id;
    leases.set(id, lease);
    publish(r);
    return lease;
  }
  function release(turnId) {
    ended.add(turnId);
    if (ended.size > 4096) ended.delete(ended.values().next().value);
    for (const request of requests.values()) if (request.turnId === turnId) request.controller.abort();
    if (![...requests.values()].some((request) => request.turnId === turnId)) releaseLease(turnId);
  }
  const revision = (t) => t ? `${t.id}:${t.revision}` : null;
  const info = (t) => ({ url: t?.url ?? null, revision: revision(t) });
  function reveal(r, t) {
    if (layout?.roomId !== r.id) return;
    r.active = t;
    save(r);
    publish(r);
    notify('ht:browser-reveal', r.id);
    mount();
  }
  async function visible(r, t, signal) {
    if (layout?.roomId !== r.id) throw new Error('Open this chat on the host desktop to show the browser');
    reveal(r, t);
    for (let i = 0; i < 50; i++) {
      signal.throwIfAborted();
      const win = window();
      if (attached?.view === t.view && win?.isVisible() && !win.isMinimized()) {
        await delay(120, undefined, { signal });
        if (attached?.view === t.view) return;
      }
      await delay(50, undefined, { signal });
    }
    throw new Error('Show the browser panel on the host desktop and try again');
  }

  /**
   * Annotation mode in the active tab (until Esc, the page's bar or the toolbar button, a navigation, or a member
   * taking the tab). What the user does there reaches the window for the composer: a comment (its picked part captured
   * with a margin), a screenshot of the page, an edit or deletion of a comment, discarding them all, sending.
   * r.notes numbers the comments across the chat's pages; r.pendingNotes counts those the composer still holds.
   */
  async function annotate(r, t, lang) {
    let stop;
    const stopped = new Promise((resolve) => { stop = resolve; });
    const session = { stop: () => stop(null) };
    t.annotate = session;
    publish(r);
    let wc = null;
    const run = (code) => Promise.race([wc.executeJavaScriptInIsolatedWorld(ANNOTATE_WORLD, [{ code }], true), stopped]);
    const text = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';
    const page = () => ({ roomId: r.id, url: allowed(wc.getURL()) ? wc.getURL() : '', title: text(wc.getTitle(), 300) });
    const capture = async (c = {}) => {
      const zoom = wc.getZoomFactor();
      const rect = { x: Math.round(c.x * zoom), y: Math.round(c.y * zoom), width: Math.max(1, Math.round(c.width * zoom)), height: Math.max(1, Math.round(c.height * zoom)) };
      try {
        const image = await wc.capturePage(rect);
        return image.isEmpty() ? null : image.toPNG().toString('base64');
      } catch { return null; /* no screenshot: the comment still goes */ }
    };
    try {
      wc = await view(r, t);
      await run(ANNOTATE_SCRIPT);
      await run(`__htAnnotate.start(${JSON.stringify(lang === 'en' ? 'en' : 'zh')}, ${r.pendingNotes ?? 0})`);
      if (!wc.isDestroyed()) wc.focus();
      for (;;) {
        const ev = await run('__htAnnotate.next()');
        if (!ev || t.annotate !== session || wc.isDestroyed()) break;
        if (ev.type === 'add') {
          const png = await capture(ev.capture);
          r.notes = (r.notes ?? 0) + 1;
          r.pendingNotes = (r.pendingNotes ?? 0) + 1;
          await run(`__htAnnotate.captured(${r.notes}, ${r.pendingNotes})`);
          notify('ht:browser-annotation', {
            ...page(), action: 'add', number: r.notes,
            kind: ['element', 'area'].includes(ev.kind) ? ev.kind : 'element',
            label: text(ev.label, 300), text: text(ev.text, 2000), comment: text(ev.comment, 4000), png,
          });
        } else if (ev.type === 'screenshot') {
          const png = await capture(ev.capture);
          await run('__htAnnotate.shown()');
          if (png) notify('ht:browser-annotation', { ...page(), action: 'screenshot', png });
        } else if (ev.type === 'edit' && Number.isInteger(ev.number)) {
          notify('ht:browser-annotation', { roomId: r.id, action: 'edit', number: ev.number, comment: text(ev.comment, 4000) });
        } else if (ev.type === 'remove' && Number.isInteger(ev.number)) {
          notesLeft(r, (r.pendingNotes ?? 0) - 1);
          notify('ht:browser-annotation', { roomId: r.id, action: 'remove', number: ev.number });
        } else if (ev.type === 'discard') {
          notesLeft(r, 0);
          notify('ht:browser-annotation', { roomId: r.id, action: 'discard' });
        } else if (ev.type === 'send') {
          notify('ht:browser-annotation', { roomId: r.id, action: 'send' });
        }
      }
    } catch { /* the page went away or reloaded */ } finally {
      if (t.annotate === session) t.annotate = null;
      stop(null);
      if (wc && !wc.isDestroyed()) wc.executeJavaScriptInIsolatedWorld(ANNOTATE_WORLD, [{ code: 'globalThis.__htAnnotate?.stop()' }]).catch(() => {});
      publish(r);
    }
  }
  /** How many comments the composer still holds; none left: numbering starts again. */
  function notesLeft(r, n) {
    r.pendingNotes = Math.max(0, n);
    if (!r.pendingNotes) r.notes = 0;
  }
  /** Runs a call in an annotating tab's page (pins removed or reset from the composer). */
  function inAnnotating(r, code) {
    for (const t of r.tabs) {
      const wc = t.annotate && t.view && !t.view.webContents.isDestroyed() ? t.view.webContents : null;
      if (wc) wc.executeJavaScriptInIsolatedWorld(ANNOTATE_WORLD, [{ code }]).catch(() => {});
    }
  }

  async function ui(roomId, action, value) {
    const r = room(roomId);
    switch (action) {
      case 'annotate': {
        const t = r.active;
        if (!t || t.url === BLANK) throw new Error('Open a page first');
        if (t.owner) throw new Error('This tab is being used by a member');
        if (!t.annotate) void annotate(r, t, value);
        return state(r);
      }
      case 'annotate-stop':
        for (const t of r.tabs) t.annotate?.stop();
        return state(r);
      // The composer sent its comments, or no longer holds any: the pins go, numbering starts again.
      case 'annotate-reset':
        notesLeft(r, 0);
        inAnnotating(r, 'globalThis.__htAnnotate?.reset()');
        return state(r);
      // One comment was taken out of the composer: its pin goes.
      case 'annotate-unpin': {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) throw new Error('Unknown annotation');
        notesLeft(r, (r.pendingNotes ?? 0) - 1);
        inAnnotating(r, `globalThis.__htAnnotate?.unpin(${n})`);
        return state(r);
      }
      case 'open': if (!r.active) add(r); break;
      case 'new': add(r); break;
      case 'select': {
        const t = r.tabs.find((entry) => entry.id === value);
        if (t) r.active = t;
        break;
      }
      case 'close': {
        const t = r.tabs.find((entry) => entry.id === value);
        if (t?.owner) throw new Error('This tab is being used by a member');
        if (t) await closeTab(r, t);
        break;
      }
      case 'navigate': {
        const url = String(value).trim();
        if (!allowed(url)) throw new Error('Enter a valid http or https address');
        const t = r.active ?? add(r);
        if (t.owner) throw new Error('This tab is being used by a member');
        await (await view(r, t)).loadURL(url);
        break;
      }
      case 'reload':
      case 'back': {
        if (r.active?.owner) throw new Error('This tab is being used by a member');
        if (r.active) {
          const wc = await view(r, r.active);
          if (action === 'reload') wc.reload();
          else if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        }
        break;
      }
      default: throw new Error('Unknown browser action');
    }
    if (r.active) await view(r, r.active).catch(() => {});
    save(r);
    publish(r);
    mount();
    return state(r);
  }

  function answer(text, media = []) { return { text, raw: text, media, isError: false }; }
  async function call(r, target, name, args, approvedRevision, signal) {
    let t = leases.get(target.turnId)?.tab;
    if (tabList(name, args)) {
      const current = t ?? r.active;
      return answer(r.tabs.map((entry, i) => `- ${i}: ${entry === current ? '(current) ' : ''}Tab ${i + 1}`).join('\n') || 'No open tabs');
    }
    const creating = name === 'browser_tabs' && args.action === 'new';
    if (creating) {
      t = add(r);
      await take(r, t, target, signal);
    }
    if (!t || (!creating && revision(t) !== approvedRevision)) throw new Error('The browser page changed before the action; retry on the current page');
    if (name === 'browser_close' || (name === 'browser_tabs' && args.action === 'close')) {
      await closeTab(r, t);
      return answer('Closed tab');
    }
    const wc = await view(r, t);
    signal.throwIfAborted();
    if (!creating && revision(t) !== approvedRevision) throw new Error('The browser page changed before the action; retry on the current page');
    if (creating || name === 'browser_navigate') {
      if (args.url !== undefined && !allowed(String(args.url))) throw new Error('This address is unavailable in the embedded browser');
      reveal(r, t);
      if (args.url !== undefined) {
        const stop = () => wc.stop();
        signal.addEventListener('abort', stop, { once: true });
        try { await wc.loadURL(String(args.url)); } finally { signal.removeEventListener('abort', stop); }
      }
      return answer('Page opened. Use browser_snapshot to read it.');
    }
    if (name === 'browser_tabs') { reveal(r, t); return answer('Tab selected'); }
    if (name === 'browser_navigate_back') {
      if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
      return answer('Going back. Use browser_snapshot to read the current page.');
    }
    const cdp = wc.debugger;
    if (!cdp.isAttached()) {
      cdp.attach();
      await cdp.sendCommand('Page.enable');
      await cdp.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    }
    const send = async (method, options) => {
      signal.throwIfAborted();
      const result = await cdp.sendCommand(method, options);
      signal.throwIfAborted();
      return result;
    };
    function scriptResult(promise) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
      return new Promise((resolve, reject) => {
        const abort = () => reject(new Error(signal.aborted ? 'Browser script cancelled' : 'Browser script timed out'));
        if (deadline.aborted) abort();
        else deadline.addEventListener('abort', abort, { once: true });
        promise.then(resolve, reject).finally(() => deadline.removeEventListener('abort', abort));
      });
    }
    const priorUrl = t.url;
    const runScript = async (invoke, canMutate) => {
      signal.throwIfAborted();
      try { return await scriptResult(invoke()); }
      catch (error) {
        if (canMutate) await retirePage(r, t, wc, priorUrl);
        throw error;
      }
    };
    const resolveNode = async (ref) => {
      const backendNodeId = t.refs.get(String(ref));
      if (!backendNodeId) throw new Error('Element reference is stale. Use browser_snapshot first.');
      return backendNodeId;
    };
    const onNode = async (ref, code, args = [], awaitPromise = false) => {
      const { object } = await send('DOM.resolveNode', { backendNodeId: await resolveNode(ref) });
      try {
        const invoke = () => send('Runtime.callFunctionOn', {
          objectId: object.objectId, functionDeclaration: code, arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise,
        });
        const { result, exceptionDetails } = await (awaitPromise ? runScript(invoke, true) : invoke());
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
      } finally { void cdp.sendCommand('Runtime.releaseObject', { objectId: object.objectId }).catch(() => {}); }
    };
    const evaluate = async (expression, canMutate = false) => {
      const { result, exceptionDetails } = await runScript(() => send('Runtime.evaluate', { expression, returnByValue: true, timeout: 3000, awaitPromise: true }), canMutate);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    async function requireHit(backendNodeId, point) {
      if (revision(t) !== approvedRevision || attached?.view !== t.view) throw new Error('The browser page changed before the action; retry on the current page');
      const hit = await send('DOM.getNodeForLocation', { x: Math.round(point.x), y: Math.round(point.y) });
      if (hit.backendNodeId === backendNodeId) return;
      const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: hit.frameId, worldName: 'ht-hit-test' });
      const objects = [];
      try {
        for (const id of [backendNodeId, hit.backendNodeId]) {
          const { object } = await send('DOM.resolveNode', { backendNodeId: id, executionContextId });
          objects.push(object.objectId);
        }
        const { result } = await send('Runtime.callFunctionOn', { objectId: objects[0], functionDeclaration: 'function(hit) { return this.contains(hit); }',
          arguments: [{ objectId: objects[1] }], returnByValue: true });
        if (result.value === true) return;
      } finally {
        for (const objectId of objects) void cdp.sendCommand('Runtime.releaseObject', { objectId }).catch(() => {});
      }
      throw new Error('The target element is covered or does not receive pointer events');
    }
    const snapshot = async (root, depth) => {
      const params = { depth: Number.isFinite(depth) ? Math.min(16, Math.max(0, depth)) : 12 };
      const { nodes } = await send('Accessibility.getFullAXTree', params);
      const lines = [];
      const parents = new Map();
      const rootNode = root ? await resolveNode(root) : null;
      let count = 0;
      if (t.refs.size > 1200) t.refs.clear();
      for (const node of nodes) {
        const parent = parents.get(node.parentId);
        const within = rootNode === null || rootNode === node.backendDOMNodeId || parent?.within === true;
        const indent = (parent?.indent ?? 0) + (node.ignored ? 0 : 1);
        parents.set(node.nodeId, { within, indent });
        if (node.ignored || !within || count >= 600) continue;
        const label = String(node.name?.value ?? '').slice(0, 500);
        const role = String(node.role?.value ?? 'node');
        const hasRef = node.backendDOMNodeId && !['StaticText', 'InlineTextBox', 'none', 'presentation'].includes(role);
        const ref = `e${t.refNamespace}_${t.revision}_${node.backendDOMNodeId}`;
        if (hasRef) t.refs.set(ref, node.backendDOMNodeId);
        lines.push(`${'  '.repeat(Math.min(12, indent - 1))}- ${role}${label ? ` ${JSON.stringify(label)}` : ''}${hasRef ? ` [ref=${ref}]` : ''}`);
        count++;
      }
      return lines.join('\n').slice(0, 24_000);
    };
    const key = async (value) => {
      const k = String(value);
      if (!/^(?:[A-Za-z0-9]|Enter|Tab|Escape|Backspace|Delete|Space|Home|End|PageUp|PageDown|Arrow(?:Left|Right|Up|Down))$/.test(k)) throw new Error('Unsupported key');
      const key = k === 'Space' ? ' ' : k;
      const vk = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, Space: 32, Home: 36, End: 35,
        PageUp: 33, PageDown: 34, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 }[k] ?? k.toUpperCase().charCodeAt(0);
      const params = { key, windowsVirtualKeyCode: vk };
      await send('Input.dispatchKeyEvent', { ...params, type: 'keyDown', ...(k.length === 1 || k === 'Space' ? { text: key } : {}) });
      await send('Input.dispatchKeyEvent', { ...params, type: 'keyUp' });
    };
    switch (name) {
      case 'browser_snapshot': return answer(await snapshot(args.target, args.depth));
      case 'browser_find': {
        const lines = (await snapshot()).split('\n');
        const count = Math.min(100, Math.max(1, Number(args.maxResults) || 20));
        if (args.regex !== undefined) {
          const regex = JSON.stringify(String(args.regex).slice(0, 150));
          return answer((await evaluate(`${JSON.stringify(lines)}.filter(line => new RegExp(${regex}, 'i').test(line)).slice(0, ${count})`)).join('\n'));
        }
        const text = String(args.text ?? '').toLowerCase();
        return answer(lines.filter((line) => line.toLowerCase().includes(text)).slice(0, count).join('\n'));
      }
      case 'browser_click':
      case 'browser_hover': {
        await visible(r, t, signal);
        if (revision(t) !== approvedRevision) throw new Error('The browser page changed before the action; retry on the current page');
        const backendNodeId = await resolveNode(args.target);
        await send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
        const { model } = await send('DOM.getBoxModel', { backendNodeId });
        const [x0, y0, , , x1, y1] = model.border;
        const button = ['right', 'middle'].includes(args.button) ? args.button : 'left';
        const buttons = { left: 1, right: 2, middle: 4 }[button];
        const modifiers = (Array.isArray(args.modifiers) ? args.modifiers : []).reduce((mask, value) => mask | ({ Alt: 1, Control: 2, ControlOrMeta: 2, Meta: 4, Shift: 8 }[value] ?? 0), 0);
        const point = { x: (x0 + x1) / 2, y: (y0 + y1) / 2, modifiers };
        await requireHit(backendNodeId, point);
        await send('Input.dispatchMouseEvent', { ...point, type: 'mouseMoved' });
        if (name === 'browser_click') {
          await send('Page.setInterceptFileChooserDialog', { enabled: true });
          try {
            for (let clickCount = 1; clickCount <= (args.doubleClick ? 2 : 1); clickCount++) {
              await requireHit(backendNodeId, point);
              await cdp.sendCommand('Input.dispatchMouseEvent', { ...point, type: 'mousePressed', button, buttons, clickCount });
              // Release an already pressed button even if the turn was interrupted in that instant.
              await cdp.sendCommand('Input.dispatchMouseEvent', { ...point, type: 'mouseReleased', button, clickCount });
              signal.throwIfAborted();
            }
          } finally { await cdp.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {}); }
        }
        return answer('Done');
      }
      case 'browser_type': {
        await visible(r, t, signal);
        if (revision(t) !== approvedRevision) throw new Error('The browser page changed before the action; retry on the current page');
        await send('DOM.focus', { backendNodeId: await resolveNode(args.target) });
        if (args.slowly) {
          for (const text of String(args.text ?? '').slice(0, 2000)) await send('Input.insertText', { text });
        } else await send('Input.insertText', { text: String(args.text ?? '') });
        if (args.submit) await key('Enter');
        return answer('Typed text');
      }
      case 'browser_press_key':
        await visible(r, t, signal);
        if (revision(t) !== approvedRevision) throw new Error('The browser page changed before the action; retry on the current page');
        await key(args.key);
        return answer('Pressed key');
      case 'browser_select_option': {
        await onNode(args.target, SELECT_OPTIONS, [Array.isArray(args.values) ? args.values : []]);
        return answer('Selected option');
      }
      case 'browser_fill_form': {
        for (const field of Array.isArray(args.fields) ? args.fields : []) {
          await onNode(field.target, `function(value) {
            if (this.disabled || this.readOnly || this.type === 'file') throw new Error('Field is not editable');
            if (this instanceof HTMLSelectElement) return (${SELECT_OPTIONS}).call(this, [value]);
            if (this.type === 'checkbox' || this.type === 'radio') {
              if (this.checked !== (value === 'true')) this.click();
            } else if ('value' in this) {
              const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(this), 'value')?.set;
              if (setter) setter.call(this, value); else this.value = value;
              this.dispatchEvent(new Event('input', {bubbles: true})); this.dispatchEvent(new Event('change', {bubbles: true}));
            } else if (this.isContentEditable) {
              this.textContent = value; this.dispatchEvent(new InputEvent('input', {bubbles: true}));
            } else throw new Error('Field is not editable');
          }`, [String(field.value ?? '')]);
        }
        return answer('Filled form');
      }
      case 'browser_wait_for': {
        const time = Math.max(0, Math.min(30, Number(args.time) || 0));
        if (time) await delay(time * 1000, undefined, { signal });
        const text = typeof args.text === 'string' ? args.text : typeof args.textGone === 'string' ? args.textGone : null;
        if (text !== null) {
          const deadline = Date.now() + 30_000;
          while ((await evaluate(`document.body?.innerText.includes(${JSON.stringify(text)})`)) !== (args.text !== undefined)) {
            if (Date.now() >= deadline) throw new Error('Timed out waiting for page text');
            await delay(160, undefined, { signal });
          }
        }
        return answer('Wait finished');
      }
      case 'browser_take_screenshot': {
        await visible(r, t, signal);
        if (revision(t) !== approvedRevision) throw new Error('The browser page changed before the action; retry on the current page');
        let clip;
        if (args.target) {
          const { model } = await send('DOM.getBoxModel', { backendNodeId: await resolveNode(args.target) });
          const [x, y, , , x1, y1] = model.border;
          const { cssLayoutViewport } = await send('Page.getLayoutMetrics');
          clip = { x: Math.max(0, x + cssLayoutViewport.pageX), y: Math.max(0, y + cssLayoutViewport.pageY), width: Math.max(1, x1 - x), height: Math.max(1, y1 - y), scale: 1 };
        } else if (args.fullPage) {
          const { cssContentSize } = await send('Page.getLayoutMetrics');
          clip = { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height, scale: 1 };
        }
        if (clip && clip.width * clip.height > 24_000_000) throw new Error('Screenshot is too large; capture the visible page or an element');
        const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: !!clip, ...(clip && { clip }) });
        return answer('Screenshot captured', [{ type: 'image', mime: 'image/png', data, name: 'screenshot' }]);
      }
      case 'browser_handle_dialog':
        await send('Page.handleJavaScriptDialog', { accept: args.accept === true, ...(typeof args.promptText === 'string' && { promptText: args.promptText }) });
        return answer('Handled dialog');
      case 'browser_file_upload':
        if (!t.chooser) throw new Error('Click the file input first');
        await send('DOM.setFileInputFiles', { backendNodeId: t.chooser, files: args.paths });
        t.chooser = null;
        return answer('Selected files for upload');
      case 'browser_evaluate': {
        const fn = String(args.function ?? '');
        if (!fn || fn.length > 8000) throw new Error('Provide a page JavaScript function of at most 8000 characters');
        const value = args.target ? await onNode(args.target, `function() { return (${fn})(this); }`, [], true) : await evaluate(`(${fn})()`, true);
        return answer((JSON.stringify(value) ?? 'undefined').slice(0, 16000));
      }
      default: throw new Error('Unsupported embedded browser operation');
    }
  }

  async function request(m) {
    if (m.action === 'network-policy') return setBlockPrivate(m.blockPrivate === true);
    const controller = new AbortController();
    const { target } = m;
    const id = target.turnId;
    if (ended.has(id)) throw new Error('Browser turn has ended');
    requests.set(m.id, { turnId: id, controller });
    try {
      const r = room(target.roomId);
      const signal = controller.signal;
      if (m.action === 'page') return info(leases.get(id)?.tab);
      // The tab a read would use, without taking, opening or loading one (a read-only turn's check); null: none open.
      if (m.action === 'peek') {
        const held = leases.get(id)?.tab;
        const t = held ?? r.active;
        return t ? { url: t.url ?? null, held: !!held } : null;
      }
      if (m.action === 'call') {
        if (!PRESENTATION_TOOLS.has(m.name) && !(m.name === 'browser_tabs' && ['new', 'select'].includes(m.args.action))) {
          return await call(r, target, m.name, m.args, m.revision, signal);
        }
        // A desktop has one visible browser pane. Calls needing that pane present its tabs one at a time.
        const result = presentation.then(() => {
          signal.throwIfAborted();
          return call(r, target, m.name, m.args, m.revision, signal);
        });
        presentation = result.catch(() => {});
        return await result;
      }
      if (m.action !== 'prepare') throw new Error('Unknown browser request');
      if (tabList(m.name, m.args) || (m.name === 'browser_tabs' && m.args.action === 'new')) return info(null);
      const explicit = m.name === 'browser_tabs' && (m.args.action === 'select' || m.args.action === 'close') && m.args.index !== undefined;
      // m.readOnly ({ host }: the site this member was last shown): a read-only turn's read opens no tab, and one it had
      // to wait for that now shows another site is let go at once, before anything loads (its first read would ask).
      const readOnly = m.readOnly && typeof m.readOnly === 'object' ? m.readOnly : null;
      const t = explicit ? r.tabs[m.args.index] : leases.get(id)?.tab ?? r.active ?? (readOnly ? null : add(r));
      if (!t) {
        if (readOnly) return { ...info(null), refused: 'empty' };
        throw new Error('No such browser tab');
      }
      const otherSite = readOnly ? (x) => { const host = webHost(x.url); return !!host && host !== readOnly.host; } : null;
      const acquired = await take(r, t, target, signal, otherSite);
      if (acquired === false) return { ...info(t), refused: 'shared' };
      try {
        await view(r, t);
        signal.throwIfAborted();
        return info(t);
      } catch (error) {
        if (acquired && leases.get(id) === acquired) releaseLease(id);
        throw error;
      }
    } finally {
      requests.delete(m.id);
      if (ended.has(id) && ![...requests.values()].some((entry) => entry.turnId === id)) releaseLease(id);
    }
  }

  async function removeRoom(id) {
    const r = rooms.get(id) ?? room(id);
    removed.add(id);
    for (const t of [...r.tabs]) await closeTab(r, t, false);
    rooms.delete(id);
    await session.fromPartition(r.partition).clearStorageData();
    fs.rmSync(path.join(folder, `${id}.json`), { force: true });
  }

  return { setLayout, ui, request, release, removeRoom, detach, cancel: (id) => requests.get(id)?.controller.abort() };
}

module.exports = { createEmbeddedBrowser };
