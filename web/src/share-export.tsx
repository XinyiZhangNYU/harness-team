import Markdown from 'react-markdown';
import { renderToStaticMarkup } from 'react-dom/server';
import remarkGfm from 'remark-gfm';
import type { AgentWithStatus, Message, Room, RuntimeDescriptor } from '../../shared/protocol.ts';
import { api } from './api.ts';
import { attachmentUrl } from './attachments.ts';

/**
 * "Share chat" (#12693): the chat's history as one self-contained web page, as it is when shared. The page has no
 * script and reaches nothing (its Content-Security-Policy allows only its own styles and embedded images), so whoever
 * opens it sees this chat's messages and nothing of Harness Team: no other chat, member settings or schedules, and no
 * way to act. What Harness Team stores is already redacted (API keys, passwords).
 *
 * As a file (saved here) or as a link (#12731): the page is gzipped and encrypted here (AES-GCM, a new key each time)
 * and put on the relay, which keeps only ciphertext; the key goes in the link's fragment. A link's page is at most
 * 10 MiB: past that the earliest messages are left out (the page says how many), never the latest.
 */
export interface ShareOptions {
  /** Members' tool calls, command output and approvals (they often hold local paths and code). */
  details: boolean;
  /** The user's image attachments, embedded. */
  images: boolean;
}

const PAGE = 500;
const IMAGE_MAX = 5 * 1024 * 1024;
const IMAGES_TOTAL_MAX = 25 * 1024 * 1024;
/** Images on a link's page (as data URLs; they hardly compress), leaving the rest of the 10 MiB to the text. */
const LINK_IMAGES_MAX = 8 * 1024 * 1024;
const DETAIL_MAX = 4000;
/** A share link's page, encrypted (the relay's limit). */
export const LINK_MAX_BYTES = 10 * 1024 * 1024;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const md = (text: string) =>
  renderToStaticMarkup(
    <Markdown remarkPlugins={[remarkGfm]} components={{ a: ({ node: _node, ...p }) => <a {...p} target="_blank" rel="noopener noreferrer" /> }}>
      {text}
    </Markdown>,
  );

/** What a share page is made from (read once, rendered as often as fitting the size needs). */
export interface ShareSource {
  room: Room;
  messages: Message[];
  agents: Map<string, AgentWithStatus>;
  labels: Map<string, string>;
  images: Map<string, string | null>;
}

/** Every message of the chat, oldest first, with who the members are. */
export async function readShareSource(room: Room, signal?: AbortSignal): Promise<ShareSource> {
  const messages: Message[] = [];
  let after = 0;
  for (;;) {
    const page = await api.messagesAfter(room.id, after, PAGE, signal);
    messages.push(...page);
    if (page.length < PAGE) break;
    after = page[page.length - 1]!.seq;
  }
  const [agents, runtimes] = await Promise.all([api.agents(), api.runtimes()]);
  return {
    room,
    messages,
    agents: new Map(agents.map((a) => [a.id, a])),
    labels: new Map(runtimes.map((r: RuntimeDescriptor) => [r.kind, r.label])),
    images: new Map(),
  };
}

async function dataUrl(id: string, signal?: AbortSignal): Promise<string | null> {
  const res = await fetch(attachmentUrl(id), { signal });
  if (!res.ok) return null;
  const blob = await res.blob();
  if (!blob.type.startsWith('image/') || blob.size > IMAGE_MAX) return null;
  return await new Promise<string | null>((resolve) => {
    const r = new FileReader();
    r.onload = () => resolve(typeof r.result === 'string' ? r.result : null);
    r.onerror = () => resolve(null);
    r.readAsDataURL(blob);
  });
}

/**
 * The page from message `from` on (the earlier ones left out, as the page says). Images are embedded newest first up to
 * `imagesMax`; the older ones past it show their name.
 */
export async function renderSharePage(
  src: ShareSource,
  opts: ShareOptions,
  lang: 'zh' | 'en',
  from = 0,
  signal?: AbortSignal,
  imagesMax = IMAGES_TOTAL_MAX,
): Promise<{ html: string; count: number }> {
  const zh = lang === 'zh';
  const time = (iso: string) => new Date(iso).toLocaleString(zh ? 'zh-CN' : 'en-US', { hourCycle: 'h23' });
  const embed = new Map<string, string>();
  if (opts.images) {
    let left = imagesMax;
    for (let i = src.messages.length - 1; i >= from; i--) {
      const m = src.messages[i]!;
      if (m.kind !== 'chat') continue;
      for (const a of m.attachments ?? []) {
        if (a.kind !== 'image') continue;
        if (!src.images.has(a.id)) src.images.set(a.id, await dataUrl(a.id, signal).catch(() => null));
        const url = src.images.get(a.id);
        if (url && url.length <= left) {
          embed.set(a.id, url);
          left -= url.length;
        }
      }
    }
  }
  const parts: string[] = [];
  let count = 0;
  for (const m of src.messages.slice(from)) {
    signal?.throwIfAborted();
    const agent = m.senderKind === 'agent' ? src.agents.get(m.senderId) : undefined;
    const who = m.senderKind === 'user' ? (zh ? '用户' : 'User') : agent ? agent.displayName || `@${agent.handle}` : zh ? '成员' : 'Member';
    const tag = agent ? src.labels.get(agent.runtimeKind) ?? agent.runtimeKind : '';
    if (m.kind === 'chat') {
      const body = m.body.trim();
      const files: string[] = [];
      for (const a of m.attachments ?? []) {
        const image = embed.get(a.id);
        files.push(image ? `<img class="att" src="${image}" alt="${esc(a.name)}">` : `<span class="file">${esc(a.name)}</span>`);
      }
      if (!body && !files.length) continue;
      count++;
      parts.push(
        `<article class="msg ${m.senderKind}"><div class="head"><span class="who">${esc(who)}</span>${tag ? `<span class="tag">${esc(tag)}</span>` : ''}<time>${esc(time(m.createdAt))}</time></div>`
        + `${body ? `<div class="body">${md(body)}</div>` : ''}${files.length ? `<div class="files">${files.join('')}</div>` : ''}</article>`,
      );
    } else if (opts.details && (m.kind === 'activity' || m.kind === 'approval')) {
      const meta = m.meta as { title?: string; detail?: string | null; decision?: string | null } | null;
      const title = meta?.title || m.body.split('\n')[0] || (m.kind === 'approval' ? (zh ? '审批' : 'Approval') : (zh ? '操作' : 'Activity'));
      const detail = (meta?.detail ?? (m.kind === 'activity' ? m.body : '')) || '';
      const outcome = m.kind === 'approval' && meta?.decision ? ` · ${meta.decision}` : '';
      parts.push(
        `<details class="act"><summary><span class="who">${esc(who)}</span> ${esc(title.slice(0, 300))}${esc(outcome)}</summary>`
        + `${detail ? `<pre>${esc(detail.length > DETAIL_MAX ? `${detail.slice(0, DETAIL_MAX)}\n…` : detail)}</pre>` : ''}</details>`,
      );
    }
  }
  const skipped = src.messages.slice(0, from).filter((m) => m.kind === 'chat').length;
  const title = `#${src.room.name}`;
  const sub = zh
    ? `${count} 条消息${skipped ? `（较早的 ${skipped} 条因大小限制未包含）` : ''} · 分享于 ${time(new Date().toISOString())}`
    : `${count} messages${skipped ? ` (${skipped} earlier ones left out for size)` : ''} · shared ${time(new Date().toISOString())}`;
  const html = `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<meta name="referrer" content="no-referrer">
<title>${esc(title)} · Harness Team</title>
<style>${CSS}</style>
</head>
<body>
<main>
<header><h1>${esc(title)}</h1><p>${esc(sub)}</p></header>
${parts.join('\n')}
<footer>Harness Team</footer>
</main>
</body>
</html>
`;
  return { html, count };
}

/** The whole chat as one page (the file to save). */
export async function shareRoomHtml(room: Room, opts: ShareOptions, lang: 'zh' | 'en', signal?: AbortSignal): Promise<{ html: string; count: number }> {
  return renderSharePage(await readShareSource(room, signal), opts, lang, 0, signal);
}

const toB64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** gzip, then AES-GCM with a new key: `iv ‖ ciphertext`, and the key for the link's fragment. */
async function seal(html: string): Promise<{ bytes: Uint8Array; key: string }> {
  const gz = new Uint8Array(await new Response(new Blob([html]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, gz));
  const bytes = new Uint8Array(12 + ct.length);
  bytes.set(iv);
  bytes.set(ct, 12);
  return { bytes, key: toB64u(raw) };
}

/**
 * The link's page, sealed, within LINK_MAX_BYTES: the whole chat when it fits; else the fewest earliest messages left
 * out (the newest kept), found by halving.
 */
export async function sealSharePage(src: ShareSource, opts: ShareOptions, lang: 'zh' | 'en', signal?: AbortSignal): Promise<{ bytes: Uint8Array; key: string; count: number; skipped: number }> {
  const at = async (from: number) => {
    const page = await renderSharePage(src, opts, lang, from, signal, LINK_IMAGES_MAX);
    return { ...(await seal(page.html)), count: page.count, skipped: src.messages.slice(0, from).filter((m) => m.kind === 'chat').length };
  };
  const whole = await at(0);
  if (whole.bytes.length <= LINK_MAX_BYTES) return whole;
  // The smallest `from` whose page fits.
  let lo = 1;
  let hi = src.messages.length - 1;
  let best: Awaited<ReturnType<typeof at>> | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const page = await at(mid);
    if (page.bytes.length <= LINK_MAX_BYTES) {
      best = page;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  if (!best) throw new Error(lang === 'zh' ? '最近的一条消息就超过了 10 MB，无法生成链接' : 'The latest message alone is over 10 MB; no link can be made');
  return best;
}

/** The file name the page is saved under: the chat's name and the day. */
export function shareFileName(room: Room): string {
  const day = new Date().toISOString().slice(0, 10);
  return `${room.name.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'chat'}-${day}.html`;
}

const CSS = `
:root{color-scheme:light dark;--bg:#fbfaf8;--card:#fff;--text:#1f1f23;--muted:#6b6b74;--line:#e7e5e1;--code:#f4f4f5;--user:#f3ede6;--accent:#9a3f1c}
@media (prefers-color-scheme:dark){:root{--bg:#17171a;--card:#1e1e22;--text:#ececef;--muted:#9a9aa3;--line:#2e2e34;--code:#26262b;--user:#2a2420;--accent:#e0a37f}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.6 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
main{max-width:820px;margin:0 auto;padding:32px 20px 48px}
header h1{margin:0;font-size:22px}
header p{margin:4px 0 24px;color:var(--muted);font-size:13px}
.msg{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 16px;margin:0 0 12px}
.msg.user{background:var(--user)}
.head{display:flex;align-items:baseline;gap:8px;margin-bottom:4px;font-size:13px}
.who{font-weight:600}
.tag{color:var(--accent);font-size:12px}
time{color:var(--muted);font-size:12px;margin-left:auto}
.body{overflow-wrap:anywhere}
.body>:first-child{margin-top:0}.body>:last-child{margin-bottom:0}
.body p{margin:.5em 0}
.body a{color:var(--accent)}
code{background:var(--code);padding:1px 5px;border-radius:4px;font:13px ui-monospace,Consolas,monospace}
pre{background:var(--code);padding:10px 12px;border-radius:8px;overflow:auto;font:13px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-word}
pre code{background:none;padding:0}
table{border-collapse:collapse;margin:.5em 0;display:block;overflow:auto}
th,td{border:1px solid var(--line);padding:4px 10px;text-align:left}
blockquote{margin:.5em 0;padding-left:12px;border-left:3px solid var(--line);color:var(--muted)}
.files{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.att{max-width:100%;max-height:420px;border-radius:8px;border:1px solid var(--line)}
.file{font-size:13px;padding:2px 8px;border:1px solid var(--line);border-radius:6px;color:var(--muted)}
details.act{margin:0 0 8px 12px;font-size:13px;color:var(--muted)}
details.act summary{cursor:pointer}
details.act pre{color:var(--text)}
footer{margin-top:32px;color:var(--muted);font-size:12px;text-align:center}
`;
