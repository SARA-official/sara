import { rspamdUser } from './emailSpamLearn'
import { readSpamEmailMessage, heartbeatEmailScope, updateHeartbeatCorrespondence } from '../../db/repositories/emailMessage'
import { emailIndexExecutionAllowed } from '../../services/email-index/EmailIndexReleaseExecution'
import { hydrateEmailMessageRaw } from '../../services/EmailMessageRawService'
import { clearUnstartedEmailLaneLease } from '../lease'
import { isEmailMessageCorrespondence } from '../../services/MailIdentityService'
import type { Job } from 'bullmq'
import { google } from 'googleapis'
import { getDatabase } from '../../config/database'
import { env } from '../../config/env'
import { createHeartbeatConfig } from '../config'
import { calculateBackoff } from '../backoff'
import { releaseSpamLease } from '../lease'
import { createPipelineRunStore } from '../pipelineRunStore'
import { integrationAccountService } from '../../services/IntegrationAccountService'
import { imapMailboxService } from '../../services/ImapMailboxService'
import type { IntegrationAccountRecord } from '../../services/IntegrationAccountService'
import { emailTriageService } from '../../services/EmailTriageService'
import { emailSenderPolicyService } from '../../services/EmailSenderPolicyService'

export interface EmailSpamJobData {
  tenant_id: string
  message_id?: string
  item_id?: string
  worker_id: string
}

export interface EmailSpamResult {
  success: boolean
  is_spam: boolean
  duration_ms: number
  error?: string
  skipped_reason?: 'index_release_ineligible' | 'not_correspondence'
}

interface RspamdScanResult {
  score: number
  required_score: number
  spam_score: number
  action: string
  symbols: Record<string, any>
  raw_response: Record<string, any>
}

type RspamdFailureReason = 'transport_error' | 'http_error' | 'timeout' | 'invalid_response'

class RspamdScanError extends Error {
  constructor(readonly reason: RspamdFailureReason) {
    super(reason)
    this.name = 'RspamdScanError'
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function classifySpamFallback(
  subject: string,
  snippet: string | null,
  bodyText: string | null
): boolean {
  const haystack = `${subject} ${snippet ?? ''} ${bodyText ?? ''}`.toLowerCase()
  const spamSignals = ['win', 'prize', 'urgent transfer', 'claim now', 'viagra', 'lottery']
  return spamSignals.some((signal) => haystack.includes(signal))
}

function toBase64(value: string): string {
  return value
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(value.length / 4) * 4, '=')
}

function decodeBase64UrlToBuffer(input: string): Buffer {
  return Buffer.from(toBase64(input), 'base64')
}

function looksLikeMime(text: string): boolean {
  return /(^|\r?\n)[A-Za-z0-9-]+:\s+.+/.test(text) && /\r?\n\r?\n/.test(text)
}

function extractStoredRawMimeBuffer(raw: unknown): Buffer | null {
  if (!raw) return null

  const candidates: string[] = []
  if (typeof raw === 'string') {
    candidates.push(raw)
  } else if (typeof raw === 'object') {
    const record = raw as Record<string, unknown>
    const keys = [
      'raw_mime',
      'rawMime',
      'rfc822',
      'mime',
      'source',
      'raw',
      'content',
      'content_base64',
      'raw_base64',
    ]
    for (const key of keys) {
      const value = record[key]
      if (typeof value === 'string' && value.trim().length > 0) {
        candidates.push(value)
      }
    }
  }

  for (const candidate of candidates) {
    const trimmed = candidate.trim()
    if (!trimmed) continue

    if (looksLikeMime(trimmed)) {
      return Buffer.from(trimmed, 'utf8')
    }

    try {
      const decoded = Buffer.from(trimmed, 'base64')
      const asText = decoded.toString('utf8')
      if (decoded.length > 0 && looksLikeMime(asText)) {
        return decoded
      }
    } catch {
      // ignore decode failures
    }
  }

  return null
}

function toEmailString(input: unknown): string | null {
  if (!input) return null
  if (typeof input === 'string') {
    const value = input.trim()
    return value.length > 0 ? value : null
  }
  if (typeof input === 'object') {
    const record = input as Record<string, unknown>
    const email = typeof record.email === 'string' ? record.email.trim() : ''
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    if (name && email) return `"${name}" <${email}>`
    if (email) return email
    if (name) return name
  }
  return null
}

function toAddressList(input: unknown): string[] {
  if (!input) return []
  if (Array.isArray(input)) {
    return input
      .map((item) => toEmailString(item))
      .filter((value): value is string => Boolean(value))
  }
  const one = toEmailString(input)
  return one ? [one] : []
}

function buildSyntheticMime(message: {
  subject: string
  snippet: string | null
  body_text: string | null
  from_addr: unknown
  to_addrs: unknown
  cc_addrs: unknown
  received_at: Date | null
}): Buffer {
  const headers = [
    `From: ${toEmailString(message.from_addr) || 'unknown@example.com'}`,
    `To: ${toAddressList(message.to_addrs).join(', ') || 'undisclosed-recipients:;'}`,
    ...(toAddressList(message.cc_addrs).length > 0
      ? [`Cc: ${toAddressList(message.cc_addrs).join(', ')}`]
      : []),
    `Date: ${(message.received_at || new Date()).toUTCString()}`,
    `Subject: ${message.subject || '(no subject)'}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="utf-8"',
  ]

  const body = (message.body_text || message.snippet || '').trim()
  return Buffer.from(`${headers.join('\r\n')}\r\n\r\n${body}\r\n`, 'utf8')
}

async function fetchRawMimeBuffer(input: {
  source_provider: 'google' | 'microsoft' | 'imap' | 'sara'
  source_account_id: string
  source_object_id: string
  tenant_id: string
  user_id: string
  subject: string
  snippet: string | null
  body_text: string | null
  from_addr: unknown
  to_addrs: unknown
  cc_addrs: unknown
  received_at: Date | null
  raw: unknown
}): Promise<{ bytes: Buffer; fallbackReason?: 'imap_source_unavailable' }> {
  if (input.source_provider === 'google') {
    const db = getDatabase()
    const account = await db
      .selectFrom('integration_account')
      .selectAll()
      .where('id', '=', input.source_account_id)
      .where('tenant_id', '=', input.tenant_id)
      .where('user_id', '=', input.user_id)
      .executeTakeFirst()

    if (!account) {
      throw new Error('Google integration account not found for raw fetch')
    }

    const token = await integrationAccountService.getValidAccessToken(account as any)
    const auth = new google.auth.OAuth2()
    auth.setCredentials({ access_token: token })
    const gmail = google.gmail({ version: 'v1', auth })

    const response = await gmail.users.messages.get({
      userId: 'me',
      id: input.source_object_id,
      format: 'raw',
    })

    const rawBase64 = response.data.raw
    if (!rawBase64 || typeof rawBase64 !== 'string') {
      throw new Error('Google message raw payload missing')
    }

    return { bytes: decodeBase64UrlToBuffer(rawBase64) }
  }

  if (input.source_provider === 'microsoft') {
    const db = getDatabase()
    const account = await db
      .selectFrom('integration_account')
      .selectAll()
      .where('id', '=', input.source_account_id)
      .where('tenant_id', '=', input.tenant_id)
      .where('user_id', '=', input.user_id)
      .executeTakeFirst()

    if (!account) {
      throw new Error('Microsoft integration account not found for raw fetch')
    }

    const token = await integrationAccountService.getValidAccessToken(account as any)
    const endpoint = `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(input.source_object_id)}/$value`

    const response = await fetch(endpoint, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    })

    if (!response.ok) {
      throw new Error(`Microsoft raw fetch failed: ${response.status} ${response.statusText}`)
    }

    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length === 0) {
      throw new Error('Microsoft raw fetch returned empty payload')
    }

    return { bytes }
  }

  const stored = extractStoredRawMimeBuffer(input.raw)
  if (stored) {
    return { bytes: stored }
  }

  if (input.source_provider === 'imap') {
    const raw = isRecord(input.raw) ? input.raw : {}
    const folderPath = typeof raw.folder === 'string' ? raw.folder : ''
    const uid = Number(raw.uid)
    const uidvalidity = raw.uidvalidity == null ? '' : String(raw.uidvalidity)
    if (!folderPath || !Number.isSafeInteger(uid) || uid <= 0 || !/^[1-9]\d*$/.test(uidvalidity)) {
      throw new Error('IMAP message source identity missing')
    }
    const account = await getDatabase()
      .selectFrom('integration_account')
      .selectAll()
      .where('id', '=', input.source_account_id)
      .where('tenant_id', '=', input.tenant_id)
      .where('user_id', '=', input.user_id)
      .where('provider', '=', 'imap')
      .executeTakeFirst()
    if (!account) throw new Error('IMAP integration account not found for raw fetch')

    const secret = await integrationAccountService.getImapSecret(account.id)
    const bytes = await imapMailboxService.downloadMessageSource({
      account: account as unknown as IntegrationAccountRecord,
      password: secret.password,
      metadata: secret.metadata,
      folderPath,
      uid,
      uidvalidity,
    })
    if (bytes) return { bytes }
  }

  return {
    bytes: buildSyntheticMime({
      subject: input.subject,
      snippet: input.snippet,
      body_text: input.body_text,
      from_addr: input.from_addr,
      to_addrs: input.to_addrs,
      cc_addrs: input.cc_addrs,
      received_at: input.received_at,
    }),
    ...(input.source_provider === 'imap' ? { fallbackReason: 'imap_source_unavailable' as const } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseRspamdResponse(payload: unknown): RspamdScanResult {
  if (!isRecord(payload)) {
    throw new RspamdScanError('invalid_response')
  }

  const defaultSection = isRecord(payload.default) ? payload.default : {}
  const hasMeaningfulField = ['score', 'required_score', 'action', 'symbols'].some(
    (field) => payload[field] !== undefined && payload[field] !== null
  )
  const hasMeaningfulDefaultField = ['score', 'required_score', 'action', 'symbols'].some(
    (field) => defaultSection[field] !== undefined && defaultSection[field] !== null
  )
  if (!hasMeaningfulField && !hasMeaningfulDefaultField) {
    throw new RspamdScanError('invalid_response')
  }

  const scoreRaw = Number(payload.score ?? defaultSection.score ?? 0)
  const requiredRaw = Number(payload.required_score ?? defaultSection.required_score ?? 0)
  const score = Number.isFinite(scoreRaw) ? scoreRaw : 0
  const requiredScore = Number.isFinite(requiredRaw) ? requiredRaw : 0
  const action = String(payload.action ?? defaultSection.action ?? 'no action')
  const symbols =
    payload.symbols && typeof payload.symbols === 'object'
      ? (payload.symbols as Record<string, any>)
      : defaultSection.symbols && typeof defaultSection.symbols === 'object'
        ? (defaultSection.symbols as Record<string, any>)
        : {}

  const spamScore =
    requiredScore > 0
      ? clamp(Math.round((score / requiredScore) * 100), 0, 100)
      : clamp(Math.round(score * 10), 0, 100)

  return {
    score,
    required_score: requiredScore,
    spam_score: spamScore,
    action,
    symbols,
    raw_response: payload,
  }
}

async function scanWithRspamd(rawMime: Buffer, userId: string): Promise<RspamdScanResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), env.EMAIL_TRIAGE_RSPAMD_TIMEOUT_MS)

  try {
    const baseUrl = env.EMAIL_TRIAGE_RSPAMD_URL.replace(/\/$/, '')
    const headers: Record<string, string> = {
      'Content-Type': 'message/rfc822',
      User: userId,
      'Deliver-To': userId,
    }

    const password = env.EMAIL_TRIAGE_RSPAMD_PASSWORD?.trim()
    if (password) {
      headers.Password = password
    }

    const response = await fetch(`${baseUrl}/checkv2`, {
      method: 'POST',
      headers,
      body: rawMime,
      signal: controller.signal,
    })

    if (!response.ok) {
      throw new RspamdScanError('http_error')
    }

    let payload: unknown
    try {
      payload = (await response.json()) as Record<string, any>
    } catch {
      throw new RspamdScanError('invalid_response')
    }
    return parseRspamdResponse(payload)
  } catch (error) {
    if (error instanceof RspamdScanError) throw error
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new RspamdScanError('timeout')
    }
    throw new RspamdScanError('transport_error')
  } finally {
    clearTimeout(timer)
  }
}

export async function executeEmailSpamScan(job: Job<EmailSpamJobData>): Promise<EmailSpamResult> {
  const result = await runEmailSpamScan(job)
  if (result.success && !result.skipped_reason) {
    // Includes the durable-success short circuit: a missed handoff is recoverable without rescanning.
    try {
      const { dispatchImmediateEmail } = await import('../immediateEmailDispatch')
      await dispatchImmediateEmail({
        db: getDatabase(), tenantId: job.data.tenant_id,
        messageId: (job.data.message_id ?? job.data.item_id)!, lane: 'email.gate',
      })
    } catch {
      console.warn('[email-spam] immediate gate handoff unavailable; heartbeat will recover')
    }
  }
  return result
}

async function runEmailSpamScan(job: Job<EmailSpamJobData>): Promise<EmailSpamResult> {
  const startedAt = Date.now()
  const db = getDatabase()
  const config = createHeartbeatConfig(process.env as any)
  const store = createPipelineRunStore(db)

  const tenant_id = job.data.tenant_id
  const worker_id = job.data.worker_id
  const message_id = job.data.message_id ?? job.data.item_id
  if (!message_id) {
    throw new Error('Spam scan job missing message identifier')
  }

  const message = await readSpamEmailMessage(heartbeatEmailScope(tenant_id, db), message_id)

  if (!message) {
    throw new Error(`Email message not found: ${message_id}`)
  }

  if (!isEmailMessageCorrespondence(message)) {
    await clearUnstartedEmailLaneLease(db, tenant_id, message_id, worker_id, 'spam')
    return { success: true, is_spam: false, duration_ms: Date.now() - startedAt, skipped_reason: 'not_correspondence' }
  }

  if (!(await emailIndexExecutionAllowed(db,message))) {
    await clearUnstartedEmailLaneLease(db,tenant_id,message_id,worker_id,'spam')
    return {success:true,is_spam:false,duration_ms:Date.now()-startedAt,skipped_reason:'index_release_ineligible'}
  }

  if (message.raw == null) await hydrateEmailMessageRaw(db, tenant_id, message)

  const claimResult = await store.claimSpamScan({
    tenant_id,
    message_id,
    worker_id,
    // Synthetic-MIME successes must not suppress the one-time IMAP source replay.
    step_version: message.source_provider === 'imap' ? 'imap_source.v1' : undefined,
    metadata: {
      thread_id: message.thread_id,
      source_provider: message.source_provider,
    },
  })

  if (!claimResult.claimed && claimResult.reason === 'already_succeeded') {
    await releaseSpamLease(db, tenant_id, message_id, worker_id, true)
    return { success: true, is_spam: false, duration_ms: 0 }
  }

  const runId = claimResult.run_id
  if (!runId) {
    throw new Error('Failed to claim pipeline run for spam lane')
  }

  const nextAttempt = claimResult.attempt + 1
  const backoff = calculateBackoff(nextAttempt, config.retryScheduleSeconds, config.maxAttempts)

  if (backoff.isPermanentError) {
    await store.markError(
      runId,
      {
        code: 'MAX_ATTEMPTS_EXCEEDED',
        message: `Exceeded maximum retry attempts (${config.maxAttempts})`,
      },
      { is_permanent: true }
    )

    await releaseSpamLease(db, tenant_id, message_id, worker_id, false, {
      error: {
        code: 'MAX_ATTEMPTS_EXCEEDED',
        message: 'Permanent error after max retry attempts',
      },
    })

    return {
      success: false,
      is_spam: false,
      duration_ms: Date.now() - startedAt,
      error: 'Max retry attempts exceeded',
    }
  }

  try {
    const triageSettings = await emailTriageService.getEffectiveSettings({
      tenantId: tenant_id,
      userId: message.user_id,
    })

    const senderPolicy = await emailSenderPolicyService.resolvePolicyForSender({
      tenantId: tenant_id,
      userId: message.user_id,
      fromAddr: message.from_addr,
    })
    if (senderPolicy.action === 'deny') {
      const flagsBase =
        message.flags && typeof message.flags === 'object'
          ? (message.flags as Record<string, any>)
          : {}
      const updatedFlags: Record<string, any> = {
        ...flagsBase,
        sender_policy: {
          action: senderPolicy.action,
          source: senderPolicy.source,
          reason: senderPolicy.reason,
          sender_email_norm: senderPolicy.sender_email_norm,
          domain_norm: senderPolicy.domain_norm,
          policy_id: senderPolicy.policy_id,
          policy_scope: senderPolicy.policy_scope,
          policy_selector: senderPolicy.policy_selector,
          checked_at: new Date().toISOString(),
        },
      }

      await updateHeartbeatCorrespondence(heartbeatEmailScope(tenant_id, db), message_id, {
          flags: updatedFlags,
          spam_error: null,
        })

      await store.markSuccess(runId, Date.now() - startedAt)
      await releaseSpamLease(db, tenant_id, message_id, worker_id, true)
      return {
        success: true,
        is_spam: false,
        duration_ms: Date.now() - startedAt,
      }
    }

    let spamScore = 0
    let isSpam = false
    let rspamdResult: RspamdScanResult | null = null
    let rspamdFallbackReason: RspamdFailureReason | null = null
    let sourceFallbackReason: 'imap_source_unavailable' | undefined

    if (triageSettings.rspamd_enabled) {
      const source = await fetchRawMimeBuffer({
        source_provider: message.source_provider,
        source_account_id: message.source_account_id,
        source_object_id: message.source_object_id,
        tenant_id,
        user_id: message.user_id,
        subject: message.subject,
        snippet: message.snippet,
        body_text: message.body_text,
        from_addr: message.from_addr,
        to_addrs: message.to_addrs,
        cc_addrs: message.cc_addrs,
        received_at: message.received_at,
        raw: message.raw,
      })

      sourceFallbackReason = source.fallbackReason
      try {
        rspamdResult = await scanWithRspamd(source.bytes, rspamdUser(tenant_id, message.user_id))
        spamScore = rspamdResult.spam_score
        isSpam =
          spamScore >= triageSettings.spam_threshold ||
          ['reject', 'add header', 'rewrite subject', 'soft reject'].includes(
            rspamdResult.action.toLowerCase()
          )
      } catch (error) {
        // Rspamd is an optional content classifier. A transport or service failure must not
        // strand the security screen: use the deterministic classifier while keeping provider
        // acquisition failures in the outer fail-closed path below.
        rspamdFallbackReason = error instanceof RspamdScanError ? error.reason : 'transport_error'
        isSpam = classifySpamFallback(message.subject, message.snippet, message.body_text)
        spamScore = isSpam ? 100 : 0
      }
    } else {
      isSpam = classifySpamFallback(message.subject, message.snippet, message.body_text)
      spamScore = isSpam ? 100 : 0
    }

    const flagsBase =
      message.flags && typeof message.flags === 'object'
        ? (message.flags as Record<string, any>)
        : {}
    const updatedFlags: Record<string, any> = {
      ...flagsBase,
      spam_score: spamScore,
      spam_scanned_at: new Date().toISOString(),
    }

    delete updatedFlags.rspamd
    delete updatedFlags.spam_fallback

    if (rspamdFallbackReason) {
      updatedFlags.spam_fallback = {
        classifier: 'heartbeat-v1',
        reason: rspamdFallbackReason,
      }
    }

    if (rspamdResult) {
      updatedFlags.rspamd = {
        score: rspamdResult.score,
        required_score: rspamdResult.required_score,
        spam_score: rspamdResult.spam_score,
        action: rspamdResult.action,
        symbols: rspamdResult.symbols,
        ...(sourceFallbackReason ? { source_reason: sourceFallbackReason } : {}),
      }
    }

    await updateHeartbeatCorrespondence(heartbeatEmailScope(tenant_id, db), message_id, {
        flags: updatedFlags,
        spam_error:
          sourceFallbackReason
            ? { reason: sourceFallbackReason }
            : rspamdResult || rspamdFallbackReason
              ? null
              : isSpam
                ? {
                    classifier: 'heartbeat-v1',
                    reason: 'keyword_match',
                  }
                : null,
        rspamd_score: rspamdResult ? rspamdResult.score : null,
        rspamd_required_score: rspamdResult ? rspamdResult.required_score : null,
        rspamd_action: rspamdResult ? rspamdResult.action : null,
        rspamd_symbols: rspamdResult ? rspamdResult.symbols : null,
        rspamd_scanned_at: rspamdResult ? new Date() : null,
      })

    await store.markSuccess(runId, Date.now() - startedAt)
    await releaseSpamLease(db, tenant_id, message_id, worker_id, true,
      sourceFallbackReason ? { error: { reason: sourceFallbackReason } } : {})

    return {
      success: true,
      is_spam: isSpam,
      duration_ms: Date.now() - startedAt,
    }
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error))
    await store.markError(
      runId,
      {
        code: 'SPAM_SCAN_ERROR',
        message: err.message,
      },
      { next_retry_at: backoff.nextRetryAt }
    )

    await releaseSpamLease(db, tenant_id, message_id, worker_id, false, {
      next_retry_at: backoff.nextRetryAt ?? undefined,
      error: {
        code: 'SPAM_SCAN_ERROR',
        message: err.message,
      },
    })

    return {
      success: false,
      is_spam: false,
      duration_ms: Date.now() - startedAt,
      error: err.message,
    }
  }
}
