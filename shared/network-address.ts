import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

/** Loopback, private, link-local, shared (CGNAT), multicast and reserved addresses. 198.18.0.0/15 stays reachable: proxies with fake IPs use it. */
export function blockedAddress(address: string): boolean {
  let a = address.toLowerCase().replace(/^\[|\]$/g, '');
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) a = mapped[1]!;
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    a = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  const v = isIP(a);
  if (v === 4) {
    const [x, y, z] = a.split('.').map(Number) as [number, number, number];
    return (
      x === 0 || x === 10 || x === 127 || x >= 224 ||
      (x === 100 && y >= 64 && y <= 127) ||
      (x === 169 && y === 254) ||
      (x === 172 && y >= 16 && y <= 31) ||
      (x === 192 && y === 168) ||
      (x === 192 && y === 0 && z === 0) ||
      // The fake-IP range is left out: a proxy's own TUN address sits there too.
      (!(x === 198 && (y === 18 || y === 19)) && ownAddresses().has(a))
    );
  }
  if (v === 6) {
    const g = ipv6Groups(a);
    if (!g) return true;
    // NAT64 (64:ff9b::/96) and 6to4 (2002::/16) carry an IPv4 address that a gateway may route to.
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return blockedAddress(v4Of(g[6]!, g[7]!));
    if (g[0] === 0x2002) return blockedAddress(v4Of(g[1]!, g[2]!));
    const first = g[0]!;
    if (first === 0 || (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00) return true;
    // This computer's own global address reaches the services that listen on every interface.
    return ownAddresses().has(g.map((x) => x.toString(16)).join(':'));
  }
  return true;
}

function v4Of(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** The eight groups of an IPv6 address (with an IPv4 tail folded in), or null. */
function ipv6Groups(a: string): number[] | null {
  let text = a;
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const [p, q, r, s] = tail[1]!.split('.').map(Number) as [number, number, number, number];
    text = text.slice(0, -tail[1]!.length) + `${((p << 8) | q).toString(16)}:${((r << 8) | s).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 2 ? fill < 0 : fill !== 0) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? fill : 0).fill('0'), ...rest].map((x) => parseInt(x, 16));
  return groups.length === 8 && groups.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? groups : null;
}

let own: { at: number; set: Set<string> } | null = null;
/** This computer's addresses (IPv6 as normalised groups), refreshed every minute. */
function ownAddresses(): Set<string> {
  if (own && Date.now() - own.at < 60_000) return own.set;
  const set = new Set<string>();
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const n of list ?? []) {
        if (n.family === 'IPv4') {
          set.add(n.address);
          continue;
        }
        const g = ipv6Groups(n.address.toLowerCase().split('%')[0]!);
        if (g) set.add(g.map((x) => x.toString(16)).join(':'));
      }
    }
  } catch {
    // no interface list: only the fixed ranges apply
  }
  own = { at: Date.now(), set };
  return set;
}

export const localHostname = (host: string) => /^localhost$|\.(?:localhost|local|internal)$/.test(host.toLowerCase().replace(/\.+$/, ''));
