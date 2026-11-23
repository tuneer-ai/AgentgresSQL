/**
 * Outbound HTTP from tools in an enforced tenant, where tool definitions (and the URLs a model fills
 * in) come from people other than whoever runs the executor.
 *
 *  - Only http and https.
 *  - No loopback, private, link-local, carrier-grade NAT or multicast addresses: the cloud metadata
 *    service, the database, the gateway and studio, other internal services. A host the operator lists
 *    in AGENTSQL_HTTP_ALLOW (comma-separated host names) is exempt.
 *  - The address checked is the address connected to: names are resolved once and the connection is
 *    pinned to the result (no DNS rebinding between the check and the request).
 *  - Redirects are followed here, at most five, each hop checked the same way; when a redirect leaves
 *    the original host, the tool's own headers (which may carry secrets) are dropped.
 *
 * Open tenants keep plain fetch.
 */
import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';
import { Agent, fetch as undiciFetch } from 'undici';

const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) blocked.addSubnet(a, p, 'ipv4');
// (IPv4-mapped and NAT64 addresses are judged by the IPv4 address inside them, below: a BlockList
// rule for ::ffff:0:0/96 would match every IPv4 address)
for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8], ['64:ff9b:1::', 48],
  ['100::', 64], ['2001:db8::', 32]] as const) {
  blocked.addSubnet(a, p, 'ipv6');
}

/** Is this an address a tool may connect to? (IPv4-mapped IPv6 is judged as IPv4.) */
export function publicAddress(ip: string): boolean {
  if (ownAddresses().has(ip.toLowerCase())) return false;   // the executor's own interfaces
  // IPv4 inside IPv6: mapped (::ffff:), compatible (::), ::ffff:0: (SIIT), NAT64 (64:ff9b::) — judged as the IPv4 address
  const mapped = /^(?:::ffff:|::|::ffff:0:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return publicAddress(mapped[1]);
  const hex = /^(?:::ffff:|::|::ffff:0:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);   // the same, written in hex
  if (hex) {
    const n = ((parseInt(hex[1], 16) << 16) >>> 0) + parseInt(hex[2], 16);
    return publicAddress([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'));
  }
  const sixto4 = /^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/i.exec(ip);   // 6to4 carries an IPv4 address too
  if (sixto4) {
    const n = ((parseInt(sixto4[1], 16) << 16) >>> 0) + parseInt(sixto4[2], 16);
    if (!publicAddress([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'))) return false;
  }
  const fam = net.isIP(ip);
  if (!fam) return false;
  return !blocked.check(ip, fam === 4 ? 'ipv4' : 'ipv6');
}

let own: Set<string> | undefined;
function ownAddresses(): Set<string> {
  if (!own) {
    own = new Set<string>();
    for (const list of Object.values(os.networkInterfaces())) for (const i of list ?? []) own.add(i.address.toLowerCase());
  }
  return own;
}

const allowedHosts = () => new Set((process.env.AGENTSQL_HTTP_ALLOW ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean));

export class EgressError extends Error {}

function lookup(host: string, options: any, cb: any) {
  dns.lookup(host, { all: true }, (err, addrs) => {
    if (err) return cb(err);
    const exempt = allowedHosts().has(host.toLowerCase());
    const ok = (addrs as dns.LookupAddress[]).filter((a) => exempt || publicAddress(a.address));
    if (!ok.length) return cb(Object.assign(new EgressError(`${host} resolves to a private or local address; tools may not reach it (AGENTSQL_HTTP_ALLOW lists exceptions)`), { code: 'EAGENTSQL_EGRESS' }));
    if (options?.all) cb(null, ok);
    else cb(null, ok[0].address, ok[0].family);
  });
}

let agent: Agent | undefined;
const pinned = () => (agent ??= new Agent({ connect: { lookup } as any }));

function checkUrl(u: URL) {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new EgressError(`only http and https: ${u.protocol}`);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && !allowedHosts().has(host.toLowerCase()) && !publicAddress(host)) {
    throw new EgressError(`${host} is a private or local address; tools may not reach it (AGENTSQL_HTTP_ALLOW lists exceptions)`);
  }
}

/**
 * fetch for a tool. `toolHeaders` are the headers the tool's definition set (dropped when a redirect
 * leaves the first host). `fetchImpl` replaces the network in tests; then names aren't pinned.
 */
export async function toolFetch(url: string, init: RequestInit, opts: { enforced: boolean; toolHeaders?: string[]; fetchImpl?: typeof fetch }): Promise<Response> {
  if (!opts.enforced) return (opts.fetchImpl ?? fetch)(url, init);
  let u = new URL(url);
  const first = u.origin;
  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;
  let headers = { ...(init.headers as Record<string, string>) };
  for (let hop = 0; hop <= 5; hop++) {
    checkUrl(u);
    const res = opts.fetchImpl
      ? await opts.fetchImpl(u.toString(), { ...init, method, body, headers, redirect: 'manual' })
      : (await undiciFetch(u.toString(), { ...(init as any), method, body, headers, redirect: 'manual', dispatcher: pinned() })) as unknown as Response;
    const loc = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !loc) return res;
    await res.body?.cancel().catch(() => {});
    const next = new URL(loc, u);
    // another origin (host, port or scheme: https to http too) gets neither the tool's headers nor,
    // on a 307/308, its body
    if (next.origin !== first) {
      if ((res.status === 307 || res.status === 308) && body != null) throw new EgressError('a redirect to another origin would resend the request body');
      for (const h of opts.toolHeaders ?? []) {
        for (const k of Object.keys(headers)) if (k.toLowerCase() === h.toLowerCase()) delete headers[k];
      }
    }
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) { method = 'GET'; body = undefined; }
    u = next;
  }
  throw new EgressError('too many redirects');
}
