import { z } from 'zod'
import {
  INBOUND_EMAIL_API_BASE,
  inboundEmailMessageDetailSchema,
  inboundEmailMessagesSchema,
  inboundEmailExpertLaneResponseSchema,
  inboundEmailExpertSettingsPatchRequestSchema,
  inboundEmailExpertSettingsResponseSchema,
  inboundEmailRulesSchema,
  inboundEmailSimulationSchema,
  type InboundEmailMessageDetail,
  type InboundEmailExpertLaneResponse,
  type InboundEmailExpertSettingsPatchRequest,
  type InboundEmailExpertSettingsResponse,
  type InboundEmailSimulationDraftSettings,
  type InboundEmailMessages,
  type InboundEmailRules,
  type InboundEmailRulesPatch,
  type InboundEmailSimulation,
  type InboundEmailSummary,
  type InboundEmailVerdict,
  type InboundEmailWindow,
  inboundEmailSummarySchema,
} from '@sara/contracts'

import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'

export type {
  InboundEmailAbsence,
  InboundEmailAbsenceReason,
  InboundEmailAdvancedBlock,
  InboundEmailBand,
  InboundEmailConfidence,
  InboundEmailExpertIntakeValues,
  InboundEmailExpertLane,
  InboundEmailExpertLaneResponse,
  InboundEmailExpertLaneResponseValue,
  InboundEmailExpertQualification,
  InboundEmailExpertRatingValues,
  InboundEmailExpertSettingsPatchRequest,
  InboundEmailExpertSettingsResponse,
  InboundEmailExpertTopicValues,
  InboundEmailFactor,
  InboundEmailListItem,
  InboundEmailMessageDetail,
  InboundEmailMessages,
  InboundEmailNamedRef,
  InboundEmailRuleGroupId,
  InboundEmailRuleGroups,
  InboundEmailRules,
  InboundEmailRulesPatch,
  InboundEmailSimulation,
  InboundEmailSimulationDraftSettings,
  InboundEmailSimulationFacts,
  InboundEmailSimulationOutcome,
  InboundEmailSimulationRow,
  InboundEmailSummary,
  InboundEmailTrustLevel,
  InboundEmailVerdict,
  InboundEmailWindow,
} from '@sara/contracts'

/**
 * Client for the canonical inbound email rating surface.
 *
 * Every response is parsed against the shared contract before it reaches a component: a payload
 * that does not match is an error, not something the UI renders defensively around. The lane
 * endpoints are deliberately not reachable from here (spec §7).
 */
export class InboundEmailRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'InboundEmailRequestError'
  }
}

/** The caller is authenticated but not allowed to read this surface. Drives the forbidden state. */
export function isForbidden(error: unknown): boolean {
  return error instanceof InboundEmailRequestError && (error.status === 401 || error.status === 403)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function boundedMessage(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim().slice(0, 240)
    : fallback
}

function failureCode(payload: unknown, fallback: string): string {
  return isRecord(payload) && typeof payload.code === 'string'
    ? payload.code.slice(0, 100)
    : fallback
}

async function request<T>(input: {
  path: string
  init?: RequestInit
  parse: (payload: unknown) => { success: true; data: T } | { success: false }
  failureCode: string
  failureMessage: string
  invalidCode: string
  invalidMessage: string
}): Promise<T> {
  const response = await authFetch(`${getApiBaseUrl()}${INBOUND_EMAIL_API_BASE}${input.path}`, {
    cache: 'no-store',
    ...input.init,
  })
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    throw new InboundEmailRequestError(
      response.status,
      failureCode(payload, input.failureCode),
      boundedMessage(isRecord(payload) ? payload.error : null, input.failureMessage)
    )
  }
  const parsed = input.parse(payload)
  if (!parsed.success) {
    throw new InboundEmailRequestError(502, input.invalidCode, input.invalidMessage)
  }
  return parsed.data
}

export async function getInboundEmailSummary(input?: {
  window?: InboundEmailWindow
  signal?: AbortSignal
}): Promise<InboundEmailSummary> {
  const query = new URLSearchParams()
  if (input?.window) query.set('window', input.window)
  const suffix = query.size > 0 ? `?${query.toString()}` : ''
  return request({
    path: `/summary${suffix}`,
    init: { signal: input?.signal },
    parse: (payload) => inboundEmailSummarySchema.safeParse(payload),
    failureCode: 'INBOUND_EMAIL_SUMMARY_REQUEST_FAILED',
    failureMessage: 'Unable to load the inbound email summary.',
    invalidCode: 'INVALID_INBOUND_EMAIL_SUMMARY_RESPONSE',
    invalidMessage: 'The inbound email summary returned an invalid response.',
  })
}

export async function getInboundEmailMessages(input?: {
  window?: InboundEmailWindow
  verdict?: InboundEmailVerdict
  limit?: number
  cursor?: string
  signal?: AbortSignal
}): Promise<InboundEmailMessages> {
  const query = new URLSearchParams()
  if (input?.window) query.set('window', input.window)
  if (input?.verdict) query.set('verdict', input.verdict)
  if (typeof input?.limit === 'number') query.set('limit', String(input.limit))
  if (input?.cursor) query.set('cursor', input.cursor)
  const suffix = query.size > 0 ? `?${query.toString()}` : ''
  return request({
    path: `/messages${suffix}`,
    init: { signal: input?.signal },
    parse: (payload) => inboundEmailMessagesSchema.safeParse(payload),
    failureCode: 'INBOUND_EMAIL_MESSAGES_REQUEST_FAILED',
    failureMessage: 'Unable to load recent mail.',
    invalidCode: 'INVALID_INBOUND_EMAIL_MESSAGES_RESPONSE',
    invalidMessage: 'Recent mail returned an invalid response.',
  })
}

export async function getInboundEmailMessageDetail(input: {
  id: string
  signal?: AbortSignal
}): Promise<InboundEmailMessageDetail> {
  return request({
    path: `/messages/${encodeURIComponent(input.id)}`,
    init: { signal: input.signal },
    parse: (payload) => inboundEmailMessageDetailSchema.safeParse(payload),
    failureCode: 'INBOUND_EMAIL_MESSAGE_REQUEST_FAILED',
    failureMessage: 'Unable to load this message.',
    invalidCode: 'INVALID_INBOUND_EMAIL_MESSAGE_RESPONSE',
    invalidMessage: 'This message returned an invalid response.',
  })
}

export async function getInboundEmailRules(input?: {
  signal?: AbortSignal
}): Promise<InboundEmailRules> {
  return request({
    path: '/rules',
    init: { signal: input?.signal },
    parse: (payload) => inboundEmailRulesSchema.safeParse(payload),
    failureCode: 'INBOUND_EMAIL_RULES_REQUEST_FAILED',
    failureMessage: 'Unable to load your rules.',
    invalidCode: 'INVALID_INBOUND_EMAIL_RULES_RESPONSE',
    invalidMessage: 'Your rules returned an invalid response.',
  })
}

export async function getInboundEmailExpertSettings(input?: {
  signal?: AbortSignal
}): Promise<InboundEmailExpertSettingsResponse> {
  return request({
    path: '/expert',
    init: { signal: input?.signal },
    parse: (payload) => inboundEmailExpertSettingsResponseSchema.safeParse(payload),
    failureCode: 'INBOUND_EMAIL_EXPERT_SETTINGS_REQUEST_FAILED',
    failureMessage: 'Unable to load Expert settings.',
    invalidCode: 'INVALID_INBOUND_EMAIL_EXPERT_SETTINGS_RESPONSE',
    invalidMessage: 'Expert settings returned an invalid response.',
  })
}

export async function updateInboundEmailExpertSettings(input: {
  patch: InboundEmailExpertSettingsPatchRequest
  signal?: AbortSignal
}): Promise<InboundEmailExpertLaneResponse> {
  const patch = inboundEmailExpertSettingsPatchRequestSchema.parse(input.patch)
  return request({
    path: '/expert',
    init: {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
      signal: input.signal,
    },
    parse: (payload) => inboundEmailExpertLaneResponseSchema.safeParse(payload),
    failureCode: 'INBOUND_EMAIL_EXPERT_SETTINGS_UPDATE_FAILED',
    failureMessage: 'Unable to save Expert settings.',
    invalidCode: 'INVALID_INBOUND_EMAIL_EXPERT_SETTINGS_RESPONSE',
    invalidMessage: 'Saving Expert settings returned an invalid response.',
  })
}

export async function updateInboundEmailRules(input: {
  patch: InboundEmailRulesPatch
  signal?: AbortSignal
}): Promise<InboundEmailRules> {
  return request({
    path: '/rules',
    init: {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input.patch),
      signal: input.signal,
    },
    parse: (payload) => inboundEmailRulesSchema.safeParse(payload),
    failureCode: 'INBOUND_EMAIL_RULES_UPDATE_FAILED',
    failureMessage: 'Unable to save your rules.',
    invalidCode: 'INVALID_INBOUND_EMAIL_RULES_RESPONSE',
    invalidMessage: 'Saving your rules returned an invalid response.',
  })
}

export async function simulateInboundEmailRules(input: {
  patch: InboundEmailRulesPatch
  window?: InboundEmailWindow
  sampleSize?: number
  signal?: AbortSignal
}): Promise<InboundEmailSimulation> {
  return request({
    path: '/rules/simulate',
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rules: input.patch,
        ...(input.window ? { window: input.window } : {}),
        ...(typeof input.sampleSize === 'number' ? { sample_size: input.sampleSize } : {}),
      }),
      signal: input.signal,
    },
    parse: (payload) => inboundEmailSimulationSchema.safeParse(payload),
    failureCode: 'INBOUND_EMAIL_SIMULATE_FAILED',
    failureMessage: 'Unable to show what would change.',
    invalidCode: 'INVALID_INBOUND_EMAIL_SIMULATION_RESPONSE',
    invalidMessage: 'The preview returned an invalid response.',
  })
}

/**
 * Preview a complete Expert draft through the same canonical, non-persisting simulator as Rules.
 * Cursor pages stay bound to the first page's server-issued draft fingerprint.
 */
export async function simulateInboundEmailExpert(input: {
  draftSettings: InboundEmailSimulationDraftSettings
  window?: InboundEmailWindow
  sampleSize?: number
  cursor?: string
  draftFingerprint?: string
  signal?: AbortSignal
}): Promise<InboundEmailSimulation> {
  return request({
    path: '/rules/simulate',
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        draft_settings: input.draftSettings,
        ...(input.window ? { window: input.window } : {}),
        ...(typeof input.sampleSize === 'number' ? { sample_size: input.sampleSize } : {}),
        ...(input.cursor ? { cursor: input.cursor } : {}),
        ...(input.draftFingerprint ? { draft_fingerprint: input.draftFingerprint } : {}),
      }),
      signal: input.signal,
    },
    parse: (payload) => inboundEmailSimulationSchema.safeParse(payload),
    failureCode: 'INBOUND_EMAIL_EXPERT_SIMULATE_FAILED',
    failureMessage: 'Unable to calculate the Expert preview.',
    invalidCode: 'INVALID_INBOUND_EMAIL_SIMULATION_RESPONSE',
    invalidMessage: 'The preview returned an invalid response.',
  })
}

import type {
  EmailClassificationPage,
  EmailClassificationReason,
  EmailClassificationRule,
} from './email-gate-emails'

export interface ClassificationReasonsResponse {
  rows: EmailClassificationReason[]
  can_write: boolean
}
export type ClassificationRulesResponse = EmailClassificationPage<EmailClassificationRule> & {
  can_write: boolean
}
async function classificationSettingsRequest<T>(
  path: string,
  method = 'GET',
  body?: unknown
): Promise<T> {
  const response = await authFetch(`${getApiBaseUrl()}${INBOUND_EMAIL_API_BASE}${path}`, {
    method,
    cache: 'no-store',
    ...(body === undefined
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  if (!response.ok)
    throw new InboundEmailRequestError(
      response.status,
      'CLASSIFICATION_REQUEST_FAILED',
      `Classification request failed: ${response.status}`
    )
  return response.json()
}
export function getClassificationReasons(): Promise<ClassificationReasonsResponse> {
  return classificationSettingsRequest('/classification-reasons?include_archived=true')
}
export function addClassificationReason(label: string): Promise<ClassificationReasonsResponse> {
  return classificationSettingsRequest('/classification-reasons', 'POST', { label })
}
export function updateClassificationReason(
  id: string,
  patch: { label?: string; sort_order?: number; archived?: boolean }
): Promise<ClassificationReasonsResponse> {
  return classificationSettingsRequest(
    `/classification-reasons/${encodeURIComponent(id)}`,
    'PATCH',
    patch
  )
}
export function getClassificationRules(offset = 0): Promise<ClassificationRulesResponse> {
  return classificationSettingsRequest(`/classification-rules?limit=50&offset=${offset}`)
}
export function undoClassificationRule(
  id: string
): Promise<{ rule: EmailClassificationRule; can_write: boolean }> {
  return classificationSettingsRequest(
    `/classification-rules/${encodeURIComponent(id)}/undo`,
    'POST',
    {}
  )
}

const authorityDeliverySettingsSchema = z
  .object({
    senders: z.array(z.string().email()),
    defaults: z.array(z.string().email()),
    revision: z.string().min(1),
  })
  .strict()

export type AuthorityDeliverySettings = z.infer<typeof authorityDeliverySettingsSchema>

export async function getAuthorityDeliverySettings(input?: {
  signal?: AbortSignal
}): Promise<AuthorityDeliverySettings> {
  return request({
    path: '/authority-delivery',
    init: { signal: input?.signal },
    parse: (payload) => authorityDeliverySettingsSchema.safeParse(payload),
    failureCode: 'AUTHORITY_DELIVERY_SETTINGS_REQUEST_FAILED',
    failureMessage: 'Unable to load authority delivery settings.',
    invalidCode: 'INVALID_AUTHORITY_DELIVERY_SETTINGS_RESPONSE',
    invalidMessage: 'Authority delivery settings returned an invalid response.',
  })
}

export async function updateAuthorityDeliverySettings(input: {
  senders: string[]
  expected_revision: string
}): Promise<AuthorityDeliverySettings> {
  return request({
    path: '/authority-delivery',
    init: {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
    parse: (payload) => authorityDeliverySettingsSchema.safeParse(payload),
    failureCode: 'AUTHORITY_DELIVERY_SETTINGS_UPDATE_FAILED',
    failureMessage: 'Unable to save authority delivery settings.',
    invalidCode: 'INVALID_AUTHORITY_DELIVERY_SETTINGS_RESPONSE',
    invalidMessage: 'Saving authority delivery settings returned an invalid response.',
  })
}

const mailIndexReleaseValuesSchema = z.object({
  enabled: z.boolean(), folders: z.array(z.string().uuid()).max(1000),
  full_folders: z.array(z.string().uuid()).max(1000).optional(),
  max_per_day: z.number().int().min(0).max(10000),
})
const mailIndexReleaseViewSchema = mailIndexReleaseValuesSchema.extend({
  revision: z.string().regex(/^[a-f0-9]{64}$/), saved: z.boolean(), configured: z.boolean(), admitted_today: z.number().int().min(0), cutoff: z.string().nullable(),
  accounts: z.array(z.object({ id: z.string().uuid(), label: z.string(), provider: z.string(), status: z.string(),
    classification: z.object({
      total: z.number().int().nonnegative(), classified: z.number().int().nonnegative(),
      excluded: z.number().int().nonnegative(), open: z.number().int().nonnegative(),
      excluded_by_reason: z.object({ inactive_account: z.number().int().nonnegative(),
        hidden_sender: z.number().int().nonnegative(), no_ai_usage: z.number().int().nonnegative(), private: z.number().int().nonnegative() }),
    }),
    folders: z.array(z.object({ id: z.string().uuid(), name: z.string() })) })),
})
export type MailIndexReleaseValues = z.infer<typeof mailIndexReleaseValuesSchema>
export type MailIndexReleaseView = z.infer<typeof mailIndexReleaseViewSchema>
export type MailProcessingLevel = 'full' | 'staged' | 'index'

export function getMailIndexReleaseSettings(input?: { signal?: AbortSignal }): Promise<MailIndexReleaseView> {
  return request({ path: '/index-release', init: { signal: input?.signal },
    parse: payload => mailIndexReleaseViewSchema.safeParse(payload),
    failureCode: 'MAIL_INDEX_SETTINGS_READ_FAILED', failureMessage: 'Unable to load historical mail settings.',
    invalidCode: 'MAIL_INDEX_SETTINGS_INVALID_RESPONSE', invalidMessage: 'Historical mail settings returned an invalid response.' })
}
export function updateMailIndexReleaseSettings(input: {
  settings: MailIndexReleaseValues; expected_revision: string
}): Promise<MailIndexReleaseView> {
  return request({ path: '/index-release', init: { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) },
    parse: payload => mailIndexReleaseViewSchema.safeParse(payload),
    failureCode: 'MAIL_INDEX_SETTINGS_WRITE_FAILED', failureMessage: 'Unable to save historical mail settings.',
    invalidCode: 'MAIL_INDEX_SETTINGS_INVALID_RESPONSE', invalidMessage: 'Saving historical mail settings returned an invalid response.' })
}
