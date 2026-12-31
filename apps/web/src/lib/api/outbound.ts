import type {
  DecisionChoice,
  TodayKeepAsIs,
  DecisionOptionSet,
  OutboundAttachmentCandidatesRead,
  OutboundCapabilitiesRead,
  OutboundSendListRead,
  OutboundSendReconcile,
  OutboundSendStatusRead,
} from '@sara/contracts'
import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'
import { assetsAPI } from './assets'

/** The browser sends draft commands only. Core chooses and validates the sender and delivery path. */
export interface OutboundAddress {
  email: string
  name?: string | null
}

export interface OutboundAttachment {
  asset_id: string
  version: number
  filename?: string
}

export type OutboundDeliveryState =
  | 'queued'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'delivery_unknown'
  | 'cancelled'
  /** The hard send gate (8.34) stopped the message; the draft is back in drafts. */
  | 'blocked'

/** Core's capability answer (`GET /api/outbound/capabilities`); never derived in the browser. */
export type OutboundCapabilities = OutboundCapabilitiesRead
export type OutboundSender = OutboundCapabilitiesRead['senders'][number]
export type OutboundSendStatus = OutboundSendStatusRead
export type OutboundAttachmentCandidates = OutboundAttachmentCandidatesRead
export type OutboundReconcileInput = OutboundSendReconcile
/**
 * One contact's sends. `total` is exact for the requested states; `counts` (exact per state) and
 * `next_cursor` come from Cores that page, and are absent from older ones.
 */
export type OutboundSendList = Omit<OutboundSendListRead, 'counts' | 'next_cursor'> &
  Partial<Pick<OutboundSendListRead, 'counts' | 'next_cursor'>>

/** States a user still waits for or has to act on; `sent` and `cancelled` are final. */
export const OUTBOUND_OPEN_STATES = [
  'queued',
  'sending',
  'failed',
  'delivery_unknown',
] as const satisfies readonly OutboundDeliveryState[]

export interface OutboundDraft {
  /** Core reused the unchanged empty owner reply instead of creating another draft. */
  reused_empty_reply?: boolean
  reply_sender_choice?: { schema: 'sara.owner-reply-sender.v1'; receiving_account_id: string;
    source_account_id: string; account_email: string; reason: 'receiving_account_cannot_send' }
  id: string
  version: number
  contact_id: string | null
  source_account_id: string | null
  to_addrs: OutboundAddress[]
  cc_addrs: OutboundAddress[]
  bcc_addrs: OutboundAddress[]
  subject: string
  body_text: string | null
  body_html: string | null
  reply_message_id: string | null
  thread_id: string | null
  proposal_source_revision_id: string | null
  attachments: OutboundAttachment[]
  state: 'draft' | 'discarded' | 'queued'
  /** Core's plain-language refusal when the send gate (8.34) stopped this draft; null or absent otherwise. */
  blocked_reason?: string | null
  updated_at: string
  created_at?: string
  decision_options?: DecisionOptionSet | null
  decision_context?: {
    origin: 'chat' | 'background' | 'mail_routine' | 'proposal' | 'unknown'
    chat_href: string | null
    reply: { id: string; from_name: string | null; from_email: string | null; date: string | null; subject: string; excerpt: string | null } | null
  }
}

/**
 * What Core stores with a SARA revision (`composer_revision` of `POST /api/outbound/drafts/:id/revise`).
 * Only the fields the composer reads are typed; `draft_notices` are strings Core already localized.
 */
export interface OutboundComposerRevision {
  schema: 'sara.mail-compose-revision.v1'
  reason: string
  mode?: 'compose' | 'revise'
  /** `kept_previous`: the text and the version are unchanged, the notice says why. */
  revision_check?: { kept_previous: boolean; notice: string | null }
  draft_notices?: string[]
}

/** Answer of the revise route: the draft row plus the revision receipt and the row it replaced. */
export interface OutboundRevisedDraft extends OutboundDraft {
  composer_revision?: OutboundComposerRevision
  previous_version?: OutboundDraft
}

export type OutboundDraftChanges = Pick<
  OutboundDraft,
  | 'source_account_id'
  | 'to_addrs'
  | 'cc_addrs'
  | 'bcc_addrs'
  | 'subject'
  | 'body_text'
  | 'body_html'
  | 'reply_message_id'
  | 'thread_id'
  | 'proposal_source_revision_id'
  | 'contact_id'
  | 'attachments'
>

export interface OutboundSendIntent {
  draft_id: string
  draft_version: number
  request_id: string
}

export interface OutboundSendReceipt {
  id: string
  draft_id: string
  state: OutboundDeliveryState
}

export class OutboundHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Core's stable error code, e.g. `DRAFT_VERSION_CONFLICT` or `CANCEL_NOT_AVAILABLE`. */
    readonly code: string | null = null,
    /** Why a command is unavailable, e.g. `schema_pending`. */
    readonly reasonCode: string | null = null,
    /** Core's `error.details` (e.g. `offending` addresses of an OUTBOUND_BLOCKED refusal). */
    readonly details: Record<string, unknown> | null = null
  ) {
    super(message)
    this.name = 'OutboundHttpError'
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers: {
      ...(await getAuthHeaders()),
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
    cache: 'no-store',
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new OutboundHttpError(
      response.status,
      typeof body?.error?.message === 'string'
        ? body.error.message
        : typeof body?.message === 'string'
          ? body.message
          : `Outbound request failed (${response.status})`,
      typeof body?.error?.code === 'string' ? body.error.code : null,
      typeof body?.error?.reason_code === 'string'
        ? body.error.reason_code
        : typeof body?.error?.details?.reason_code === 'string'
          ? body.error.details.reason_code
          : null,
      body?.error?.details && typeof body.error.details === 'object' ? body.error.details : null
    )
  }
  return (await response.json()) as T
}

function query(params: Record<string, string | number | null | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== '') search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

/** State of a System C entry (10.84): same door as feedback, no verdict; `defer_until` is an ISO datetime with offset. */
export type TodayEntryStateInput = {
  runId: string
  entryRef: string
  requestId: string
  entryRevision?: string
} & ({ action: 'done' | 'hide' } | { action: 'defer'; deferUntil: string } | { action: 'reopen'; undoOf: string })

export const outboundApi = {
  todayEntryState: (input: TodayEntryStateInput) =>
    request<{ id: string }>('/api/decide/feedback', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'today',
        origin: 'today.system_c',
        target_id: input.runId,
        entry_ref: input.entryRef,
        request_id: input.requestId,
        action: input.action,
        ...(input.entryRevision ? { entry_revision: input.entryRevision } : {}),
        ...(input.action === 'defer' ? { defer_until: input.deferUntil } : {}),
        ...(input.action === 'reopen' ? { undo_of: input.undoOf } : {}),
      }),
    }),
  decisionFeedback: (input: {
    kind: 'draft' | 'proposal' | 'question' | 'info'; target_id: string; request_id: string; text?: string
    version?: number; decision?: 'discard'; keep_as_is?: TodayKeepAsIs
  } & Partial<DecisionChoice>) => request<{ id: string }>('/api/decide/feedback', { method: 'POST', body: JSON.stringify(input) }),
  capabilities: (input: { contactId?: string | null; draftId?: string | null } = {}) =>
    request<OutboundCapabilities>(
      `/api/outbound/capabilities${query({ contact_id: input.contactId, draft_id: input.draftId })}`
    ),
  draft: (id: string) => request<OutboundDraft>(`/api/outbound/drafts/${encodeURIComponent(id)}`),
  /** Open drafts, newest first; `total` is exact. */
  drafts: (input: { contactId?: string | null; limit?: number; cursor?: string | null } = {}) =>
    request<{ items: OutboundDraft[]; total: number; next_cursor?: string | null }>(
      `/api/outbound/drafts${query({ contact_id: input.contactId, limit: input.limit, cursor: input.cursor })}`
    ),
  /** Core builds the saved reply, reply-all or forward draft (recipients, account, thread, headers) from one owned message. */
  draftFromMessage: (messageId: string, kind: 'reply' | 'reply_all' | 'forward', requestId: string) =>
    request<OutboundDraft>('/api/outbound/drafts/from-message', {
      method: 'POST',
      body: JSON.stringify({ message_id: messageId, kind, request_id: requestId }),
    }),
  createDraft: (requestId: string, changes: Partial<OutboundDraftChanges>) =>
    request<OutboundDraft>('/api/outbound/drafts', {
      method: 'POST',
      body: JSON.stringify({ request_id: requestId, ...changes }),
    }),
  saveDraft: (
    id: string,
    version: number,
    requestId: string,
    changes: Partial<OutboundDraftChanges>
  ) =>
    request<OutboundDraft>(`/api/outbound/drafts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ expected_version: version, request_id: requestId, ...changes }),
    }),
  /**
   * Owner-only SARA revision of the stored draft (empty text writes, existing text is revised). A new
   * version unless Core keeps the previous text (`composer_revision.revision_check.kept_previous`).
   */
  reviseDraft: (id: string, input: { expected_version: number; request_id: string; instruction: string }) =>
    request<OutboundRevisedDraft>(`/api/outbound/drafts/${encodeURIComponent(id)}/revise`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  chooseDraftAlternative: (id: string, version: number, requestId: string, optionSetId: string, alternativeIndex: number) =>
    request<OutboundDraft>(`/api/outbound/drafts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ expected_version: version, request_id: requestId,
        option_set_id: optionSetId, alternative_index: alternativeIndex }),
    }),
  discardDraft: (id: string, version: number, requestId: string, reason?: string) =>
    request<OutboundDraft>(`/api/outbound/drafts/${encodeURIComponent(id)}/discard`, {
      method: 'POST',
      body: JSON.stringify({ expected_version: version, request_id: requestId, ...(reason ? { reason } : {}) }),
    }),
  sendDraft: async (intent: OutboundSendIntent): Promise<OutboundSendReceipt> => {
    const queued = await request<{ id: string; draft_id: string; status: 'queued' }>(
      '/api/outbound/send',
      {
        method: 'POST',
        body: JSON.stringify({
          draft_id: intent.draft_id,
          expected_version: intent.draft_version,
          request_id: intent.request_id,
        }),
      }
    )
    return { id: queued.id, draft_id: queued.draft_id, state: queued.status }
  },
  sendStatus: (id: string) =>
    request<OutboundSendStatus>(`/api/outbound/send/${encodeURIComponent(id)}`),
  /** Sends drafted for one contact, newest first; `total` is exact (for `states`, when given). */
  sends: (
    contactId: string,
    limit = 20,
    options: { states?: readonly OutboundDeliveryState[]; cursor?: string | null } = {}
  ) =>
    request<OutboundSendList>(
      `/api/outbound/send${query({
        contact_id: contactId,
        limit,
        states: options.states?.length ? options.states.join(',') : null,
        cursor: options.cursor,
      })}`
    ),
  cancelSend: (id: string) =>
    request<OutboundSendStatus>(`/api/outbound/send/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  reconcileSend: (id: string, input: OutboundReconcileInput) =>
    request<OutboundSendStatus>(`/api/outbound/send/${encodeURIComponent(id)}/reconcile`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  retrySend: (id: string, acknowledgeDuplicateRisk: boolean) =>
    request<OutboundSendStatus>(`/api/outbound/send/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
      body: JSON.stringify(acknowledgeDuplicateRisk ? { acknowledge_duplicate_risk: true } : {}),
    }),
  reopenDraft: (id: string) =>
    request<{ draft_id: string; draft_version: number; send: OutboundSendStatus }>(
      `/api/outbound/send/${encodeURIComponent(id)}/reopen`,
      { method: 'POST', body: JSON.stringify({}) }
    ),
  attachmentCandidates: (input: { search?: string; cursor?: string | null; limit?: number } = {}) =>
    request<OutboundAttachmentCandidates>(
      `/api/outbound/attachment-candidates${query({
        search: input.search?.trim() || null,
        cursor: input.cursor,
        limit: input.limit,
      })}`
    ),
  /** Uploads into the caller's DAM; Core decides at send time whether the file is ready. */
  uploadAttachment: async (file: File): Promise<OutboundAttachment> => {
    const asset = await assetsAPI.uploadDirect(file, { usage: 'dam' })
    return {
      asset_id: asset.id,
      version: asset.current_version || 1,
      filename: asset.original_filename || file.name,
    }
  },
}
