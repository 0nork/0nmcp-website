/**
 * Server-side fetch for URLs a visitor supplies (site scanners, audits).
 *
 * The scanners fetch whatever URL they are given, from inside our hosting
 * network. Before each hop this checks that the host resolves only to public
 * addresses (no loopback, private ranges, link-local/cloud metadata), and it
 * follows redirects itself so a public URL cannot bounce the request inward.
 */
import { lookup } from 'node:dns/promises'
import net from 'node:net'

export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BlockedUrlError'
  }
}

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((n, part) => (n << 8) + (Number(part) & 255), 0) >>> 0
}

function inV4(ip: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0
  return (v4ToInt(ip) & mask) === (v4ToInt(base) & mask)
}

export function isPrivateAddress(address: string): boolean {
  let ip = address.toLowerCase()
  if (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7))) ip = ip.slice(7)
  if (net.isIPv4(ip)) {
    return [
      ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
      ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
      ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
      ['224.0.0.0', 4], ['240.0.0.0', 4],
    ].some(([base, bits]) => inV4(ip, base as string, bits as number))
  }
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true
    const first = parseInt(ip.split(':')[0] || '0', 16)
    if ((first & 0xfe00) === 0xfc00) return true // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true // fe80::/10 link local
    if ((first & 0xff00) === 0xff00) return true // multicast
    if (ip.startsWith('64:ff9b:')) return true // NAT64 can reach v4 private space
    return false
  }
  return true // not an IP we understand: refuse
}

const ALLOWED_PORTS = new Set(['', '80', '443', '8080', '8443'])

/** Throws BlockedUrlError unless the URL is http(s) on a host that resolves only to public addresses. */
export async function assertPublicUrl(raw: string | URL): Promise<URL> {
  let u: URL
  try {
    u = new URL(String(raw))
  } catch {
    throw new BlockedUrlError('Not a valid URL')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new BlockedUrlError('Only http and https URLs can be scanned')
  if (u.username || u.password) throw new BlockedUrlError('URLs with credentials cannot be scanned')
  if (!ALLOWED_PORTS.has(u.port)) throw new BlockedUrlError('That port cannot be scanned')
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host || host === 'localhost' || /\.(localhost|local|internal|lan|home|corp)$/.test(host)) {
    throw new BlockedUrlError('That address cannot be scanned')
  }
  let addresses: string[]
  if (net.isIP(host)) {
    addresses = [host]
  } else {
    try {
      addresses = (await lookup(host, { all: true, verbatim: true })).map((a) => a.address)
    } catch {
      throw new BlockedUrlError('That site could not be found')
    }
  }
  if (!addresses.length || addresses.some(isPrivateAddress)) throw new BlockedUrlError('That address cannot be scanned')
  return u
}

/** fetch() for visitor-supplied URLs: public hosts only, redirects re-checked hop by hop. */
export async function safeFetch(input: string | URL, init: RequestInit = {}, maxRedirects = 5): Promise<Response> {
  let current = String(input)
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const u = await assertPublicUrl(current)
    const res = await fetch(u.toString(), { ...init, redirect: 'manual' })
    const location = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && location) {
      if (init.redirect === 'manual') return res
      if (init.redirect === 'error') throw new BlockedUrlError('Redirect refused')
      current = new URL(location, u).toString()
      continue
    }
    return res
  }
  throw new BlockedUrlError('Too many redirects')
}
