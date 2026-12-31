import { systemCEntryIdentity, type SystemCSourceBinding } from './SystemCEntryState'
import { todayDecisionOptionsSchema, type TodayBriefPage, type TodayKeepAsIs, type TodayDecisionOption, todayEditorialFeedbackVerdictSchema, todayEditorialSchema, type TodayEditorialFeedback, type TodayEditorialSection } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import type { LagebildScope } from '../lagebild/types'
import { OperationError } from '../../utils/errors'
import { distinctSystemCOptions } from './SystemCGuards'
import { todayPageCounts } from './TodayCounters'

export interface SystemCFeedbackRow { id: string; created_at: Date | string; label_json: unknown }
export interface SystemCFeedbackHandle { ref: string; source_refs?: readonly string[]; kind?: string; title?: string; original?: Record<string, any> }
export interface SystemCFeedbackProjection {
  feedback: TodayEditorialFeedback[]; limitations: string[]; retained_count: number; omitted_count: number
}

/** Only the saved question can offer an answer. Calendar links and editorial text are evidence only. */
export function savedKeepOption(metadata: Record<string, unknown> | null) {
  if (metadata?.needs_decision !== true || typeof metadata.question_key !== 'string' ||
      !/^[a-f0-9]{64}$/.test(metadata.question_key) || !Array.isArray(metadata.decision_origins) ||
      !metadata.decision_origins.length || typeof metadata.decision_question !== 'string' || !metadata.decision_question.trim()) return
  const options = todayDecisionOptionsSchema.safeParse(metadata.options)
  const keep = options.success ? options.data?.filter(option => option.action_kind === 'keep_as_is') : undefined
  if (keep?.length === 1) return { question_key: metadata.question_key, option_label: keep[0]!.label }
}

type DecisionCard = { primary: readonly string[]; options: readonly TodayDecisionOption[] }
type QuestionRow = { id: string; metadata: Record<string, any>; dismissed_at: Date | null; resolved_at: Date | null }

/** System C can copy a whole set of choices from a same-subject primary alias.
 * A cited supporting source cannot supply choices. Never pick an arbitrary tied alias. */
export async function readQuestions(db: Kysely<Database>, scope: LagebildScope, cards: DecisionCard[]) {
  const ids = [...new Set(cards.flatMap(card => card.primary.flatMap(ref =>
    /^notification:([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(ref)?.[1] ?? [])))]
  if (!ids.length) return new Map<string, QuestionRow>()
  const rows = await db.selectFrom('user_notification').select(['id', 'metadata', 'dismissed_at', 'resolved_at'])
    .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
    .where('type', '=', 'sara.info').where('id', 'in', ids).execute()
  return new Map<string, QuestionRow>(rows.map(row => [`notification:${row.id}`, row]))
}

export function optionSource(card: DecisionCard, questions: Map<string, QuestionRow>) {
  const matches = card.primary.flatMap(ref => {
    const row = questions.get(ref)
    if (!row?.metadata?.question_key) return []
    const parsed = todayDecisionOptionsSchema.safeParse(row.metadata.options)
    if (!parsed.success || !parsed.data) return []
    const options = distinctSystemCOptions(parsed.data)
    return options.length === card.options.length && options.every((option, i) =>
      option.label === card.options[i]?.label && option.action_kind === card.options[i]?.action_kind) ? [row] : []
  })
  if (matches.length === 1 || matches[0] && card.primary[0] === `notification:${matches[0].id}`) return matches[0]
}

/** Check the current reply after the shared edition read, before counts and pagination. */
export async function projectTodayDecisionReplies(db: Kysely<Database>, scope: LagebildScope, page: TodayBriefPage) {
  const cards = new Map<TodayBriefPage['items'][number], DecisionCard>()
  for (const item of page.items) {
    if (item.decision_options?.length) cards.set(item, {
      primary: item.decision_primary_refs ?? [item.ref ?? item.id], options: item.decision_options,
    })
  }
  const questions = await readQuestions(db, scope, [...cards.values()])
  if (!questions.size) return page
  const items = page.items.flatMap(item => {
    const card = cards.get(item)
    const row = card && optionSource(card, questions)
    if (!row) return [item]
    const reply = row.metadata.decision_reply
    if (reply) {
      // Only the exact verified receipt may replace its answered decision in Done.
      // Keep and plain replies close the question without claiming a completed write.
      if (reply.action_kind !== 'prepared' || !item.approval || item.approval.id !== reply.event_id ||
          item.approval.state !== 'accepted' || !item.approval.result?.entries.some(entry => entry.state === 'verified') ||
          item.approval.result.entries.some(entry => entry.state !== 'verified' && entry.state !== 'declined')) return []
      return [{ ...item, section: 'done' as const, decision_options: [], decision_question: null,
        keep_as_is: undefined, decision_notification_id: undefined, expected_text: undefined }]
    }
    const keep = savedKeepOption(row.metadata)
    if (!keep || row.dismissed_at || row.resolved_at) return [item]
    const edition = item.editorial_run_id && item.entry_ref && item.entry_revision
      ? { run_id: item.editorial_run_id, entry_ref: item.entry_ref, entry_revision: item.entry_revision } : undefined
    if (item.editorial_built_at && !edition) return [item]
    const original = item.source_entries?.find(entry => entry.ref === `notification:${row.id}`)
    return [{ ...item, decision_question: original?.decision_question ?? item.decision_question,
      decision_notification_id: row.id, keep_as_is: { ...keep, ...(edition ? { edition } : {}) } }]
  })
  return { ...page, items, counts: todayPageCounts({ ...page, items }) }
}

/** Resolve the displayed card from the owner's one stored Today row. Raw cards have
 * no edition only when the notification is not already covered by an editorial decision. */
export async function verifyTodayKeepCard(db: Kysely<Database>, scope: LagebildScope, id: string, binding: TodayKeepAsIs) {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId)
    throw new OperationError('Decision not found', 'DECISION_NOT_FOUND', 404)
  const ref = `notification:${id}`
  const { rows } = await sql<DecisionCard & { run_id: string | null; entry_ref: string | null; revision: string | null
    origin: { notification_id: string; question_key: string; source_ref: string | null } | null }>`
    WITH saved AS (
      SELECT payload FROM public.lagebild_section
      WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND section='today'
    ), published AS (
      SELECT matter->'primary_refs' AS "primary", matter->'options' AS options,
        matter->>'editorial_run_id' AS run_id, matter->>'matter_key' AS entry_ref, matter->>'entry_revision' AS revision,
        matter->'decision_origin' AS origin
      FROM saved, jsonb_array_elements(payload#>'{system_c,sections,decision,matters}') matter
      WHERE matter->'primary_refs' ? ${ref}
    )
    SELECT * FROM published
    UNION ALL
    SELECT jsonb_build_array(${ref}::text), item->'decision_options', NULL, NULL, NULL, NULL
    FROM saved, jsonb_array_elements(payload#>'{today,page,items}') item
    WHERE NOT EXISTS (SELECT 1 FROM published) AND coalesce(item->>'ref',item->>'id')=${ref}
      AND item->>'entry_kind'='sara_info'
  `.execute(db)
  const card = rows.find(row => binding.edition
    ? row.run_id === binding.edition.run_id && row.entry_ref === binding.edition.entry_ref && row.revision === binding.edition.entry_revision
    : row.entry_ref === null)
  const current = card && Array.isArray(card.options) ? optionSource(card, await readQuestions(db, scope, [card])) : undefined
  if (!card || current?.id !== id || card.origin && (card.origin.notification_id !== id ||
      card.origin.question_key !== binding.question_key || card.origin.source_ref !== (current.metadata.source_ref ?? null)))
    throw new OperationError('Today decision changed', 'TODAY_ENTRY_REVISION_CHANGED', 409)
}

/** Resolve only an owner's saved, successful editorial entry; the client supplies no provenance. */
export async function resolveSystemCFeedbackTarget(db: Kysely<Database>, scope: LagebildScope,
  runId: string, entryRef: string, stateIdentity = false): Promise<{section_before: TodayEditorialSection; section_after: null; source_refs: string[]; entry_revision?: string; source_bindings?: SystemCSourceBinding[]; title?: string}> {
  const actor = getDatabaseTenantContext()
  const missing = () => new OperationError('Decision not found', 'DECISION_NOT_FOUND', 404)
  if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId) throw missing()
  const { rows: [row] } = await sql<{output: unknown; run: {state?: string}; snapshot: unknown; layer: unknown}>`
    SELECT r.output,r.run,coalesce(r.input_snapshot,s.input_snapshot) AS snapshot,
      CASE WHEN ${stateIdentity} THEN (SELECT payload->'system_c' FROM public.lagebild_section
        WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND section='today') ELSE NULL END AS layer
    FROM public.today_system_c_run r
    LEFT JOIN public.today_system_c_run s ON s.tenant_id=r.tenant_id AND s.user_id=r.user_id AND s.id=r.snapshot_run_id
    WHERE r.tenant_id=${scope.tenantId}::uuid AND r.user_id=${scope.userId}::uuid AND r.id=${runId}::uuid
  `.execute(db)
  const output = todayEditorialSchema.safeParse(row?.output)
  if (!row || !['ok', 'unchanged'].includes(row.run?.state ?? '') || !output.success) throw missing()
  const entries = output.data.matters.filter(entry => entry.matter_key === entryRef)
  if (entries.length !== 1 || !entries[0]!.source_refs.length) throw missing()
  const snapshot = row.snapshot && typeof row.snapshot === 'object' ? row.snapshot as Record<string, unknown> : {}
  const map = snapshot.handle_map && typeof snapshot.handle_map === 'object' ? snapshot.handle_map as Record<string, unknown> : {}
  const refs = new Set<string>()
  const sources: SystemCFeedbackHandle[] = []
  for (const handle of entries[0]!.source_refs) {
    const value = map[String(handle)]
    if (!value || typeof value !== 'object' || typeof (value as SystemCFeedbackHandle).ref !== 'string') throw missing()
    const source = value as SystemCFeedbackHandle
    if (!source.ref) throw missing()
    // Contextual provenance can be shared by unrelated matters (for example a
    // calendar/company). Only the cited source's primary identity is the target.
    refs.add(source.ref)
    sources.push(source)
  }
  // Publication may rebind a still-valid source to newer facts after the model call. Use the exact shown revision.
  const layer = row.layer && typeof row.layer === 'object' ? row.layer as {sections?:Record<string,{matters?:any[]}>} : {}
  const published = stateIdentity ? Object.values(layer.sections ?? {}).flatMap(bucket => bucket.matters ?? []).find(entry =>
    entry.matter_key === entryRef && entry.editorial_run_id === runId && /^[a-f0-9]{64}$/.test(entry.entry_revision ?? '') &&
    Array.isArray(entry.source_bindings) && entry.source_bindings.length === refs.size &&
    entry.source_bindings.every((binding:any) => refs.has(binding.ref) && /^[a-f0-9]{64}$/.test(binding.revision ?? ''))) : undefined
  return { section_before: entries[0]!.section, section_after: null, source_refs: [...refs].sort(),
    ...(stateIdentity ? {...(published ? {entry_revision:published.entry_revision,source_bindings:published.source_bindings} : systemCEntryIdentity(sources)),title:entries[0]!.title} : {}) }
}

/** Current source handles are admission proof; a historical feedback ID is never a model handle. */
export function projectSystemCFeedback(rows: readonly SystemCFeedbackRow[],
  handles: Record<number, SystemCFeedbackHandle>, now: Date): SystemCFeedbackProjection {
  const latest = new Map<string, { verdict: TodayEditorialFeedback['verdict']; comment?: string; refs: string[] }>()
  let invalid = rows.filter(row => !Number.isFinite(new Date(row.created_at).getTime())).length
  let future = 0, superseded = 0
  const ordered = rows.filter(row => Number.isFinite(new Date(row.created_at).getTime()))
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime() || b.id.localeCompare(a.id, 'en'))
  for (const row of ordered) {
    const at = new Date(row.created_at).getTime()
    if (at > now.getTime()) { future++; continue }
    const label = row.label_json && typeof row.label_json === 'object' && !Array.isArray(row.label_json)
      ? row.label_json as Record<string, unknown> : {}
    const verdict = todayEditorialFeedbackVerdictSchema.safeParse(label.verdict)
    if (label.origin !== 'today.system_c' || typeof label.entry_ref !== 'string' || !label.entry_ref || !verdict.success ||
        !Array.isArray(label.source_refs) || !label.source_refs.every(ref => typeof ref === 'string') ||
        label.comment != null && typeof label.comment !== 'string') { invalid++; continue }
    if (latest.has(label.entry_ref)) { superseded++; continue }
    latest.set(label.entry_ref, { verdict: verdict.data,
      ...(typeof label.comment === 'string' ? { comment: label.comment } : {}), refs: label.source_refs as string[] })
  }
  const selected = [...latest.values()]
  const current = Object.entries(handles).map(([key, value]) => ({ handle: Number(key), value }))
    .filter(row => Number.isSafeInteger(row.handle) && row.handle > 0).sort((a, b) => a.handle - b.handle)
  const feedback: TodayEditorialFeedback[] = []
  let unavailable = 0
  for (const entry of selected) {
    const match = current.find(({ value }) => entry.refs.includes(value.ref))
    if (!match) { unavailable++; continue }
    feedback.push({ handle: match.handle, verdict: entry.verdict, ...(entry.comment !== undefined ? { comment: entry.comment } : {}) })
  }
  const omitted = Math.max(0, latest.size - selected.length)
  const limitations: string[] = [
    `Feedback coverage: ${feedback.length} of ${latest.size} latest valid owner feedback matters included from ${rows.length} stored history records; ${omitted} omitted by age/count limits (none configured), ${unavailable} without an admitted current source, ${invalid} malformed, ${future} future-dated, ${superseded} superseded history events represented by their latest matter verdict. All admitted latest feedback is in this packet; use workspace_read on the corresponding current source for its original content, following page next. Historical feedback is not a source read grant.`,
  ]
  if (unavailable) limitations.push(`${unavailable} feedback matters have no admitted current source handle; originals remain in feedback history.`)
  if (invalid) limitations.push(`${invalid} malformed feedback records excluded; originals remain in feedback history.`)
  return { feedback, limitations, retained_count: selected.length, omitted_count: omitted + unavailable + invalid + future }
}

/** Actor-scoped history only. The input builder owns final model-text sanitizing, hash and budget. */
export async function readSystemCFeedback(db: Kysely<Database>, scope: LagebildScope,
  handles: Record<number, SystemCFeedbackHandle>, now: Date): Promise<SystemCFeedbackProjection> {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId) throw new Error('TODAY_USER_CONTEXT_REQUIRED')
  const rows = await db.selectFrom('learning_event').select(['id', 'created_at', 'label_json'])
    .where('tenant_id', '=', scope.tenantId).where('actor_user_id', '=', scope.userId)
    .where('event_family', '=', 'decision_feedback').where('event_type', '=', 'today.editorial_feedback')
    .where('target_type', '=', 'today_editorial_run')
    .where('created_at', '<=', now)
    .orderBy('created_at', 'desc').orderBy('id', 'desc').execute()
  return projectSystemCFeedback(rows, handles, now)
}
