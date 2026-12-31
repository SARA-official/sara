import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { request as httpsRequest } from 'node:https'
import { checkServerIdentity, type PeerCertificate } from 'node:tls'

import type { BrokerPorts } from '@sara/plugin-runner'

/**
 * PLG-L04: the real DNS port and the pinned-HTTPS executor behind `network.fetch.v1`, plus the
 * installation's host allowlist (the `sites` setting).
 *
 * The runner's policy (`brokers/network-policy.ts`) decides WHETHER a hop may happen: https/443
 * only, no IP literals, no local/metadata names, exclusively public DNS answers, reauthorization,
 * the rebinding check `connectedAddress === address`, at most five re-validated redirects. These
 * ports only do what that policy delegates: resolve, then dial exactly the address it picked,
 * verify the certificate for the URL's hostname, never follow a redirect, and bound the response.
 *
 * Composed ONLY on the installation invocation path (`installation-invocation.ts`), always wrapped
 * in `withSiteAllowlist`; the development probe route composes none and stays refused.
 */

export type NetworkBrokerPorts = Pick<BrokerPorts, 'dns' | 'network'>
type NetworkExecutionRequest = Parameters<BrokerPorts['network']['execute']>[0]
type NetworkExecutionResult = Awaited<ReturnType<BrokerPorts['network']['execute']>>

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
/** Never forwarded, whatever the caller supplied: no ambient cookies or proxy credentials. */
const STRIPPED_REQUEST_HEADERS = new Set(['cookie', 'host', 'proxy-authorization'])
/** Never returned to the plugin. */
const STRIPPED_RESPONSE_HEADERS = new Set(['set-cookie', 'set-cookie2'])

export type Resolver = (hostname: string) => Promise<readonly { readonly address: string }[]>

const systemResolver: Resolver = (hostname) => lookup(hostname, { all: true, verbatim: true })

/** Every address the system resolver returns; the runner refuses the set unless all are public. */
export const createDnsResolutionPort = (
  resolver: Resolver = systemResolver
): BrokerPorts['dns'] => ({
  resolve: async ({ hostname, signal }) => {
    signal.throwIfAborted()
    const records = await resolver(hostname)
    signal.throwIfAborted()
    return records.map((record) => record.address)
  },
})

export interface PinnedHttpsExecutorOptions {
  /** Test seam only: the runner policy admits nothing but 443. */
  readonly port?: number
  /** Test seam only: trust roots for a local TLS server. Absent, Node's default CA store. */
  readonly ca?: string | Buffer
}

export class PinnedHttpsExecutionError extends Error {
  readonly name = 'PinnedHttpsExecutionError'
}

/**
 * Connects to `request.address` (never re-resolving the hostname), with SNI and certificate
 * verification for the URL's hostname, `Host` set from the URL, no connection reuse, no redirect
 * following, and a response body cut at `maximumResponseBytes` (`truncated: true`).
 */
export const createPinnedHttpsExecutor = (
  options: PinnedHttpsExecutorOptions = {}
): BrokerPorts['network'] => ({
  execute: (request) => executePinned(request, options),
})

const executePinned = (
  request: NetworkExecutionRequest,
  options: PinnedHttpsExecutorOptions
): Promise<NetworkExecutionResult> =>
  new Promise<NetworkExecutionResult>((resolvePromise, rejectPromise) => {
    const url = new URL(request.url)
    const family = isIP(request.address)
    if (url.protocol !== 'https:' || family === 0) {
      rejectPromise(
        new PinnedHttpsExecutionError('Pinned execution needs https and an IP address.')
      )
      return
    }
    const hostname = url.hostname
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(request.headers)) {
      if (!STRIPPED_REQUEST_HEADERS.has(name.toLowerCase())) headers[name] = value
    }
    headers.host = url.host
    if (request.body !== null) headers['content-length'] = String(request.body.byteLength)

    let settled = false
    const finish = (outcome: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      outcome()
    }
    const fail = (error: Error) => finish(() => rejectPromise(error))

    const req = httpsRequest({
      host: request.address,
      family,
      port: options.port ?? 443,
      method: request.method,
      path: `${url.pathname}${url.search}`,
      headers,
      servername: isIP(hostname) === 0 ? hostname : undefined,
      checkServerIdentity: (_host: string, cert: PeerCertificate) =>
        checkServerIdentity(hostname, cert),
      rejectUnauthorized: true,
      ...(options.ca === undefined ? {} : { ca: options.ca }),
      agent: false,
      // An IP host is never looked up; this refuses loudly if that ever changes.
      lookup: () => {
        throw new PinnedHttpsExecutionError('Pinned execution must not resolve a hostname.')
      },
      signal: request.signal,
    })
    const timer = setTimeout(() => {
      req.destroy(new PinnedHttpsExecutionError('Network request timed out.'))
    }, request.timeoutMs)

    req.on('error', (error) => fail(error))
    req.on('response', (res) => {
      const connectedAddress = res.socket.remoteAddress ?? ''
      const status = res.statusCode ?? 0
      if (REDIRECT_STATUSES.has(status)) {
        const location = res.headers.location
        res.destroy()
        req.destroy()
        if (typeof location !== 'string' || location === '') {
          fail(new PinnedHttpsExecutionError('Redirect without a location.'))
          return
        }
        finish(() =>
          resolvePromise({
            kind: 'redirect',
            connectedAddress,
            status: status as 301 | 302 | 303 | 307 | 308,
            location,
          })
        )
        return
      }
      const responseHeaders: Record<string, readonly string[]> = {}
      for (const [name, values] of Object.entries(res.headersDistinct)) {
        if (values !== undefined && !STRIPPED_RESPONSE_HEADERS.has(name))
          responseHeaders[name] = values
      }
      const chunks: Buffer[] = []
      let bytes = 0
      const complete = (truncated: boolean) =>
        finish(() =>
          resolvePromise({
            kind: 'response',
            connectedAddress,
            status,
            headers: responseHeaders,
            body: new Uint8Array(Buffer.concat(chunks)),
            truncated,
          })
        )
      res.on('data', (chunk: Buffer) => {
        if (settled) return
        const room = request.maximumResponseBytes - bytes
        if (chunk.byteLength > room) {
          chunks.push(chunk.subarray(0, Math.max(room, 0)))
          bytes += Math.max(room, 0)
          complete(true)
          res.destroy()
          req.destroy()
          return
        }
        chunks.push(chunk)
        bytes += chunk.byteLength
      })
      res.on('end', () => complete(false))
      res.on('error', (error) => fail(error))
    })
    req.end(request.body === null ? undefined : Buffer.from(request.body))
  })

/** `hostname` equals a listed site or is a subdomain of one. */
export const hostAllowedBySites = (hostname: string, sites: readonly string[]): boolean => {
  const host = hostname.toLowerCase().replace(/\.$/u, '')
  return sites.some((site) => host === site || host.endsWith(`.${site}`))
}

/** The `sites` setting as normalized hostnames; anything that is not a hostname string is dropped. */
export const sitesFromSettings = (settings: Readonly<Record<string, unknown>>): string[] => {
  const raw = settings.sites
  if (!Array.isArray(raw)) return []
  return raw
    .filter((site): site is string => typeof site === 'string')
    .map((site) => site.trim().toLowerCase().replace(/\.$/u, ''))
    .filter((site) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/u.test(site))
}

export const EGRESS_HOST_NOT_ALLOWED = 'egress_host_not_allowed'

/** The hop's host is not on the installation's `sites` list. Nothing was resolved or dialed. */
export class EgressHostNotAllowedError extends Error {
  readonly name = 'EgressHostNotAllowedError'
  readonly code = EGRESS_HOST_NOT_ALLOWED

  constructor() {
    super('Egress host is not on the installation sites list.')
  }
}

/**
 * Refuses every hop whose host is not on `sites`. The runner resolves each hop (the initial URL
 * and every redirect) through `dns` before it dials, so the DNS check refuses an unlisted hop
 * before any connection; the executor re-checks the URL it is asked to dial.
 */
export const withSiteAllowlist = (
  inner: NetworkBrokerPorts,
  sites: readonly string[]
): NetworkBrokerPorts => {
  const allowed = Object.freeze([...sites])
  const assertAllowed = (hostname: string) => {
    if (!hostAllowedBySites(hostname, allowed)) throw new EgressHostNotAllowedError()
  }
  return {
    dns: {
      resolve: async (input) => {
        assertAllowed(input.hostname)
        return inner.dns.resolve(input)
      },
    },
    network: {
      execute: async (request) => {
        assertAllowed(new URL(request.url).hostname)
        return inner.network.execute(request)
      },
    },
  }
}

/** What the installation invocation path composes: system DNS + pinned HTTPS behind `sites`. */
export const createInstallationNetworkPorts = (
  settings: Readonly<Record<string, unknown>>
): NetworkBrokerPorts =>
  withSiteAllowlist(
    { dns: createDnsResolutionPort(), network: createPinnedHttpsExecutor() },
    sitesFromSettings(settings)
  )
