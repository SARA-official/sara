/**
 * The workspace read domains, in one place.
 *
 * This constant is the single source the model-facing enum, the adapter registry and the capability
 * card all derive from. Deriving them separately is how an enum value comes to name an adapter that
 * does not exist, and under this design the schema IS the disclosure: a domain the model can select
 * and the server cannot serve is worse than a domain that was never offered, because the refusal
 * arrives after the model has already committed to a plan.
 *
 * v1 ships exactly the domains that have a working adapter. The reserved next values each land one
 * at a time as enum value + filter type + adapter + capability-snapshot re-capture, and are
 * deliberately absent here until that lands: `context` landed as `knowledge` below; `activity`
 * landed next, wrapping the existing Activity Intelligence backend (`ActivityIntelligenceService`,
 * `TaskSupportService`) rather than a new query -- see `ActivityReadAdapter.ts`.
 *
 * Adding a value here is additive to the enum and never a capability version bump: the card derives
 * this list, and the rollout grant is per (capability_id, capability_version), so bumping the
 * version to announce a new domain would silently switch the tool off for every tenant that holds a
 * grant on the old one.
 *
 * `note` and `document` read their own tables directly rather than wrapping an internal service,
 * and that is a measured decision rather than a shortcut: `noteTools.ts` has no read path at all,
 * `NoteService.list` filters soft-deletion by status and never consults `deleted_at`, and
 * `AssetService.list` does not filter `no_ai_usage` -- which for a surface that feeds a model is a
 * correctness problem, not a performance one. See `WorkspaceDocumentReadGateway.ts`.
 *
 * `initiative` is the Projects concept of this product, not a synonym for the `project` table: that
 * table holds 2 rows with zero task links, while `initiative` holds the 7 rows 37 tasks point at
 * (measured 2026-08-28, doc 48).
 *
 * `chat` is the one domain that wraps no internal service at all: no read capability over
 * `chat_threads`/`chat_messages` existed anywhere before it -- the only chat entry the model had was
 * the write `chat_message_create` -- so it reads the source tables through its own gateway
 * (measured 2026-08-28, doc 49 §3).
 *
 * `knowledge` consumes the reserved `context` slot named above rather than adding a tenth concept
 * next to it, and it is called `knowledge` because that is the question it answers: the user asks
 * what SARA knows about someone, not for a context window. It is the exact opposite of `chat` in
 * how it reads -- it owns no query at all and wraps `ObjectWikiProjectionService.read`,
 * the same call the object-wiki route serves the UI page from, so what the model says in chat and
 * what the owner sees on the page cannot drift apart. See `KnowledgeReadAdapter.ts`.
 *
 * `activity` is the eleventh domain and, like `knowledge`, owns no query of its own: it wraps
 * `ActivityIntelligenceService` and `TaskSupportService` -- the same read paths the Activity
 * Intelligence dashboard cards call under `/api/activity-intelligence/*` -- so a chat answer about
 * recent activity, daily metrics, one object's behavior profile or one task's friction/support
 * state cannot drift from what the dashboard shows. It is read-only by construction: the adapter
 * never calls a recalculation path (`recalculateObjectProfile`, `recalculateDailyMetrics`,
 * `updateTaskFrictionReason`, `updateTaskSupportLevel`), so an object whose profile has not been
 * computed yet reads as an honest empty result rather than triggering a write from a read. See
 * `ActivityReadAdapter.ts`.
 */
export const WORKSPACE_READ_DOMAINS = [
  'calendar',
  'email',
  'contact',
  'task',
  'note',
  'document',
  'initiative',
  'company',
  'chat',
  'product_help',
  'knowledge',
  'activity',
  'board',
  'routine',
  'lagebild',
  'my_background_work',
  'current_state',
] as const

export type WorkspaceReadDomain = (typeof WORKSPACE_READ_DOMAINS)[number]

export function isWorkspaceReadDomain(value: unknown): value is WorkspaceReadDomain {
  return typeof value === 'string' && (WORKSPACE_READ_DOMAINS as readonly string[]).includes(value)
}

export function workspaceReadDefaultCount(answerContract: string): number {
  return ['list', 'aggregate', 'relationship'].includes(answerContract) ? 25 : 3
}
