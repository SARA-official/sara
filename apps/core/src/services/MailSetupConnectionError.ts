import type { MailSetupConnectionCode, MailSetupConnectionErrorKind } from '@sara/contracts'
export type { MailSetupConnectionErrorKind } from '@sara/contracts'
import { findMailServerConnectError, type MailServerGuardReason } from './mailServerConnectGuard'

export interface MailSetupConnectionErrorClassification {
  code: MailSetupConnectionCode
  kind: MailSetupConnectionErrorKind
}

const GUARD_CODES = {
  invalid_host: 'MAIL_SERVER_INVALID_HOST',
  internal_address: 'MAIL_SERVER_INTERNAL_ADDRESS',
  port_not_allowed: 'MAIL_SERVER_PORT_NOT_ALLOWED',
  tls_required: 'MAIL_SERVER_TLS_REQUIRED',
  starttls_required: 'MAIL_SERVER_STARTTLS_REQUIRED',
  starttls_unsupported: 'MAIL_SERVER_STARTTLS_UNSUPPORTED',
} as const satisfies Record<
  MailServerGuardReason,
  MailSetupConnectionCode
>

type ErrorFields = {
  code?: unknown
  responseStatus?: unknown
  authenticationFailed?: unknown
  serverResponseCode?: unknown
  response?: unknown
  message?: unknown
  tlsFailed?: unknown
  cause?: unknown
  _err?: unknown
}

function errorChain(error: unknown): ErrorFields[] {
  const chain: ErrorFields[] = []
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    if (seen.has(current)) break
    seen.add(current)
    const fields = current as ErrorFields
    chain.push(fields)
    current = fields._err ?? fields.cause
  }
  return chain
}

function isBroadLoginRejection(error: ErrorFields): boolean {
  if (error.authenticationFailed === true && (error.responseStatus === 'NO' || error.responseStatus === 'BAD' || error.responseStatus === undefined && error.code === undefined)) return true
  if (error.code === 'EAUTH') return true
  if (typeof error.serverResponseCode === 'string' &&
      /^(?:AUTHENTICATIONFAILED|AUTHORIZATIONFAILED|LOGINFAILED|LOGINDISABLED)$/i.test(error.serverResponseCode)) {
    return true
  }
  // This is a response classification only. Retry decisions use strict structured fields elsewhere.
  return [error.response, error.message].some(value => typeof value === 'string' &&
    /\[(?:AUTHENTICATIONFAILED|AUTHORIZATIONFAILED|LOGINFAILED|LOGINDISABLED)\]/i.test(value))
}

/** Return only a closed code and category; provider text and credentials never leave this helper. */
export function classifyMailSetupConnectionError(error: unknown): MailSetupConnectionErrorClassification {
  const guardError = findMailServerConnectError(error)
  if (guardError) return { code: GUARD_CODES[guardError.reason], kind: 'policy' }

  const chain = errorChain(error)
  const codes = chain.map(entry => typeof entry.code === 'string' ? entry.code.toUpperCase() : '')
  if (codes.some(code => ['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'ENODATA', 'ESERVFAIL'].includes(code))) {
    return { code: 'IMAP_DNS_FAILED', kind: 'dns' }
  }
  if (chain.some(entry => entry.tlsFailed === true) || codes.some(code =>
    code.startsWith('CERT_') || code.startsWith('ERR_TLS_') || code.startsWith('ERR_SSL_') || ['EPROTO', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'].includes(code))) {
    return { code: 'IMAP_TLS_FAILED', kind: 'tls' }
  }
  if (codes.some(code => ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ETIMEOUT', 'ETIME'].includes(code))) {
    return { code: 'IMAP_TIMEOUT', kind: 'timeout' }
  }
  if (chain.some(isBroadLoginRejection)) {
    return { code: 'IMAP_LOGIN_REJECTED', kind: 'authentication' }
  }
  if (codes.some(code => ['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENETUNREACH', 'EHOSTUNREACH', 'ESOCKET'].includes(code))) return { code: 'IMAP_CONNECT_FAILED', kind: 'network' }
  return { code: 'IMAP_CONNECT_FAILED', kind: 'unknown' }
}

/** Retry permission uses structured authentication denial only, after excluding transport/policy errors. */
export function isUnambiguousMailSetupAuthenticationRejection(error: unknown): boolean {
  if (classifyMailSetupConnectionError(error).kind !== 'authentication') return false
  return errorChain(error).some(entry => entry.responseStatus === 'NO' && (
    entry.authenticationFailed === true || entry.serverResponseCode === 'AUTHENTICATIONFAILED' || entry.serverResponseCode === 'LOGINFAILED'
  ))
}
