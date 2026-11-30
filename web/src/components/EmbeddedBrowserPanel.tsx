import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { BrowserAnnotation, BrowserAnnotationEvent, EmbeddedBrowserState } from '../../../shared/protocol.ts';
import { ATTACH_FILES_EVENT } from '../attachments.ts';
import { ADD_QUOTE_EVENT, type AddQuote, BROWSER_NOTE_EVENT, BROWSER_NOTES_CHANGED_EVENT, type BrowserNote, type BrowserNotesChanged, browserNoteFile } from '../composer-logic.ts';
import { usePrefs } from '../i18n.tsx';
import { Icon } from './Icon.tsx';

/**
 * A comment from annotation mode goes to that chat's composer: its screenshot as an attachment, and a quote naming the
 * page, what was picked and the screenshot's file name, with the comment as the quote's note.
 */
const stamp = () => new Date().toISOString().replace(/\D/g, '').slice(8, 17);
function attachPng(png: string, name: string) {
  const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
  window.dispatchEvent(new CustomEvent<File[]>(ATTACH_FILES_EVENT, { detail: [new File([bytes], name, { type: 'image/png' })] }));
}
function toComposer(a: BrowserAnnotation, lang: string) {
  const zh = lang === 'zh';
  const name = `${browserNoteFile(a.number)}${stamp()}.png`;
  if (a.png) attachPng(a.png, name);
  const kind = zh ? { element: '元素', area: '区域' }[a.kind] : { element: 'Element', area: 'Area' }[a.kind];
  const lines = [
    `${zh ? '网页批注' : 'Page note'} ${a.number}: ${a.title || a.url}`,
    a.title && a.url ? a.url : '',
    a.label ? `${kind}: ${a.label}` : kind,
    a.text ? `${zh ? '内容' : 'Content'}: ${a.text}` : '',
    a.png ? `${zh ? '截图' : 'Screenshot'}: ${name}` : '',
  ];
  const quote: AddQuote = { roomId: a.roomId, text: lines.filter(Boolean).join('\n'), note: a.comment, kind: 'browser', number: a.number };
  window.dispatchEvent(new CustomEvent<AddQuote>(ADD_QUOTE_EVENT, { detail: quote }));
}

type BrowserAction = Parameters<NonNullable<NonNullable<Window['harnessDesktop']>['browserAction']>>[1];

export function useEmbeddedBrowser(roomId: string | null, onError: (error: unknown) => void) {
  const desktop = window.harnessDesktop;
  const available = !!desktop?.browserAction;
  const { lang } = usePrefs();
  const [shownRoom, setShownRoom] = useState<string | null>(null);
  // Enlarged over the chat (and the members column): everything but the chat list.
  const [maximized, setMaximized] = useState(false);
  const [states, setStates] = useState<Record<string, EmbeddedBrowserState>>({});
  const viewport = useRef<HTMLDivElement>(null);
  const shown = available && roomId !== null && shownRoom === roomId;
  useEffect(() => {
    if (!shown) setMaximized(false);
  }, [shown]);
  const update = (state: EmbeddedBrowserState) => setStates((current) => ({ ...current, [state.roomId]: state }));
  useEffect(() => desktop?.onBrowserState?.(update), [desktop]);
  useEffect(() => desktop?.onBrowserReveal?.((requested) => {
    if (requested === roomId) setShownRoom(roomId);
  }), [desktop, roomId]);
  const langNow = useRef(lang);
  langNow.current = lang;
  useEffect(() => desktop?.onBrowserAnnotation?.((event: BrowserAnnotationEvent) => {
    if (event.action === 'add') toComposer(event, langNow.current);
    else if (event.action === 'screenshot') attachPng(event.png, `browser-screenshot-${stamp()}.png`);
    else window.dispatchEvent(new CustomEvent<BrowserNote>(BROWSER_NOTE_EVENT, { detail: event }));
  }), [desktop]);
  // The composer took a comment out, or sent them: the page's pins follow.
  useEffect(() => {
    const onChanged = (event: Event) => {
      const d = (event as CustomEvent<BrowserNotesChanged>).detail;
      if (!d) return;
      const call = 'sent' in d ? desktop?.browserAction?.(d.roomId, 'annotate-reset') : desktop?.browserAction?.(d.roomId, 'annotate-unpin', String(d.removed));
      void call?.catch(() => {});
    };
    window.addEventListener(BROWSER_NOTES_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(BROWSER_NOTES_CHANGED_EVENT, onChanged);
  }, [desktop]);
  // Annotation mode ends with the panel (hidden, or another chat shown).
  const annotatingElsewhere = Object.values(states)
    .filter((s) => s.tabs.some((tab) => tab.annotating) && !(shown && s.roomId === roomId))
    .map((s) => s.roomId)
    .join(' ');
  useEffect(() => {
    for (const id of annotatingElsewhere.split(' ').filter(Boolean)) void desktop?.browserAction?.(id, 'annotate-stop').catch(() => {});
  }, [annotatingElsewhere, desktop]);

  useLayoutEffect(() => {
    if (!desktop?.browserLayout) return;
    if (!roomId) { desktop.browserLayout(null); return; }
    const el = shown ? viewport.current : null;
    if (!el) { desktop.browserLayout({ roomId, bounds: null }); return; }
    let last = '';
    const sync = () => {
      const blocked = !!document.querySelector('.dialog-backdrop, .context-menu, .drawer-backdrop');
      const rect = el.getBoundingClientRect();
      const bounds = !blocked && rect.width && rect.height
        ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
      const next = JSON.stringify(bounds);
      if (next !== last) desktop.browserLayout?.({ roomId, bounds });
      last = next;
    };
    const resize = new ResizeObserver(sync);
    resize.observe(el);
    const overlays = new MutationObserver(sync);
    overlays.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('resize', sync);
    sync();
    return () => {
      resize.disconnect();
      overlays.disconnect();
      window.removeEventListener('resize', sync);
      desktop.browserLayout?.({ roomId, bounds: null });
    };
  }, [desktop, roomId, shown]);

  const act = (action: BrowserAction, value?: string) => {
    if (roomId) void desktop?.browserAction?.(roomId, action, value).then(update, onError);
  };
  return {
    available, shown, viewport, state: roomId ? states[roomId] : undefined, act, maximized, setMaximized,
    open: () => { setShownRoom(roomId); act('open'); },
    hide: () => setShownRoom(null),
  };
}

export function EmbeddedBrowserPanel({ browser, canMaximize }: { browser: ReturnType<typeof useEmbeddedBrowser>; canMaximize: boolean }) {
  const { lang, t } = usePrefs();
  const tr = (zh: string, en: string) => lang === 'zh' ? zh : en;
  const { state, act, viewport, hide, maximized, setMaximized } = browser;
  const sizeLabel = maximized ? tr('还原浏览器大小', 'Restore browser size') : tr('放大浏览器', 'Enlarge browser');
  const current = state?.tabs.find((tab) => tab.id === state.active);
  const annotateLabel = current?.annotating ? tr('退出批注', 'Stop annotating') : tr('批注', 'Annotate');
  const [address, setAddress] = useState('');
  useEffect(() => setAddress(current?.url === 'about:blank' ? '' : current?.url ?? ''), [current?.id, current?.url]);
  const label = tr('内置浏览器', 'Built-in browser');
  return (
    <aside className="embedded-browser" aria-label={label}>
      <div className="embedded-browser-tabs">
        <div role="tablist" aria-label={label}>
          {state?.tabs.map((tab) => <div className="embedded-browser-tab" key={tab.id}>
            <button type="button" role="tab" className={tab.id === state.active ? 'on' : ''} aria-selected={tab.id === state.active}
              title={tab.url} onClick={() => act('select', tab.id)}>{tab.title || (tab.url === 'about:blank' ? tr('新标签页', 'New tab') : tab.url)}</button>
            <button type="button" className="icon-btn" disabled={tab.busy} onClick={() => act('close', tab.id)} aria-label={tr('关闭标签页', 'Close tab')}><Icon name="x" size={13} /></button>
          </div>)}
        </div>
        <button type="button" className="icon-btn" aria-label={tr('新标签页', 'New tab')} onClick={() => act('new')}><Icon name="plus" /></button>
        {canMaximize && <button type="button" className="icon-btn" aria-label={sizeLabel} title={sizeLabel} aria-pressed={maximized}
          onClick={() => setMaximized(!maximized)}><Icon name={maximized ? 'minimize' : 'maximize'} /></button>}
        <button type="button" className="icon-btn" aria-label={tr('收起浏览器', 'Hide browser')} onClick={hide}><Icon name="sidebarRight" /></button>
      </div>
      <form className="embedded-browser-address" onSubmit={(event) => {
        event.preventDefault();
        const value = address.trim();
        if (value) act('navigate', value.includes('://') ? value : `https://${value}`);
      }}>
        <button type="button" className="icon-btn" aria-label={tr('后退', 'Back')} disabled={!current || current.busy} onClick={() => act('back')}><Icon name="chevronLeft" /></button>
        <button type="button" className="icon-btn" aria-label={tr('重新加载', 'Reload')} disabled={!current || current.busy} onClick={() => act('reload')}><Icon name="refresh" /></button>
        <button type="button" className={`icon-btn${current?.annotating ? ' is-on' : ''}`} aria-pressed={!!current?.annotating}
          aria-label={annotateLabel} title={annotateLabel} disabled={!current || current.busy || current.url === 'about:blank'}
          onClick={() => act(current?.annotating ? 'annotate-stop' : 'annotate', lang)}><Icon name="annotate" /></button>
        <input aria-label={tr('网页地址', 'Address')} placeholder="https://" value={address} onChange={(event) => setAddress(event.target.value)} />
        <button type="submit" disabled={!address.trim() || current?.busy}>{tr('前往', 'Go')}</button>
      </form>
      <div className="embedded-browser-viewport" ref={viewport}>
        {(!current || current.url === 'about:blank') && (
          <div className="embedded-browser-welcome">
            <span className="embedded-browser-welcome-mark"><Icon name="globe" size={28} /></span>
            <h2>{t('settings.browserWhich')}</h2>
            <p>{tr('在上方输入网址，即可打开网页。', 'Enter an address above to open a page.')}</p>
          </div>
        )}
      </div>
    </aside>
  );
}
