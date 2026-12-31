import dns from 'node:dns/promises'
import net from 'node:net'
import os from 'node:os'
import { isPrivateOrReservedAddress } from './providerEgress'

/** Validate every DNS answer before creating a numeric-host IMAP client (Engine §12.2). */
export type MailProtocol = 'imap' | 'autoconfig'

export type MailServerGuardReason =
  | 'invalid_host'
  | 'internal_address'
  | 'port_not_allowed'
  | 'tls_required'
  | 'starttls_required'
  | 'starttls_unsupported'

export class MailServerConnectError extends Error {
  readonly code = 'MAIL_SERVER_NOT_ALLOWED'
  readonly statusCode = 400
  constructor(readonly reason: MailServerGuardReason) {
    super(`MAIL_SERVER_${reason.toUpperCase()}`)
    this.name = 'MailServerConnectError'
  }
}

/** Standard mail ports. `implicit` = TLS from the first byte, `starttls` = upgrade is mandatory. */
const PORT_POLICY: Record<MailProtocol, Readonly<Record<number, 'implicit' | 'starttls'>>> = {
  imap: { 993: 'implicit', 143: 'starttls' },
  // Public domain configuration only; never expands the IMAP port policy.
  autoconfig: { 443: 'implicit' },
}

export interface MailServerConnectionPlan {
  host: string
  servername?: string
  port: number
  /** TLS from the first byte (ImapFlow `secure`). */
  secure: boolean
  /** The STARTTLS upgrade is mandatory: the connection fails instead of continuing in plaintext. */
  requireStartTls: boolean
}

function normalizeHost(raw: string): string {
  return raw
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
}

const HOSTNAME_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

/** Addresses of this machine's own interfaces; a mail server must never be the host itself. */
function localInterfaceAddresses(): string[] {
  const out: string[] = []
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) out.push(entry.address.split('%')[0].toLowerCase())
  }
  return out
}

function isRefusedAddress(address: string, selfAddresses: readonly string[]): boolean {
  if (isPrivateOrReservedAddress(address)) return true
  const lower = address.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase()
  return selfAddresses.includes(lower)
}

export async function planMailServerConnection(
  input: { protocol: MailProtocol; host: string; port: number; secure: boolean }
): Promise<MailServerConnectionPlan> {
  const host = normalizeHost(String(input.host ?? ''))
  const literal = net.isIP(host.split('%')[0])
  if (!host || (!literal && (!HOSTNAME_PATTERN.test(host) || /^[0-9.]+$/.test(host)))) {
    throw new MailServerConnectError('invalid_host')
  }
  if (host.toLowerCase() === 'localhost' || host.toLowerCase().endsWith('.localhost')) {
    throw new MailServerConnectError('internal_address')
  }
  if (literal && isRefusedAddress(host, localInterfaceAddresses())) {
    throw new MailServerConnectError('internal_address')
  }

  const mode = Number.isInteger(input.port) ? PORT_POLICY[input.protocol][input.port] : undefined
  if (!mode) throw new MailServerConnectError('port_not_allowed')
  if (mode === 'implicit' && input.secure !== true) throw new MailServerConnectError('tls_required')
  if (mode === 'starttls' && input.secure === true) {
    throw new MailServerConnectError('starttls_required')
  }
  const answers = literal ? [host] : (await dns.lookup(host, { all: true, verbatim: true })).map(answer => answer.address)
  if (!answers.length) throw Object.assign(new Error('Mail server did not resolve'), { code: 'ENOTFOUND' })
  const own = localInterfaceAddresses()
  if (answers.some(address => isRefusedAddress(address, own))) {
    throw new MailServerConnectError('internal_address')
  }
  const address = answers[0]
  return { host: address, servername: literal ? undefined : host, port: input.port,
    secure: mode === 'implicit', requireStartTls: mode === 'starttls' }
}

/**
 * Finds a guard refusal anywhere in a connection failure (sockets and clients re-wrap errors),
 * including ImapFlow's "Server does not support STARTTLS" for a required upgrade.
 */
export function findMailServerConnectError(error: unknown): MailServerConnectError | null {
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    if (seen.has(current)) break
    seen.add(current)
    if (current instanceof MailServerConnectError) return current
    const failure = current as { message?: unknown; tlsFailed?: unknown; _err?: unknown; cause?: unknown }
    if (failure.tlsFailed === true && failure.message === 'Server does not support STARTTLS') {
      return new MailServerConnectError('starttls_unsupported')
    }
    current = failure._err ?? failure.cause
  }
  return null
}
