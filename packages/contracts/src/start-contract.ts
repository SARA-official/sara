import type { ApiErrorEnvelope, ApiErrorParam } from './api-error'

/** Stable, locale-independent prioritisation fields owned by the Start backend. */
export interface StartDecisionFields {
  /** One-based display order. Equal relevance is resolved by the backend before this is emitted. */
  rank: number
  reason_key: `start.reason.${string}`
  reason_params: Record<string, ApiErrorParam>
  urgency_band: 'low' | 'normal' | 'high'
  /** True only when the source observation is older than the inclusive 21-day active window. */
  is_stale: boolean
}

/** Additive Start attention item contract. Legacy display fields remain available during migration. */
export interface StartAttentionItemContract extends StartDecisionFields {
  id: string
  kind: 'approval' | 'run' | 'task'
  title: string
  subtitle: string | null
  href: string
  reason: string
  priority: number
  due_at: string | null
  status: string
  metadata: Record<string, unknown>
}

/** Additive Start workforce item contract. Legacy display fields remain available during migration. */
export interface StartWorkforceUpdateContract extends StartDecisionFields {
  id: string
  status: 'running' | 'paused' | 'needs_input' | 'completed' | 'failed'
  title: string
  summary: string
  href: string | null
  updated_at: string
  metadata: Record<string, unknown>
  /**
   * Server-computed away split: true when `updated_at` is at or after the viewer's
   * `last_visit_at`. When the viewer has no recorded last visit the backend admits every
   * update (true), which matches the "nothing to be since yet" first-visit case. Optional so
   * payloads emitted before this field existed stay assignable.
   */
  is_since_last_visit?: boolean
  /**
   * When the run actually began executing, measured from the run's earliest recorded step.
   * `agent_runs` carries no dedicated start column, so this is null for runs that have not
   * produced a step yet (and for any run whose steps are not readable in the caller's scope).
   */
  run_started_at?: string | null
}

/**
 * Closed reason keys for the Continue block. They are deliberately separate from the attention
 * queue's keys so the resume card owns its own copy without inheriting queue phrasing.
 */
export const START_CONTINUE_REASON_KEYS = [
  'start.reason.resumeRecent',
  'start.reason.continueRunNeedsInput',
  'start.reason.continueRunPaused',
  'start.reason.continueRunActive',
  'start.reason.continueTaskOverdue',
  'start.reason.continueTaskInProgress',
  'start.reason.continueTaskOpen',
  'start.reason.continueApprovalPending',
] as const

export type StartContinueReasonKey = (typeof START_CONTINUE_REASON_KEYS)[number]

/**
 * Closed title keys for the Continue block.
 *
 * A continue item's `title` is normally **user content** — a task's name, a note's name, the text
 * the reader actually typed into the ask box — and user content is rendered verbatim and never
 * translated. A title key is emitted only for the remaining case: when nothing nameable could be
 * derived and the label is therefore Start's own copy. The Start surface does not render backend
 * prose as copy, so that copy travels as a key and the catalogue owns the wording.
 */
export const START_CONTINUE_TITLE_KEYS = ['start.resume.titleFallback'] as const

export type StartContinueTitleKey = (typeof START_CONTINUE_TITLE_KEYS)[number]

/**
 * Additive Start continue item contract. The legacy prose `reason` stays untouched; the
 * key/params pair is the locale-independent explanation the resume card renders from.
 */
export interface StartContinueItemContract {
  id: string
  kind: 'resume' | 'run' | 'task' | 'approval' | 'note' | 'email' | 'calendar'
  title: string
  subtitle: string | null
  href: string
  /** Legacy English prose. Retained unchanged for callers that have not migrated. */
  reason: string
  updated_at: string
  metadata: Record<string, unknown>
  reason_key?: StartContinueReasonKey
  reason_params?: Record<string, ApiErrorParam>
  /**
   * Set only when `title` holds Start's own fallback copy rather than user content. Absent means
   * "`title` is the reader's own words" — render it verbatim.
   */
  title_key?: StartContinueTitleKey
}

export interface StartWorkforceUpdateGroupContract {
  agent_id: string | null
  agent_label: string
  avatar_url: string | null
  updates: StartWorkforceUpdateContract[]
}

/** All eight Start HTTP endpoints use the frozen nested API error envelope. */
export type StartApiErrorEnvelope = ApiErrorEnvelope
