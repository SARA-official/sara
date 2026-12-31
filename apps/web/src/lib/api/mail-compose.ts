import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'
import { runWithRequestDeadline, RequestTimeoutError, type RequestDeadlineOptions } from './request-deadline'

export interface MailVoiceProfile {
  formality: 'du' | 'Sie' | 'unknown'
  salutation: string
  closing: string
  owner_instruction?: string
  tone_note?: string
  tone_note_source?: 'legacy_unknown' | 'model' | 'owner'
  known_fields?: { salutation: boolean; closing: boolean }
}
export interface MailVoiceProfileUpdate {
  formality: 'du' | 'Sie' | 'unknown'
  salutation?: string
  closing?: string
  owner_instruction?: string
  tone_note?: string
}
export interface MailVoiceSettings {
  workload: 'mail.compose'
  runtime_key: 'mail.compose'
  supporting_read_timeout_ms: number
  revision: number
  instruction: {
    effective_text: string
    is_default: boolean
    editor_location: string
    legacy_rule_hint: boolean
    origin?: 'stored' | 'owner_tenant_default' | 'product_default'
  }
  rules: string[]
  pending_rules?: string[]
  profiles: Record<string, MailVoiceProfile>
  fixed_rules: string[]
  send_permission: { mode: string; method: string; path: string }
}
export interface MailComposeResult {
  recipient: string
  subject: string
  body_text: string
  profile: MailVoiceProfile
  confirmed_profile: MailVoiceProfile | null
  contact_formality: MailVoiceProfile['formality']
  formality_source: 'contact' | 'confirmed_profile' | 'proposal'
  proposal_only: boolean
  evidence: {
    examples: Array<{ metadata: Record<string, unknown>; pages: Array<Record<string, unknown>> }>
    selection: string
    continuation: { supported: boolean; token: string | null }
    coverage: Record<string, unknown>
    limitations: string[]
    next_page: string | null
  }
  base_communication_tone: string | null
  model: string
  provider: string
  prompt_id: string
  warnings: string[]
  saved: false
  sent: false
}
export class MailComposeApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code: string) {
    super(message)
    this.name = 'MailComposeApiError'
  }
}
async function request<T>(path: string, init?: RequestInit, options: RequestDeadlineOptions = {}): Promise<T> {
  try {
    return await runWithRequestDeadline({ ...options, timeoutMessage: 'The mail writing request timed out. You can explicitly try the same request again.' }, async ({ signal, guard }) => {
      const headers = new Headers(await guard(getAuthHeaders()))
      if (init?.body) headers.set('Content-Type', 'application/json')
      const response = await guard(fetch(`${getApiBaseUrl()}/api/mail-compose/${path}`, { ...init, headers, signal, cache: 'no-store' }))
      const body = await guard(response.json().catch(() => null))
      if (!response.ok) throw new MailComposeApiError(body?.error ?? response.statusText, response.status, body?.code ?? 'MAIL_COMPOSE_REQUEST_FAILED')
      if (!body) throw new MailComposeApiError('Empty mail compose response', response.status, 'MAIL_COMPOSE_EMPTY_RESPONSE')
      return body as T
    })
  } catch (error) {
    if (error instanceof RequestTimeoutError) throw new MailComposeApiError(error.message, 408, 'MAIL_COMPOSE_TIMEOUT')
    throw error
  }
}
export const getMailVoiceSettings = () => request<MailVoiceSettings>('settings')
export const updateMailVoiceSettings = (patch: {
  expected_revision: number
  supporting_read_timeout_ms?: number
  instruction?: string
  rules?: string[]
  rule_proposal?: { rule: string; action: 'accept' | 'dismiss' }
  profiles?: Record<string, MailVoiceProfileUpdate>
}) => request<MailVoiceSettings>('settings', { method: 'PUT', body: JSON.stringify(patch) })
export const getMailVoiceProfile = (recipient: string, emailCursor?: string, options: RequestDeadlineOptions = {}) => {
  const query = new URLSearchParams({ recipient })
  if (emailCursor) query.set('email_cursor', emailCursor)
  return request<MailComposeResult>(`profile?${query}`, undefined, { timeoutMs: 60_000, ...options })
}
export const previewMailCompose = (recipient: string, intent: string, options: RequestDeadlineOptions = {}) =>
  request<MailComposeResult>('preview', { method: 'POST', body: JSON.stringify({ recipient, intent }) }, { timeoutMs: 60_000, ...options })
