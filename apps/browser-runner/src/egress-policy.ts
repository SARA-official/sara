import { lookup as dnsLookupCallback } from 'node:dns'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'

/**
 * Egress policy of the browser runner (sara.web.browse@1).
 *
 * This is SYSTEM PROTECTION, not a user blocker: Chromium must never reach SARA's own network
 * (loopback, RFC1918, link-local/cloud metadata, CGNAT, this host's own interface addresses — which
 * is where Supabase and Core listen). Every browser request, redirect hop and WebSocket goes
 * through the runner's egress proxy, which resolves the hostname ONCE, rejects the request when any
 * resolved address is non-public, and then dials the validated address itself (pinned-address
 * dialing). Chromium never resolves DNS for a proxied request, so a DNS-rebinding answer cannot
 * change the address after the check.
 *
 * The address classification mirrors `isPublicNetworkAddress` in
 * `apps/plugin-runner/src/brokers/network-policy.ts`; `test/egress-policy.test.ts` asserts verdict
 * parity on a shared corpus so the two cannot drift silently. It is copied rather than imported so
 * the runner has no workspace runtime dependency (it is spawned as a plain child of Core).
 */

const parseIpv4 = (address: string): readonly number[] | null => {
  if (isIP(address) !== 4) return null
  const octets = address.split('.').map(Number)
  return octets.length === 4 ? octets : null
}

const isPublicIpv4 = (address: string): boolean => {
  const octets = parseIpv4(address)
  if (octets === null) return false
  const [a, b, c] = octets as [number, number, number, number]
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a === 192 && b === 0) return false
  if (a === 192 && b === 88 && c === 99) return false
  if (a === 192 && b === 0 && c === 2) return false
  if (a === 198 && (b === 18 || b === 19)) return false
  if (a === 198 && b === 51 && c === 100) return false
  if (a === 203 && b === 0 && c === 113) return false
  return true
}

const expandIpv6 = (address: string): readonly number[] | null => {
  if (isIP(address) !== 6 || address.includes('%')) return null
  let source = address.toLowerCase()
  const lastColon = source.lastIndexOf(':')
  const possibleIpv4 = source.slice(lastColon + 1)
  if (possibleIpv4.includes('.')) {
    const octets = parseIpv4(possibleIpv4)
    if (octets === null) return null
    const words = [
      ((octets[0]! << 8) | octets[1]!).toString(16),
      ((octets[2]! << 8) | octets[3]!).toString(16),
    ]
    source = `${source.slice(0, lastColon)}:${words.join(':')}`
  }
  const halves = source.split('::')
  if (halves.length > 2) return null
  const left = halves[0] === '' ? [] : halves[0]!.split(':')
  const right = halves.length === 1 || halves[1] === '' ? [] : halves[1]!.split(':')
  const omitted = 8 - left.length - right.length
  if ((halves.length === 1 && omitted !== 0) || (halves.length === 2 && omitted < 1)) return null
  const words = [...left, ...Array.from({ length: omitted }, () => '0'), ...right].map((word) =>
    Number.parseInt(word, 16)
  )
  return words.length === 8 && words.every((word) => Number.isInteger(word) && word <= 0xffff)
    ? words
    : null
}

const isPublicIpv6 = (address: string): boolean => {
  const words = expandIpv6(address)
  if (words === null) return false
  if ((words[0]! & 0xe000) !== 0x2000) return false
  if (words[0] === 0x2002) return false
  if (
    words[0] === 0x2001 &&
    ([0x0000, 0x0002, 0x0010, 0x0db8].includes(words[1]!) ||
      (words[1]! >= 0x0020 && words[1]! <= 0x002f))
  )
    return false
  if (words[0] === 0x3fff && words[1]! <= 0x0fff) return false
  return true
}

export const isPublicNetworkAddress = (address: string): boolean =>
  isIP(address) === 4 ? isPublicIpv4(address) : isIP(address) === 6 && isPublicIpv6(address)

const FORBIDDEN_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'internal',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'instance-data.ec2.internal',
])

export type EgressLookup = (hostname: string) => Promise<Array<{ address: string; family: number }>>

export interface EgressPolicyOptions {
  /** DNS resolver; defaults to the OS resolver with `all: true`. */
  readonly lookup?: EgressLookup
  /** Addresses of this host, always denied. Defaults to every local interface address. */
  readonly localAddresses?: () => ReadonlySet<string>
  /**
   * Test seam ONLY: an address predicate replacing the public-address rule. Never configured from
   * the environment; the production entry point (`main.ts`) does not expose it.
   */
  readonly isAllowedAddress?: (address: string) => boolean
  /** Optional owner-configured hostname blocklist (settings scaffold; empty = off). */
  readonly blockedHostnames?: readonly string[]
}

export type EgressDecision =
  | {
      readonly ok: true
      readonly hostname: string
      readonly address: string
      readonly family: 4 | 6
    }
  | { readonly ok: false; readonly hostname: string; readonly reason: EgressDenyReason }

export type EgressDenyReason =
  | 'invalid_host'
  | 'forbidden_hostname'
  | 'blocked_by_setting'
  | 'non_public_address'
  | 'local_host_address'
  | 'dns_failed'
  | 'dns_empty'

const defaultLookup: EgressLookup = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookupCallback(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) reject(error)
      else resolve(addresses as Array<{ address: string; family: number }>)
    })
  })

export const localInterfaceAddresses = (): ReadonlySet<string> => {
  const addresses = new Set<string>()
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) addresses.add(entry.address.toLowerCase())
  }
  return addresses
}

const normalizeHostname = (raw: string): string => {
  let host = raw.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (host.endsWith('.')) host = host.slice(0, -1)
  return host
}

/** IPv4-mapped IPv6 (::ffff:a.b.c.d) is judged by its embedded IPv4 address. */
const unmapIpv4 = (address: string): string => {
  const lower = address.toLowerCase()
  const match = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  return match ? match[1]! : lower
}

export class EgressPolicy {
  private readonly lookup: EgressLookup
  private readonly localAddresses: () => ReadonlySet<string>
  private readonly isAllowedAddress: (address: string) => boolean
  private readonly blockedHostnames: readonly string[]

  constructor(options: EgressPolicyOptions = {}) {
    this.lookup = options.lookup ?? defaultLookup
    this.localAddresses = options.localAddresses ?? localInterfaceAddresses
    this.isAllowedAddress = options.isAllowedAddress ?? isPublicNetworkAddress
    this.blockedHostnames = (options.blockedHostnames ?? []).map(normalizeHostname).filter(Boolean)
  }

  private addressVerdict(address: string): EgressDenyReason | null {
    const candidate = unmapIpv4(address)
    if (this.localAddresses().has(candidate)) return 'local_host_address'
    if (!this.isAllowedAddress(candidate)) return 'non_public_address'
    return null
  }

  /**
   * Resolve once, check every address, return ONE pinned address to dial. A hostname with any
   * non-public answer is denied as a whole: a mixed answer is the classic rebinding setup.
   */
  async decide(rawHostname: string): Promise<EgressDecision> {
    const hostname = normalizeHostname(rawHostname)
    if (hostname === '' || /[\s/\\@]/.test(hostname)) {
      return { ok: false, hostname, reason: 'invalid_host' }
    }
    if (
      FORBIDDEN_HOSTS.has(hostname) ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.internal') ||
      hostname.endsWith('.local')
    ) {
      return { ok: false, hostname, reason: 'forbidden_hostname' }
    }
    if (
      this.blockedHostnames.some(
        (blocked) => hostname === blocked || hostname.endsWith(`.${blocked}`)
      )
    ) {
      return { ok: false, hostname, reason: 'blocked_by_setting' }
    }

    const literalFamily = isIP(hostname)
    if (literalFamily !== 0) {
      const verdict = this.addressVerdict(hostname)
      if (verdict) return { ok: false, hostname, reason: verdict }
      return { ok: true, hostname, address: hostname, family: literalFamily as 4 | 6 }
    }

    let answers: Array<{ address: string; family: number }>
    try {
      answers = await this.lookup(hostname)
    } catch {
      return { ok: false, hostname, reason: 'dns_failed' }
    }
    if (answers.length === 0) return { ok: false, hostname, reason: 'dns_empty' }
    for (const answer of answers) {
      const verdict = this.addressVerdict(answer.address)
      if (verdict) return { ok: false, hostname, reason: verdict }
    }
    const pinned = answers[0]!
    return {
      ok: true,
      hostname,
      address: unmapIpv4(pinned.address),
      family: isIP(unmapIpv4(pinned.address)) === 6 ? 6 : 4,
    }
  }
}
