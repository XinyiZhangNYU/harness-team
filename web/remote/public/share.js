// Opens a shared chat: /s/<id>#<key>. The relay keeps only the encrypted page; the key is in the fragment, which the
// browser never sends. The page is decrypted here (AES-GCM, gzip inside) and shown in a sandboxed frame: no scripts,
// an origin of its own, nothing it could reach.
(async () => {
  const zh = (navigator.language || '').toLowerCase().startsWith('zh');
  const state = document.getElementById('state');
  const say = (zhText, enText) => { state.textContent = zh ? zhText : enText; };
  say('正在打开分享的会话…', 'Opening the shared chat…');
  const id = location.pathname.split('/')[2] || '';
  const key = location.hash.slice(1);
  const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
  if (!/^[A-Za-z0-9_-]{22}$/.test(id) || !/^[A-Za-z0-9_-]{43}$/.test(key)) {
    say('这个链接不完整。', 'This link is incomplete.');
    return;
  }
  try {
    const res = await fetch(`/v1/share/${id}`, { cache: 'no-store', credentials: 'omit' });
    if (res.status === 404) {
      say('这个分享已过期或已被删除。', 'This shared chat has expired or was removed.');
      return;
    }
    if (!res.ok) throw new Error(String(res.status));
    const data = new Uint8Array(await res.arrayBuffer());
    const k = await crypto.subtle.importKey('raw', fromB64u(key), 'AES-GCM', false, ['decrypt']);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12) }, k, data.slice(12));
    const html = await new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
    const title = /<title>([^<]*)<\/title>/i.exec(html);
    if (title) document.title = new DOMParser().parseFromString(title[1], 'text/html').documentElement.textContent || document.title;
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.title = document.title;
    frame.srcdoc = html;
    state.remove();
    document.body.append(frame);
  } catch {
    say('无法打开这个分享：链接可能不完整，或内容已损坏。', 'Could not open this shared chat: the link may be incomplete, or the content is damaged.');
  }
})();
