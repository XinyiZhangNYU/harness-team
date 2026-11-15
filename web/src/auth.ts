// The access token and the attachment view key. The launch link hands them over in the URL fragment (`#ht=…&hv=…`);
// they are kept in this origin's storage, which, unlike a cookie, is not shared with other ports of the same host.

const TOKEN_KEY = 'ht.token';
const VIEW_KEY = 'ht.view';

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage blocked: the keys last as long as this page
  }
}

let token = read(TOKEN_KEY);
let view = read(VIEW_KEY);

if (typeof location !== 'undefined') {
  const hash = new URLSearchParams(location.hash.slice(1));
  const t = hash.get('ht');
  if (t) {
    token = t;
    view = hash.get('hv');
    write(TOKEN_KEY, t);
    if (view) write(VIEW_KEY, view);
    history.replaceState(history.state, '', location.pathname + location.search);
  }
}

export function authHeaders(): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

/** WebSocket subprotocols: the page's own, then the token (a browser cannot set headers on a WebSocket). */
export function wsProtocols(): string[] {
  return token ? ['ht', `ht.token.${token}`] : ['ht'];
}

/** Query string that lets an `<img>` or a download link read an attachment. */
export function viewQuery(): string {
  return view ? `?k=${encodeURIComponent(view)}` : '';
}
