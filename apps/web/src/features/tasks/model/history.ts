/**
 * One task's history, as the drawer draws it.
 *
 * A history entry is a database revision: it names a table, an operation and a list of column
 * names, and it carries the row before and after the change. None of that is copy. This module is
 * where a revision stops being a revision and becomes four translation keys and a tone — the
 * visible sentences never print `changed_fields` or `patch`; Core's authorized actor label
 * is used for the human-readable sentence (UI-004).
 *
 * Every mapping is closed. An `action` the backend adds tomorrow renders as "something changed"
 * rather than as the word `soft_delete`, and a column this drawer has no name for renders as "and
 * something else" rather than as `assignee_user_profile_id`. That is the whole point: the surface
 * states what it can name, and says plainly that there was more.
 *
 * Keys are relative to `tasks.detail.activity`, which is the namespace the section translates in.
 */

import { TASK_WORKFLOW_STATUS_KEYS, type TaskWorkflowStatusKey } from '@sara/contracts'
import type { TaskHistoryEntry } from '@/lib/api/tasks'

/** The dot's colour: what kind of thing happened, not which field it happened to. */
export type TaskHistoryTone = 'created' | 'changed' | 'removed' | 'restored'

export interface TaskHistoryRow {
  readonly id: string
  /** `action.*` — the sentence, with the entity as its one placeholder. */
  readonly actionKey: string
  /** `entity.*` — what the sentence is about. */
  readonly entityKey: string
  /** `actorKind.*` — fallback when Core has no authorized display name. */
  readonly actorKindKey: string
  /** Core resolved the real display name under the viewer's authorization. */
  readonly actorLabel: string | null
  /** Fixed provenance copy uses only the principal's display name, never execution metadata. */
  readonly principalMailProvenance: { readonly name: string | null } | null
  readonly sentenceAction: 'created' | 'changed' | 'removed' | 'restored' | 'withdrawn'
  readonly statusChange: {
    readonly from: TaskWorkflowStatusKey
    readonly to: TaskWorkflowStatusKey
  } | null
  /** `field.*` and `fieldOther` — what changed, named, deduplicated, in a stable order. */
  readonly fieldKeys: readonly string[]
  readonly tone: TaskHistoryTone
  /** ISO 8601. Formatted only through `@/i18n/formats`, by the section. */
  readonly at: string
}

const ACTION_KEY: Record<string, string> = {
  create: 'action.create',
  update: 'action.update',
  delete: 'action.delete',
  soft_delete: 'action.softDelete',
  restore: 'action.restore',
}

const ACTION_TONE: Record<string, TaskHistoryTone> = {
  create: 'created',
  update: 'changed',
  delete: 'removed',
  soft_delete: 'removed',
  restore: 'restored',
}

const ENTITY_KEY: Record<string, string> = {
  task: 'entity.task',
  subtask: 'entity.subtask',
}

const ACTOR_KIND_KEY: Record<string, string> = {
  user: 'actorKind.user',
  agent: 'actorKind.agent',
  system: 'actorKind.system',
}

/**
 * The columns this drawer has a name for.
 *
 * Both assignee columns land on one key, because "assignee" is one thing to a reader and two
 * columns to the store — a change from a user to an AI employee touches both and is still one
 * change of assignee.
 */
const FIELD_KEY: Record<string, string> = {
  title: 'field.title',
  description: 'field.description',
  status: 'field.status',
  priority: 'field.priority',
  assignee_user_profile_id: 'field.assignee',
  assigned_agent_id: 'field.assignee',
  due_date: 'field.dueDate',
  board_id: 'field.board',
}

/** Everything the maps above do not name. */
const ACTION_FALLBACK_KEY = 'action.other'
const ENTITY_FALLBACK_KEY = 'entity.other'
const ACTOR_KIND_FALLBACK_KEY = 'actorKind.system'
const FIELD_FALLBACK_KEY = 'fieldOther'
const FALLBACK_TONE: TaskHistoryTone = 'changed'
const HISTORY_STATUS_FIELD = 'status' satisfies TaskHistoryEntry['changed_fields'][number]

function workflowStatus(value: unknown): TaskWorkflowStatusKey | null {
  return typeof value === 'string' && TASK_WORKFLOW_STATUS_KEYS.some((status) => status === value)
    ? (value as TaskWorkflowStatusKey)
    : null
}

function statusChangeOf(entry: TaskHistoryEntry): TaskHistoryRow['statusChange'] {
  if (entry.action !== 'update' || !entry.changed_fields.includes(HISTORY_STATUS_FIELD)) return null
  const from = workflowStatus(entry.before?.status)
  const to = workflowStatus(entry.after?.status)
  return from && to && from !== to ? { from, to } : null
}

/**
 * The named fields of one entry, deduplicated, in the order this module names them.
 *
 * Order comes from `FIELD_KEY` rather than from the backend's array, so two entries that changed
 * the same two columns read the same way round. Unnamed columns collapse into one "something else",
 * because a reader learns nothing from being told there were three of them.
 */
function fieldKeysOf(changedFields: readonly string[]): string[] {
  const named = new Set<string>()
  let hasUnnamed = false

  for (const field of changedFields) {
    const key = FIELD_KEY[field]
    if (key) named.add(key)
    else hasUnnamed = true
  }

  const ordered = Object.values(FIELD_KEY).filter((key) => named.has(key))
  const deduplicated = Array.from(new Set(ordered))

  return hasUnnamed ? [...deduplicated, FIELD_FALLBACK_KEY] : deduplicated
}

/** The author took his proposal back: an entry holds only what changed, and Core writes this as the reason. */
function isWithdrawal(entry: TaskHistoryEntry): boolean {
  return entry.actor_type === 'agent' && (entry.after?.outcome === 'replaced' || entry.after?.outcome === 'retired') &&
    typeof entry.after.closed_reason === 'string' && /^Von .+ zurückgezogen: /u.test(entry.after.closed_reason)
}

/** Newest first, and stable: two entries written in the same second keep the backend's order. */
export function toTaskHistoryRows(entries: readonly TaskHistoryEntry[]): TaskHistoryRow[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => {
      const byTime = Date.parse(right.entry.created_at) - Date.parse(left.entry.created_at)
      return byTime === 0 ? left.index - right.index : byTime
    })
    .map(({ entry }) => ({
      id: entry.id,
      actionKey: ACTION_KEY[entry.action] ?? ACTION_FALLBACK_KEY,
      entityKey: ENTITY_KEY[entry.entity] ?? ENTITY_FALLBACK_KEY,
      actorKindKey: ACTOR_KIND_KEY[entry.actor_type] ?? ACTOR_KIND_FALLBACK_KEY,
      actorLabel: entry.actor_label.trim() || null,
      principalMailProvenance:
        entry.principal_mail_provenance?.kind === 'principal_mail'
          ? { name: entry.principal_mail_provenance.principal_display_name?.trim() || null }
          : null,
      sentenceAction: isWithdrawal(entry)
        ? 'withdrawn'
        : entry.action === 'create'
          ? 'created'
          : entry.action === 'delete' || entry.action === 'soft_delete'
            ? 'removed'
            : entry.action === 'restore'
              ? 'restored'
              : 'changed',
      statusChange: isWithdrawal(entry) ? null : statusChangeOf(entry),
      fieldKeys: fieldKeysOf(entry.changed_fields ?? []),
      tone: ACTION_TONE[entry.action] ?? FALLBACK_TONE,
      at: entry.created_at,
    }))
}
