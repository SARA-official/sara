import {
  OBJECT_WIKI_CHANGE_REPORT_SCHEMA,
  type WikiChangeReport,
  type WikiItem,
  type WikiItemAction,
} from '@sara/contracts'
import { z } from 'zod'

import { canonicalJson, sha256Hex } from './ObjectWikiProjectionContracts'

/**
 * Wire and identity contracts of the wiki item actions (design section E).
 *
 * Confirm / Correct / Withdraw are the three gestures the page offers. Withdraw maps to the AU7
 * `retract` action, never to `forget`: the statement stops being used and its history stays
 * visible (decided 2026-08-29). Everything here is pure -- no database, no
 * governed action, no rollout; those live in `ObjectWikiItemActionService`.
 */
export const WIKI_ITEM_ACTION_CONSUMER_ID = 'object-wiki' as const
export const WIKI_ITEM_ACTION_PROFILE_ID = 'object_wiki.v1' as const
export const WIKI_ITEM_ACTION_SOURCE_CLASS = 'current-policy-visible-lineage' as const
export const WIKI_CORRECTION_MAX_LENGTH = 4_000
export const WIKI_REVISION_HISTORY_LIMIT = 100

/** AU7 action per user gesture. `withdraw` is `retract`; `forget` is deliberately not reachable. */
export const WIKI_GOVERNED_ACTION: Readonly<
  Record<WikiItemAction, 'confirm' | 'correct' | 'retract'>
> = Object.freeze({ confirm: 'confirm', correct: 'correct', withdraw: 'retract' })

const HASH_PATTERN = /^[a-f0-9]{64}$/
const REASON_CODE_PATTERN = /^[A-Z0-9_]{1,80}$/
const CLIENT_REVISION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/

export const ObjectWikiItemActionRequestSchema = z
  .object({
    request_id: z.string().regex(CLIENT_REVISION_PATTERN),
    action: z.enum(['confirm', 'correct', 'withdraw']),
    unit_id: z.string().uuid(),
    expected: z
      .object({
        projection_id: z.string().uuid(),
        head_version: z.number().int().nonnegative(),
        unit_set_hash: z.string().regex(HASH_PATTERN),
        unit_head: z
          .object({
            head_key_hash: z.string().regex(HASH_PATTERN),
            head_version: z.number().int().positive(),
          })
          .strict(),
      })
      .strict(),
    correction_text: z.string().min(1).max(WIKI_CORRECTION_MAX_LENGTH).optional(),
    reason_code: z.string().regex(REASON_CODE_PATTERN).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.action === 'correct' && !value.correction_text?.trim()) {
      context.addIssue({ code: 'custom', path: ['correction_text'], message: 'required' })
    }
    if (value.action !== 'correct' && value.correction_text !== undefined) {
      context.addIssue({ code: 'custom', path: ['correction_text'], message: 'not allowed' })
    }
  })

export type ObjectWikiItemActionRequest = z.infer<typeof ObjectWikiItemActionRequestSchema>

/** A unit withdrawal does not need a rendered page; its real AU7 heads are the fence. */
export const ObjectWikiUnitRetractionInputSchema = z.object({
  action: z.enum(['prepare_retract', 'retract', 'prepare_restore', 'restore']),
  unit_id: z.string().uuid(),
  request_id: z.string().regex(CLIENT_REVISION_PATTERN).optional(),
  expected_revision: z.number().int().positive().optional(),
  expected_head_versions: z.record(z.string().regex(HASH_PATTERN), z.number().int().positive())
    .refine(value => Object.keys(value).length <= 32,
      'Copy the complete head fence from preparation.').optional(),
}).strict()

export const ObjectWikiUnitRetractionRequestSchema = ObjectWikiUnitRetractionInputSchema.superRefine((value, ctx) => {
  if (value.action === 'retract' || value.action === 'restore') {
    if ((!value.expected_head_versions || Object.keys(value.expected_head_versions).length === 0 || value.action === 'restore') && !value.expected_revision)
      ctx.addIssue({ code: 'custom', path: ['expected_revision'], message: 'required for headless retract and restore' })
    if (!value.request_id) ctx.addIssue({ code: 'custom', path: ['request_id'], message: 'required' })
    if (!value.expected_head_versions) ctx.addIssue({ code: 'custom', path: ['expected_head_versions'], message: 'required' })
  }
})

/** A unit correction uses the same AU7 head fence without requiring a rendered Wiki page. */
export const ObjectWikiUnitCorrectionInputSchema = z.object({
  action: z.enum(['prepare_correct', 'correct_unit']),
  unit_id: z.string().uuid(),
  request_id: z.string().regex(CLIENT_REVISION_PATTERN).optional(),
  expected_revision: z.number().int().positive().optional(),
  expected_head_versions: z.record(z.string().regex(HASH_PATTERN), z.number().int().positive())
    .refine(value => Object.keys(value).length <= 32,
      'Copy the complete nonempty head fence from prepare_correct.').optional(),
  correction_text: z.string().min(1).max(WIKI_CORRECTION_MAX_LENGTH).optional(),
}).strict()

export const ObjectWikiUnitCorrectionRequestSchema = ObjectWikiUnitCorrectionInputSchema.superRefine((value, ctx) => {
  if (value.action === 'correct_unit') {
    if ((!value.expected_head_versions || Object.keys(value.expected_head_versions).length === 0) && !value.expected_revision)
      ctx.addIssue({ code: 'custom', path: ['expected_revision'], message: 'required for a historical correction' })
    if (!value.request_id) ctx.addIssue({ code: 'custom', path: ['request_id'], message: 'required' })
    if (!value.expected_head_versions) ctx.addIssue({ code: 'custom', path: ['expected_head_versions'], message: 'required' })
    if (!value.correction_text?.trim()) ctx.addIssue({ code: 'custom', path: ['correction_text'], message: 'required' })
  } else if (value.correction_text !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['correction_text'], message: 'not allowed' })
  }
})

export const ObjectWikiUnitActionRequestSchema = z.union([
  ObjectWikiUnitRetractionRequestSchema,
  ObjectWikiUnitCorrectionRequestSchema,
])

export const ObjectWikiRevertRequestSchema = z
  .object({ request_id: z.string().regex(CLIENT_REVISION_PATTERN) })
  .strict()

/**
 * Every failure the action path can produce, carrying the wire code the client already maps
 * (`apps/web/src/lib/api/object-wiki.ts`) and, for a conflict, the head the page must reload to.
 */
export type ObjectWikiItemActionErrorCode =
  | 'WIKI_STALE_HEAD'
  | 'WIKI_ACTIONS_DISABLED'
  | 'AU7_STALE_PRECONDITION'
  | 'AU7_IDEMPOTENCY_CONFLICT'
  | 'AU7_DECISION_MISSING'
  | 'WIKI_REVERT_UNAVAILABLE'
  | 'INVALID_REQUEST'
  | 'AUTH_REQUIRED'
  | 'WIKI_ACTION_FAILED'

export class ObjectWikiItemActionError extends Error {
  constructor(
    readonly code: ObjectWikiItemActionErrorCode,
    message: string,
    readonly statusCode: 400 | 401 | 403 | 404 | 409 | 500,
    readonly current: {
      readonly projection_id: string
      readonly head_version: number
    } | null = null
  ) {
    super(message)
    this.name = 'ObjectWikiItemActionError'
  }
}

export function wikiActionReasonCode(
  action: WikiItemAction | 'revert',
  requested?: string
): string {
  return requested?.trim() || `USER_${action.toUpperCase()}`
}

/** Deterministic identity so the same `request_id` retried is byte-identical, never a second row. */
export function stableWikiRevisionUuid(namespace: string, value: unknown): string {
  const digest = sha256Hex(`${namespace} ${canonicalJson(value)}`)
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `4${digest.slice(13, 16)}`,
    `a${digest.slice(17, 20)}`,
    digest.slice(20, 32),
  ].join('-')
}

export function wikiRevisionIdFor(tenantId: string, clientRevisionId: string): string {
  return stableWikiRevisionUuid('sara.object-wiki-revision-id.v1', { tenantId, clientRevisionId })
}

export function wikiRevisionSourceRefIdFor(tenantId: string, clientRevisionId: string): string {
  return stableWikiRevisionUuid('sara.object-wiki-revision-source-ref.v1', {
    tenantId,
    clientRevisionId,
  })
}

/** The exposure the page showed for the acted-on item; the AU4 current read exposes only these two. */
export function wikiItemExposureState(item: Pick<WikiItem, 'contested'>): string {
  return item.contested ? 'contested' : 'active'
}

export interface WikiChangeReportInput {
  readonly revisionId: string
  readonly action: WikiItemAction | 'revert'
  readonly unitId: string
  readonly item: Pick<WikiItem, 'support_state' | 'confirmation_state' | 'contested'>
  readonly beforeHeadVersion: number
  readonly governedActionId: string
  readonly operationId: string
  readonly exactRetry: boolean
  readonly semanticDetails: Readonly<Record<string, unknown>>
}

/**
 * The change report, derived from what the AU7 adapter actually did rather than from what the
 * gesture was named. `confirm` appends a `user_confirmed` assessment and leaves the head active;
 * `correct` contests the head and proposes a correction whose superseding unit does not exist yet;
 * `retract` makes the head inactive and touches neither assessment state. Every path moves the
 * head by exactly one version, which is what makes the next read regenerate.
 */
export function buildWikiChangeReport(input: WikiChangeReportInput): WikiChangeReport {
  const exposureState = readStringDetail(input.semanticDetails, 'exposureState')
  const confirmationState = readStringDetail(input.semanticDetails, 'confirmationState')
  return {
    schema: OBJECT_WIKI_CHANGE_REPORT_SCHEMA,
    revision_id: input.revisionId,
    action: input.action,
    unit_id: input.unitId,
    before: {
      support_state: input.item.support_state,
      confirmation_state: input.item.confirmation_state,
      exposure_state: wikiItemExposureState(input.item),
      head_version: input.beforeHeadVersion,
    },
    after: {
      support_state: input.item.support_state,
      confirmation_state:
        confirmationState === 'user_confirmed' ? 'user_confirmed' : input.item.confirmation_state,
      exposure_state: exposureState ?? wikiItemExposureState(input.item),
      head_version: input.beforeHeadVersion + 1,
      superseding_unit_id: readStringDetail(input.semanticDetails, 'supersedingUnitId'),
    },
    governed_action_id: input.governedActionId,
    operation_id: input.operationId,
    projection_regeneration: 'queued_in_background',
    exact_retry: input.exactRetry,
  }
}

function readStringDetail(details: Readonly<Record<string, unknown>>, key: string): string | null {
  const value = details[key]
  return typeof value === 'string' && value.trim() ? value : null
}

/** The heads the acted-on page exposed for exactly this unit; the AU7 precondition is built here. */
export function wikiItemHeadsFor(item: WikiItem, unitId: string): WikiItem['unit_heads'] {
  return item.unit_heads.filter((head) => head.unit_id === unitId)
}

export function wikiProjectionCurrent(stored: {
  readonly projection_id: string
  readonly head_version: number
}): { readonly projection_id: string; readonly head_version: number } {
  return { projection_id: stored.projection_id, head_version: stored.head_version }
}

/**
 * SQLSTATE 23514 from the `object_wiki_revision_guard_v1` trigger is the database re-checking the
 * base-projection fence at INSERT: between the read that produced the page and this write, the
 * projection head moved. That is a conflict, not a server fault.
 */
export function mapWikiRevisionPersistenceError(
  error: unknown,
  current: { readonly projection_id: string; readonly head_version: number }
): unknown {
  const code = wikiErrorCode(error)
  if (code === '23514') {
    return new ObjectWikiItemActionError(
      'WIKI_STALE_HEAD',
      'The page this action was made on is no longer the current one.',
      409,
      current
    )
  }
  if (code === 'WIKI_REVISION_IDEMPOTENCY_CONFLICT') {
    return new ObjectWikiItemActionError(
      'AU7_IDEMPOTENCY_CONFLICT',
      'That request id was already used for a different change.',
      409,
      current
    )
  }
  return error
}

const GOVERNED_CONFLICT_CODES = new Set([
  'AU7_STALE_PRECONDITION',
  'AU7_IDEMPOTENCY_CONFLICT',
  'AU7_ACTION_COMPENSATED',
  'AU7_ACTION_REJECTED',
  'AU7_ACTION_IN_PROGRESS',
])
const GOVERNED_DECISION_CODES = new Set([
  'AU7_DEFAULT_OFF',
  'AU7_DECISION_MISSING',
  'AU7_DECISION_SCOPE_MISMATCH',
  'AU7_SCOPE_INCOMPLETE',
  'AU7_TENANT_SCOPE_MISMATCH',
])

/**
 * AU7 failures reach the client as the codes it already maps. An unrecognised failure is never
 * translated into a conflict the user could "fix" by reloading: it is a 500 with no detail.
 */
export function mapWikiGovernedActionError(
  error: unknown,
  current?: { readonly projection_id: string; readonly head_version: number }
): ObjectWikiItemActionError {
  if (error instanceof ObjectWikiItemActionError) return error
  const code = wikiErrorCode(error)
  if (code && GOVERNED_CONFLICT_CODES.has(code)) {
    return new ObjectWikiItemActionError(
      code === 'AU7_IDEMPOTENCY_CONFLICT' ? 'AU7_IDEMPOTENCY_CONFLICT' : 'AU7_STALE_PRECONDITION',
      wikiErrorMessage(error, 'The unit moved before this change could be applied.'),
      409,
      current
    )
  }
  if (code === 'AU7_OPERATION_DENIED') {
    return new ObjectWikiItemActionError(
      'WIKI_ACTIONS_DISABLED',
      wikiErrorMessage(error, 'The source policy does not permit this action.'),
      403
    )
  }
  if (code && GOVERNED_DECISION_CODES.has(code)) {
    return new ObjectWikiItemActionError(
      'AU7_DECISION_MISSING',
      wikiErrorMessage(error, 'The governed action is not enabled for this exact scope.'),
      403
    )
  }
  return new ObjectWikiItemActionError(
    'WIKI_ACTION_FAILED',
    'The change could not be applied safely.',
    500
  )
}

export function wikiErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object' || !('code' in error)) return null
  return typeof error.code === 'string' ? error.code : null
}

function wikiErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback
}
