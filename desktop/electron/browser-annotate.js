// Annotation mode of the built-in browser, run in an isolated world of the page (embedded-browser.cjs). Behaves like
// Codex's Annotate (observed in its desktop app):
// - Hover outlines a link, a control, an image or an element with a role (itself), or the nearest container of blank
//   space; plain text shows no outline, and a click on it picks its paragraph. A click puts a pin where it was.
// - A drag outlines an area (dashed); the pin goes where it was released.
// - A one-line comment field opens beside the pin (✓ once something is typed): Enter adds, Shift+Enter is a new line,
//   Esc cancels it, or leaves the mode when nothing is open. Holding Space lets the page be used meanwhile.
// - Added pins are numbered (across the chat's pages, by the host) and show their comment on hover; clicking one edits
//   or deletes it.
// - A bar at the bottom (draggable): "Annotating · N", screenshot of the page, hide the pins, hold to see the page
//   without them, discard all (asks first), send, leave.
// Everything the user does goes to the host through next(), one event at a time. Pins stay (hidden) when the mode
// ends and show again when it starts on the same page. Built with DOM calls and CSSOM only (pages may forbid inline
// markup and styles), in a closed shadow root so the page's styles do not reach it.
(() => {
  if (globalThis.__htAnnotate) return;
  const TEXT = {
    zh: {
      placeholder: '添加批注', add: '添加', save: '保存', cancel: '取消', remove: '删除批注', busy: '正在批注',
      shot: '截取屏幕截图', hide: '隐藏标记', show: '显示标记', peek: '按住查看原始页面', discard: '丢弃批注', send: '发送',
      exit: '退出批注模式', move: '拖动', ask: '丢弃所有待处理的批注？', drop: '放弃',
    },
    en: {
      placeholder: 'Add a comment', add: 'Add', save: 'Save', cancel: 'Cancel', remove: 'Delete annotation', busy: 'Annotating',
      shot: 'Take a screenshot', hide: 'Hide markers', show: 'Show markers', peek: 'Hold to see the original page', discard: 'Discard annotations',
      send: 'Send', exit: 'Exit annotation mode', move: 'Drag', ask: 'Discard all pending annotations?', drop: 'Discard',
    },
  };
  const COLOR = '#ea580c';
  const BLUE = '#2563eb';
  const FONT = '13px/1.45 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif';
  const CONTROL = 'a[href],button,input,select,textarea,label,summary,img,svg,video,canvas,picture,iframe,[role=button],[role=link],[role=tab],[role=checkbox],[role=radio],[role=switch],[role=menuitem],[role=option],[contenteditable=""],[contenteditable=true]';
  const MAX_TEXT = 2000;
  const SVG = 'http://www.w3.org/2000/svg';
  const ICONS = {
    check: 'M5 12l5 5L20 7',
    camera: 'M4 8h3l2-3h6l2 3h3v11H4zM12 10a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z',
    eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
    peek: 'M3 3h7v7H3zM14 14h7v7h-7zM14 3h7v7M3 14v7h7',
    trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
    send: 'M12 19V5M6 11l6-6 6 6',
    x: 'M18 6L6 18M6 6l12 12',
    grip: 'M9 6h.01M9 12h.01M9 18h.01M15 6h.01M15 12h.01M15 18h.01',
  };

  let L = TEXT.zh;
  let on = false;
  let host = null;
  let root = null;
  let layer = null;
  let pinsLayer = null;
  let hoverBox = null;
  let pickBox = null;
  let dragBox = null;
  let bar = null;
  let barCount = null;
  let barHide = null;
  let barSend = null;
  let pop = null;
  let tip = null;
  let draftPin = null;
  let modal = null;
  let press = null;
  let drag = false;
  let pending = null;
  let skipClick = false;
  let suspended = false;
  let waiter = null;
  const queue = [];
  const pins = new Map();
  let count = 0;
  let pinsHidden = false;

  const make = (tag, css, text) => {
    const e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (text) e.textContent = text;
    return e;
  };
  const icon = (d, size = 16) => {
    const s = document.createElementNS(SVG, 'svg');
    for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) s.setAttribute(k, String(v));
    const p = document.createElementNS(SVG, 'path');
    p.setAttribute('d', d);
    s.append(p);
    return s;
  };
  const button = (label, d, css) => {
    const b = make('button', `display:grid;place-items:center;flex:none;padding:0;border:0;cursor:pointer;font:inherit;${css}`);
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label);
    if (d) b.append(icon(d));
    return b;
  };
  const inside = (event) => !!host && event.composedPath().includes(host);
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const isRoot = (e) => !e || e === document.body || e === document.documentElement;
  const emit = (event) => {
    if (waiter) { const w = waiter; waiter = null; w(event); }
    else if (event) queue.push(event);
  };
  const shielded = (field) => {
    for (const type of ['keyup', 'keypress', 'beforeinput', 'input']) field.addEventListener(type, (event) => event.stopPropagation());
  };

  function place(box, rect) {
    box.style.left = `${rect.left + scrollX - 2}px`;
    box.style.top = `${rect.top + scrollY - 2}px`;
    box.style.width = `${Math.max(0, rect.width)}px`;
    box.style.height = `${Math.max(0, rect.height)}px`;
    box.style.display = 'block';
  }
  /** Left / top for a floating box of `w`×`h` beside a page point, inside the window. */
  function beside(point, w, h, gap = 18) {
    const vx = point.x - scrollX;
    const vy = point.y - scrollY;
    const left = vx + gap + w <= innerWidth - 8 ? vx + gap : Math.max(8, vx - gap - w);
    const top = Math.min(Math.max(8, vy - 17), innerHeight - 8 - h);
    return { left: left + scrollX, top: top + scrollY };
  }

  /** The text node whose characters are under the point, if any. */
  function textAt(x, y) {
    const r = document.caretRangeFromPoint?.(x, y);
    const node = r?.startContainer;
    if (!node || node.nodeType !== 3 || !node.textContent.trim() || (host && host.contains(node))) return null;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const b of range.getClientRects()) if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom) return node;
    return null;
  }
  /** What is under a point: a control (itself); text (its paragraph, outlined only once picked); else the element there. */
  function target(x, y) {
    let e = document.elementFromPoint(x, y);
    if (isRoot(e) || e === host) return null;
    if (e instanceof SVGElement && e.ownerSVGElement) {
      while (e.ownerSVGElement) e = e.ownerSVGElement;
    }
    const control = e.closest(CONTROL);
    if (control && !isRoot(control)) return { el: control, text: false };
    const node = textAt(x, y);
    if (node) {
      let b = node.parentElement;
      while (b && !isRoot(b.parentElement) && getComputedStyle(b).display === 'inline') b = b.parentElement;
      return isRoot(b) ? null : { el: b, text: true };
    }
    return { el: e, text: false };
  }
  function describe(e) {
    const tag = e.tagName.toLowerCase();
    const role = e.getAttribute('role');
    const type = tag === 'input' ? `input[type=${(e.getAttribute('type') || 'text').toLowerCase()}]` : role ? `${tag}[role=${role}]` : tag;
    const field = /^(input|textarea|select)$/.test(tag);
    const name = clean(e.getAttribute('aria-label') || e.getAttribute('alt') || e.getAttribute('title') || e.getAttribute('placeholder') || (field ? '' : e.innerText)).slice(0, 80);
    // What the user typed into fields is not taken.
    const text = field ? '' : clean(e.innerText).slice(0, MAX_TEXT);
    return { label: name ? `${type} “${name}”` : type, text };
  }

  function setCount(n) {
    count = Math.max(0, n);
    barCount.textContent = `${L.busy} · ${count}`;
    barSend.disabled = count === 0;
    barSend.style.opacity = count === 0 ? '.45' : '1';
  }

  // ---- pins ----
  function pinElement(label, point) {
    const p = make('div', `position:absolute;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50% 50% 50% 2px;background:${COLOR};color:#fff;font:600 11px/22px system-ui,sans-serif;text-align:center;box-shadow:0 1px 4px rgba(0,0,0,.35);pointer-events:auto;cursor:pointer;`, label);
    p.style.left = `${point.x}px`;
    p.style.top = `${point.y}px`;
    return p;
  }
  function addPin(n, point, comment) {
    const el = pinElement(String(n), point);
    const entry = { n, point, comment, el };
    el.addEventListener('mouseenter', () => {
      if (pop || !entry.comment) return;
      tip = make('div', `position:absolute;width:max-content;max-width:260px;padding:6px 8px;border-radius:6px;background:#111827;color:#f9fafb;font:${FONT};white-space:pre-wrap;overflow-wrap:anywhere;box-shadow:0 4px 14px rgba(0,0,0,.3);pointer-events:none;`, entry.comment);
      layer.append(tip);
      const at = beside(point, tip.offsetWidth, tip.offsetHeight, 16);
      tip.style.left = `${at.left}px`;
      tip.style.top = `${at.top}px`;
    });
    el.addEventListener('mouseleave', () => { tip?.remove(); tip = null; });
    el.addEventListener('click', () => { if (!pending && !pop && !modal) editPin(entry); });
    pins.set(n, entry);
    pinsLayer.append(el);
  }
  function removePin(n) {
    const entry = pins.get(n);
    if (!entry) return false;
    tip?.remove();
    tip = null;
    entry.el.remove();
    pins.delete(n);
    return true;
  }
  function clearPins() {
    for (const n of [...pins.keys()]) removePin(n);
  }

  // ---- comment fields ----
  /**
   * A comment field that starts as one line and grows. A new comment has ✓ (shown once there is text); a saved one
   * has delete, Cancel and Save. Enter saves, Shift+Enter is a new line, Esc cancels.
   */
  function commentBox(initial, onSave, onCancel, onRemove) {
    const box = make('div', `position:absolute;display:flex;flex-direction:column;gap:6px;width:280px;box-sizing:border-box;padding:6px 6px 6px 10px;border-radius:18px;background:#fff;color:#111827;font:${FONT};box-shadow:0 4px 18px rgba(0,0,0,.22);border:1px solid rgba(0,0,0,.08);pointer-events:auto;`);
    const row = make('div', 'display:flex;align-items:flex-end;gap:6px;');
    const field = make('textarea', 'flex:1;min-width:0;height:22px;max-height:120px;margin:0;padding:2px 0;border:0;outline:none;resize:none;background:transparent;font:inherit;color:inherit;overflow-y:auto;');
    field.placeholder = L.placeholder;
    field.rows = 1;
    field.value = initial;
    const done = button(L.add, ICONS.check, 'width:26px;height:26px;border-radius:50%;background:#111827;color:#fff;');
    const grow = () => {
      field.style.height = '22px';
      field.style.height = `${Math.min(120, field.scrollHeight)}px`;
      done.style.display = field.value.trim() ? 'grid' : 'none';
    };
    field.addEventListener('input', grow);
    field.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); onCancel(); }
      else if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); onSave(field.value); }
    });
    shielded(field);
    done.addEventListener('click', () => onSave(field.value));
    row.append(field);
    if (!onRemove) row.append(done);
    box.append(row);
    if (onRemove) {
      const actions = make('div', 'display:flex;align-items:center;gap:6px;');
      const trash = button(L.remove, ICONS.trash, 'width:26px;height:26px;border-radius:50%;background:transparent;color:#6b7280;margin-right:auto;');
      trash.addEventListener('click', onRemove);
      const cancel = make('button', 'padding:3px 10px;border:1px solid #d1d5db;border-radius:14px;background:#fff;color:#374151;font:inherit;cursor:pointer;', L.cancel);
      cancel.type = 'button';
      cancel.addEventListener('click', onCancel);
      const save = make('button', 'padding:3px 12px;border:0;border-radius:14px;background:#111827;color:#fff;font:inherit;cursor:pointer;', L.save);
      save.type = 'button';
      save.addEventListener('click', () => onSave(field.value));
      actions.append(trash, cancel, save);
      box.append(actions);
    }
    layer.append(box);
    grow();
    return { box, field };
  }
  function show(box, field, point) {
    const p = beside(point, box.offsetWidth, box.offsetHeight);
    box.style.left = `${p.left}px`;
    box.style.top = `${p.top}px`;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  }
  function openField() {
    draftPin = pinElement('', pending.point);
    layer.append(draftPin);
    const { box, field } = commentBox('', (v) => void submit(v), () => drop());
    pop = box;
    show(box, field, pending.point);
  }
  /** A saved pin: edit its comment or delete it (both reach the composer through the host). */
  function editPin(entry) {
    tip?.remove();
    tip = null;
    const close = () => { pop?.remove(); pop = null; };
    const { box, field } = commentBox(entry.comment, (v) => {
      entry.comment = v.trim().slice(0, 4000);
      close();
      emit({ type: 'edit', number: entry.n, comment: entry.comment });
    }, close, () => {
      close();
      removePin(entry.n);
      setCount(count - 1);
      emit({ type: 'remove', number: entry.n });
    });
    pop = box;
    show(box, field, entry.point);
  }

  function choose(kind, rect, point, info) {
    hoverBox.style.display = 'none';
    pending = { kind, rect, point, ...info };
    place(pickBox, rect);
    pickBox.style.borderStyle = kind === 'area' ? 'dashed' : 'solid';
    openField();
  }
  /** Closes whatever field is open (a new comment is dropped). */
  function drop() {
    pending = null;
    pop?.remove();
    pop = null;
    draftPin?.remove();
    draftPin = null;
    pickBox.style.display = 'none';
  }
  async function submit(comment) {
    if (!pending) return;
    const p = pending;
    p.comment = comment.trim().slice(0, 4000);
    pop?.remove();
    pop = null;
    await frame();
    const pad = 24;
    const capture = { x: Math.max(0, Math.floor(p.rect.left - pad)), y: Math.max(0, Math.floor(p.rect.top - pad)) };
    capture.width = Math.max(1, Math.min(innerWidth, Math.ceil(p.rect.right + pad)) - capture.x);
    capture.height = Math.max(1, Math.min(innerHeight, Math.ceil(p.rect.bottom + pad)) - capture.y);
    emit({ type: 'add', kind: p.kind, label: p.label || '', text: p.text || '', comment: p.comment, capture });
  }
  /** After the host's screenshot: the pin gets its number. */
  function captured(n, total) {
    if (!pending) return;
    const p = pending;
    drop();
    addPin(Number(n), p.point, p.comment);
    setCount(Number(total) || count + 1);
  }

  // ---- the bar ----
  async function screenshot() {
    if (pending || pop || modal) return;
    bar.style.visibility = 'hidden';
    hoverBox.style.display = 'none';
    await frame();
    emit({ type: 'screenshot', capture: { x: 0, y: 0, width: innerWidth, height: innerHeight } });
  }
  /** After the host's screenshot of the page. */
  function shown() {
    bar.style.visibility = 'visible';
  }
  function confirmDiscard() {
    if (modal || count === 0) return;
    modal = make('div', 'position:fixed;inset:0;display:grid;place-items:center;background:rgba(0,0,0,.35);pointer-events:auto;');
    const card = make('div', `width:300px;padding:18px;border-radius:12px;background:#fff;color:#111827;font:${FONT};box-shadow:0 10px 30px rgba(0,0,0,.3);`);
    const q = make('div', 'font-size:14px;font-weight:600;margin-bottom:16px;', L.ask);
    const row = make('div', 'display:flex;justify-content:flex-end;gap:8px;');
    const cancel = make('button', 'padding:5px 14px;border:1px solid #d1d5db;border-radius:8px;background:#fff;color:#374151;font:inherit;cursor:pointer;', L.cancel);
    const yes = make('button', 'padding:5px 14px;border:0;border-radius:8px;background:#dc2626;color:#fff;font:inherit;cursor:pointer;', L.drop);
    cancel.type = 'button';
    yes.type = 'button';
    const close = () => { modal?.remove(); modal = null; };
    cancel.addEventListener('click', close);
    yes.addEventListener('click', () => {
      close();
      drop();
      clearPins();
      setCount(0);
      emit({ type: 'discard' });
    });
    modal.addEventListener('keydown', (event) => { event.stopPropagation(); if (event.key === 'Escape') close(); });
    row.append(cancel, yes);
    card.append(q, row);
    modal.append(card);
    root.append(modal);
    cancel.focus();
  }
  function buildBar() {
    bar = make('div', `position:fixed;left:50%;bottom:16px;transform:translateX(-50%);display:flex;align-items:center;gap:2px;padding:4px;border-radius:18px;background:#111827;color:#f9fafb;font:${FONT};box-shadow:0 4px 18px rgba(0,0,0,.3);pointer-events:auto;user-select:none;`);
    const plain = 'width:28px;height:28px;border-radius:50%;background:transparent;color:inherit;';
    const hoverable = (b, rest = 'transparent') => {
      b.addEventListener('mouseenter', () => { if (!b.disabled) b.style.background = rest === 'transparent' ? 'rgba(255,255,255,.14)' : '#1d4ed8'; });
      b.addEventListener('mouseleave', () => { b.style.background = rest; });
      return b;
    };
    const grip = button(L.move, ICONS.grip, `${plain}cursor:grab;color:#9ca3af;`);
    grip.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      grip.setPointerCapture(event.pointerId);
      const r = bar.getBoundingClientRect();
      const dx = event.clientX - r.left;
      const dy = event.clientY - r.top;
      const follow = (e) => {
        bar.style.transform = 'none';
        bar.style.bottom = 'auto';
        bar.style.left = `${Math.min(Math.max(0, e.clientX - dx), innerWidth - r.width)}px`;
        bar.style.top = `${Math.min(Math.max(0, e.clientY - dy), innerHeight - r.height)}px`;
      };
      const end = () => { grip.removeEventListener('pointermove', follow); grip.removeEventListener('pointerup', end); };
      grip.addEventListener('pointermove', follow);
      grip.addEventListener('pointerup', end);
    });
    barCount = make('span', 'margin:0 6px 0 2px;white-space:nowrap;');
    const shot = hoverable(button(L.shot, ICONS.camera, plain));
    shot.addEventListener('click', () => void screenshot());
    barHide = hoverable(button(L.hide, ICONS.eye, plain));
    barHide.addEventListener('click', () => {
      pinsHidden = !pinsHidden;
      pinsLayer.style.display = pinsHidden ? 'none' : 'block';
      barHide.title = pinsHidden ? L.show : L.hide;
      barHide.setAttribute('aria-label', barHide.title);
      barHide.style.opacity = pinsHidden ? '.6' : '1';
    });
    const peek = hoverable(button(L.peek, ICONS.peek, plain));
    const unpeek = () => { layer.style.visibility = 'visible'; };
    peek.addEventListener('pointerdown', () => { layer.style.visibility = 'hidden'; });
    peek.addEventListener('pointerup', unpeek);
    peek.addEventListener('pointerleave', unpeek);
    const discard = hoverable(button(L.discard, ICONS.trash, plain));
    discard.addEventListener('click', confirmDiscard);
    barSend = hoverable(button(L.send, ICONS.send, `width:28px;height:28px;border-radius:50%;background:${BLUE};color:#fff;margin-left:2px;`), BLUE);
    barSend.addEventListener('click', () => { if (count > 0 && !pending && !pop) emit({ type: 'send' }); });
    const exit = hoverable(button(L.exit, ICONS.x, plain));
    exit.addEventListener('click', () => stop());
    bar.append(grip, barCount, shot, barHide, peek, discard, barSend, exit);
  }

  // ---- page events ----
  function hover(event) {
    const t = target(event.clientX, event.clientY);
    // Plain text is outlined only once picked.
    if (!t?.el || t.text) { hoverBox.style.display = 'none'; return; }
    place(hoverBox, t.el.getBoundingClientRect());
  }
  const active = (event) => on && !suspended && !modal && !inside(event);
  const swallow = (event) => {
    if (!active(event)) return;
    event.stopImmediatePropagation();
    if (event.type === 'dragstart' || event.type === 'selectstart') event.preventDefault();
  };
  function down(event) {
    if (!active(event)) return;
    event.stopImmediatePropagation();
    event.preventDefault();
    tip?.remove();
    tip = null;
    if (pending || pop) { drop(); skipClick = true; return; }
    if (event.button !== 0) return;
    press = { x: event.clientX, y: event.clientY };
  }
  function move(event) {
    if (!active(event) || pending || pop) return;
    if (press && (drag || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4)) {
      drag = true;
      hoverBox.style.display = 'none';
      place(dragBox, new DOMRect(Math.min(press.x, event.clientX), Math.min(press.y, event.clientY), Math.abs(event.clientX - press.x), Math.abs(event.clientY - press.y)));
      return;
    }
    if (!press) hover(event);
  }
  function release(event) {
    if (!active(event)) return;
    event.stopImmediatePropagation();
    const p = press;
    press = null;
    if (!drag || !p) return;
    drag = false;
    dragBox.style.display = 'none';
    skipClick = true;
    const x = Math.min(p.x, event.clientX);
    const y = Math.min(p.y, event.clientY);
    const w = Math.abs(event.clientX - p.x);
    const h = Math.abs(event.clientY - p.y);
    if (w > 6 && h > 6) choose('area', new DOMRect(x, y, w, h), { x: event.clientX + scrollX, y: event.clientY + scrollY }, { label: `${Math.round(w)}×${Math.round(h)}`, text: '' });
  }
  function click(event) {
    if (!active(event)) return;
    event.stopImmediatePropagation();
    event.preventDefault();
    if (skipClick) { skipClick = false; return; }
    if (pending || pop || event.button !== 0) return;
    const t = target(event.clientX, event.clientY);
    if (t?.el) choose('element', t.el.getBoundingClientRect(), { x: event.clientX + scrollX, y: event.clientY + scrollY }, describe(t.el));
  }
  function key(event) {
    if (!on || inside(event) || modal) return;
    if (event.key === ' ' && !pending && !pop) {
      // Held Space: the page is used as usual until it is let go.
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!suspended) { suspended = true; hoverBox.style.display = 'none'; }
      return;
    }
    if (suspended) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (pending || pop) drop();
      else stop();
    }
  }
  function keyUp(event) {
    if (event.key === ' ' && suspended) { suspended = false; event.preventDefault(); event.stopImmediatePropagation(); }
  }

  const listeners = [
    ['pointerdown', swallow], ['pointerup', swallow], ['mousedown', down], ['mousemove', move], ['mouseup', release],
    ['click', click], ['dblclick', click], ['auxclick', swallow], ['dragstart', swallow], ['selectstart', swallow],
    ['keydown', key], ['keyup', keyUp],
  ];

  function build() {
    host = make('div', 'all:initial;position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647;');
    root = host.attachShadow({ mode: 'closed' });
    layer = make('div', 'position:absolute;left:0;top:0;width:0;height:0;pointer-events:none;');
    pinsLayer = make('div', 'position:absolute;left:0;top:0;width:0;height:0;');
    hoverBox = make('div', `position:absolute;display:none;box-sizing:content-box;border:2px solid ${COLOR};border-radius:3px;background:rgba(234,88,12,.06);pointer-events:none;`);
    pickBox = make('div', `position:absolute;display:none;box-sizing:content-box;border:2px solid ${COLOR};border-radius:3px;background:rgba(234,88,12,.1);pointer-events:none;`);
    dragBox = make('div', `position:absolute;display:none;box-sizing:content-box;border:2px dashed ${COLOR};background:rgba(234,88,12,.08);pointer-events:none;`);
    buildBar();
    layer.append(pinsLayer, hoverBox, pickBox, dragBox);
    root.append(layer, bar);
    // Clicks on the pins, fields and bar stay out of the page's own handlers.
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'keydown', 'keyup']) host.addEventListener(type, (event) => event.stopPropagation());
  }

  /** Starts (or shows again) the mode; `total` is how many comments the composer holds (0: the old pins go). */
  function start(lang, total) {
    L = TEXT[lang] || TEXT.zh;
    if (on) return true;
    on = true;
    if (!host) build();
    if (!Number(total)) clearPins();
    host.style.display = 'block';
    bar.style.visibility = 'visible';
    pinsLayer.style.display = pinsHidden ? 'none' : 'block';
    setCount(Number(total) || 0);
    if (!host.isConnected) document.documentElement.append(host);
    for (const [type, fn] of listeners) addEventListener(type, fn, true);
    return true;
  }
  /** Leaves the mode; the pins stay with the page (hidden) for the next time. */
  function stop() {
    if (!on) return;
    on = false;
    for (const [type, fn] of listeners) removeEventListener(type, fn, true);
    drop();
    modal?.remove();
    modal = null;
    tip?.remove();
    tip = null;
    if (host) host.style.display = 'none';
    hoverBox.style.display = 'none';
    dragBox.style.display = 'none';
    press = null;
    drag = false;
    suspended = false;
    queue.length = 0;
    emit(null);
  }
  /** The next thing the user did (an event), or null once the mode ends. */
  function next() {
    if (!on) return Promise.resolve(null);
    if (queue.length) return Promise.resolve(queue.shift());
    return new Promise((resolve) => { waiter = resolve; });
  }
  /** The host removed a comment (its quote was taken out of the composer). */
  function unpin(n) {
    if (removePin(Number(n)) && barCount) setCount(count - 1);
  }
  /** Everything was sent or discarded in the composer: no pins, count 0. */
  function reset() {
    clearPins();
    if (barCount) setCount(0);
  }

  globalThis.__htAnnotate = { start, stop, next, captured, shown, unpin, reset };
})();
