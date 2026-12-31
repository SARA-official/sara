import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'
import {
  preparedApprovalSchema, proposedEffectSchema, todayDecisionOptionsSchema, type PreparedApproval, type PreparedApprovalDecision,
  type ProposedEffect, type TodayBriefPage,
} from '@sara/contracts'
import type { CanonicalAgentExecutorInput } from '../../ai-employees/canonical/tools/executor/shared'
import type { Database } from '../../config/database'
import type { PreparedGoogleSeriesCleanup } from '../../coreengine/executor/calendarProviderWrites'
import { bindOperation, checkEffect, missing, stale, verifiedResult, type Effect, type Entry } from './PreparedOperations'
import { OperationError } from '../../utils/errors'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import type { LagebildScope } from '../lagebild/types'
import type { SystemCLayer } from '../today/SystemCResolve'
import { systemCStableJson } from '../today/SystemCInput'

type Db = Kysely<Database>
type Source = PreparedApproval['source']
type Question = NonNullable<Effect['question']>
type Row = Source & {
  thread_id?: string; turn_id?: string; withdrawn_at?: Date | null
  id: string; user_id: string; source_key: string; revision: string; effects: Effect[]
  selected_ids: string[] | null; results: Entry[] | null; decided_at: Date | null
}
const invalid = () => new OperationError('Select only displayed effects and their prerequisites.', 'CHAT_APPROVAL_INVALID_SELECTION', 400)
const digest = (value: unknown) => createHash('sha256').update(systemCStableJson(value)).digest('hex')
const uuid = z.string().uuid()
function owner(scope: LagebildScope) {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId) throw missing()
  return sql`tenant_id = ${scope.tenantId}::uuid and user_id = ${scope.userId}::uuid`
}

// An unchosen clarification can point at an occurrence the owner has just
// hidden or removed. Its calendar grant still supplies receipt authorization,
// but the original email content must no longer be projected or re-created.
function supersededDraft(row: Row, effect: Effect) {
  return effect.draft && row.effects.some((other, index) =>
    other.display.target_ref === effect.display.target_ref && row.results?.[index]?.state === 'verified' &&
    ['calendar_hide','calendar_remove','calendar_remove_copy','calendar_cancel','calendar_end','calendar_decline'].includes(other.display.kind) &&
    row.results?.some(entry => entry.effect_id === effect.display.id && entry.state === 'declined'))
}

function project(row: Row): PreparedApproval {
  const { id, revision, run_id, entry_ref, entry_revision, selected_ids, results } = row
  // Keep the outcome without reproducing any stored text or addresses from
  // removed records, including unselected alternatives covering the same copy.
  const removed = new Set(row.effects.flatMap(({ display }, index) =>
    results?.[index]?.state === 'verified' && ['calendar_remove','calendar_remove_copy','calendar_cancel','calendar_end','calendar_decline'].includes(display.kind)
      ? [display.id, ...(display.conflicts ?? [])] : []))
  return preparedApprovalSchema.parse({
    ...(row.effects[0]?.calendarChoices ? { calendar_choices: row.effects[0].calendarChoices } : {}),
    id, revision, kind: 'prepared', source: { run_id, entry_ref, entry_revision },
    effects: row.effects.map(effect => {
      const { display } = effect
      if (supersededDraft(row, effect)) return {
        ...display, name: display.kind, reason: display.kind, reason_code: undefined, before: null, after: null,
        draft: undefined, subject: null, removed_source: true,
      }
      return removed.has(display.id) && !effect.draft ? {
        ...display, name: display.kind, reason: display.kind, before: null, calendar: undefined, decision: undefined,
        reason_code: undefined, removed_source: true,
      } : display
    }),
    state: row.withdrawn_at ? 'withdrawn' : selected_ids === null ? 'pending' : selected_ids.length ? 'accepted' : 'declined',
    decided_by: selected_ids && row.user_id, decided_at: row.decided_at?.toISOString() ?? null,
    result: results && { decision: selected_ids?.length ? 'accept' : 'decline', entries: results },
  })
}

const publishedMatter = z.object({
  editorial_run_id: uuid, matter_key: z.string(), entry_revision: z.string(),
  decision_origin: z.object({ notification_id: uuid, question_key: z.string().regex(/^[a-f0-9]{64}$/), source_ref: z.string().nullable() }).optional(),
  primary_refs: z.array(z.string()), options: todayDecisionOptionsSchema.optional(),
  items: z.array(z.object({ ref: z.string(), title: z.string(), source_refs: z.array(z.string()).optional() })),
  source_bindings: z.array(z.object({ ref: z.string(), revision: z.string() })),
  proposed_effects: z.array(proposedEffectSchema).min(1),
})
type Matter = z.infer<typeof publishedMatter>
/** A hint is a presentation identity. Only its own frozen originals can
 * authorize the evidence. Keep unknown or incomplete hints unresolved. */
function bindHintEvidence(items: Matter['items'], effects: ProposedEffect[]) {
  return effects.map(effect => {
    if (!effect.source_refs.some(ref => ref.startsWith('lagebild_hint:'))) return effect
    const sources = effect.source_refs.flatMap(ref => {
      if (!ref.startsWith('lagebild_hint:')) return [ref]
      const originals = [...new Set(items.filter(item => item.ref === ref)
        .flatMap(item => item.source_refs?.filter(source => source !== ref) ?? []))]
      const events = originals.filter(source => source.startsWith('calendar_event:'))
      switch (ref.split(':')[1]) {
        // The composer groups only same-type calendar hints sharing a source.
        // Mail hints stay individual. Preserve the union of every group's originals.
        case 'group': case 'holiday': case 'overlap':
          if (events.length >= 2) return originals
          break
        case 'calendar_change':
          if (events.length) return originals
          break
        case 'mail': if (events.length && originals.some(source => source.startsWith('email_message:'))) return originals
      }
      return [ref]
    })
    return { ...effect, source_refs: [...new Set(sources)] }
  })
}

function sourceKey(matter: Matter) {
  // A new editorial run alone does not reopen an unchanged decision.
  const { editorial_run_id: _, ...binding } = matter
  return digest({ ...binding, proposed_effects: bindHintEvidence(matter.items, matter.proposed_effects),
    items: matter.items.map(({ ref, title }) => ({ ref, title })) })
}

// The exact issued options, source and question must still belong to this primary
// notification. A matching calendar event or a supporting citation cannot substitute.
function questionRevision(metadata: Record<string, unknown>) {
  return digest([metadata.question_key, metadata.source_ref ?? null, metadata.decision_question, metadata.options])
}

function questionBinding(matter: Matter, question: ReturnType<typeof import('../today/SystemCFeedback').optionSource>) {
  const origin = matter.decision_origin
  if (!question) {
    if (origin || matter.options?.length && matter.primary_refs.some(ref => ref.startsWith('notification:'))) throw stale()
    return
  }
  const { metadata } = question
  const source = metadata.source_ref ?? null
  const item = matter.items.find(item => item.ref === 'notification:' + question.id)
  if (!item || typeof metadata.question_key !== 'string' || !/^[a-f0-9]{64}$/.test(metadata.question_key) ||
      question.dismissed_at || question.resolved_at || metadata.decision_reply ||
      metadata.needs_decision !== true || !Array.isArray(metadata.decision_origins) || !metadata.decision_origins.length ||
      typeof metadata.decision_question !== 'string' || !metadata.decision_question.trim() ||
      (source !== null && !item.source_refs?.includes(source)) ||
      (origin && (origin.notification_id !== question.id || origin.question_key !== metadata.question_key || origin.source_ref !== source)))
    throw stale()
  return { id: question.id, key: metadata.question_key,
    revision: questionRevision(metadata) }
}

async function currentMatters(db: Db, scope: LagebildScope) {
  const { rows } = await sql<{ matter: unknown }>`
    select matter from (select payload from public.lagebild_section
      where ${owner(scope)} and section = 'today') saved,
      jsonb_each(saved.payload #> '{system_c,sections}') bucket,
      jsonb_array_elements(bucket.value->'matters') matter
    where matter ? 'proposed_effects' and exists (
      select 1 from public.today_system_c_run where ${owner(scope)}
      and id = (matter->>'editorial_run_id')::uuid and run->>'state' in ('ok','unchanged'))
  `.execute(db)
  return rows.flatMap(({ matter }) => {
    const parsed = publishedMatter.safeParse(matter)
    return parsed.success ? [parsed.data] : []
  })
}

function order(matter: Pick<Matter, 'items' | 'proposed_effects'>) {
  const remaining = new Map(matter.proposed_effects.map(effect => [effect.id, effect]))
  const refs = new Set(matter.items.map(source => source.ref))
  const overlapEvents = new Set(matter.items.flatMap(item => item.ref.startsWith('lagebild_hint:overlap:')
    ? item.source_refs?.filter(ref => ref.startsWith('calendar_event:')) ?? [] : []))
  const targets = new Set<string>()
  const ordered: ProposedEffect[] = []
  if (remaining.size !== matter.proposed_effects.length) throw stale()
  while (remaining.size) {
    const next = [...remaining.values()].find(effect => effect.depends_on.every(id => ordered.some(e => e.id === id)))
    if (!next) throw stale()
    const field = next.kind.startsWith('routine_') ? 'routine' : next.kind
    const key = JSON.stringify([field, next.target_ref, next.kind === 'task_create' || next.kind.startsWith('calendar_') ? next.after : null])
    const nestedTarget = matter.items.some(item => {
      if (!next.source_refs.includes(item.ref)) return false
      const candidates = [...new Set(item.source_refs?.filter(ref => next.kind === 'email_draft'
        ? ref.startsWith('email_message:') : field === 'routine' && /^(routine|automation_run):/.test(ref)))]
      return candidates.length === 1 && candidates[0] === next.target_ref
    })
    if (targets.has(key) || (!refs.has(next.target_ref) && !nestedTarget) ||
        [...next.source_refs, ...next.retained_refs].some(ref => !refs.has(ref) && !overlapEvents.has(ref) && !(nestedTarget && ref === next.target_ref))) throw stale()
    remaining.delete(next.id)
    targets.add(key)
    ordered.push(next)
  }
  return bindHintEvidence(matter.items, ordered)
}

async function verifyEvidence(db: Db, scope: LagebildScope, effects: Pick<ProposedEffect, 'target_ref' | 'source_refs' | 'retained_refs'>[]) {
  const targets = new Set(effects.flatMap(e => [e.target_ref, ...e.retained_refs]))
  const refs = [...new Set(effects.flatMap(e => e.source_refs).filter(ref => !targets.has(ref)))]
  if (!refs.length) return
  const { readBackgroundSourceObjects } = await import('../read-adapters/BackgroundWorkReadAdapter')
  const current = await readBackgroundSourceObjects(db, scope, refs, 'approval')
  if (!refs.every(ref => current.has(ref))) throw missing()
}

async function resolveEffects(db: Db, scope: LagebildScope, matter: Pick<Matter, 'items' | 'proposed_effects' | 'options'>) {
  const proposals = order(matter)
  await verifyEvidence(db, scope, proposals)
  const effects: Effect[] = []
  // Only the producer's independent calendar alternatives may be prepared
  // separately. An authored multi-step plan still succeeds or fails as a unit.
  const choices = matter.options?.some(option => option.action_kind === 'clean_up_declined_recurring_series') &&
    proposals.every(p => !p.depends_on.length && p.target_ref.startsWith('calendar_event:') &&
      (p.kind.startsWith('calendar_') || p.kind === 'email_draft'))
  const batch = choices ? { readers: new Map(), events: new Map() } : undefined
  const unavailable: NonNullable<PreparedApproval['calendar_choices']>['unavailable'] = []
  for (const proposal of proposals) {
    try {
      const effect = await bindOperation(db, scope, proposal, matter.items.find(item => item.ref === proposal.target_ref)?.title, batch)
      if (effect.routine && effects.some(other => other.routine?.id === effect.routine!.id)) throw stale()
      effects.push(effect)
    } catch (error) {
      if (!choices || !(error instanceof OperationError) || ![403, 404, 409].includes(error.statusCode)) throw error
      // Never retain an unverified draft, address, title or provider payload.
      unavailable.push({ kind: proposal.kind, target_ref: proposal.target_ref,
        after: proposal.kind === 'email_draft' ? null : proposal.after })
    }
  }
  if (!effects.length) throw stale()
  if (choices) {
    if (unavailable.length) {
      // Retain every disclosed original in the evidence rechecked on reads
      // and dispatch, even if none of its attempted scopes could be bound.
      const first = effects[0]!.display
      first.source_refs = [...new Set([...first.source_refs, ...unavailable.map(item => item.target_ref)])]
      await verifyEvidence(db, scope, effects.map(e => e.display))
    }
    effects[0]!.calendarChoices = { unavailable }
  }
  const calendars = effects.flatMap(effect => effect.calendar ?? [])
  const series = ({ accountId, containerId, seriesId }: PreparedGoogleSeriesCleanup['target']) =>
    JSON.stringify([accountId, containerId, seriesId])
  const removed = new Set(calendars.map(c => series(c.target)))
  if (removed.size !== calendars.length || calendars.some(c => c.retained.some(item => removed.has(series(item))))) throw stale()
  // One choice may contain alternative scopes. Derive conflicts from canonical
  // identities, never titles or client-supplied effect IDs.
  const ranges = effects.flatMap(effect => {
    const { calendar, decision } = effect
    if (calendar) return [{ effect, key: series(calendar.target), occurrence: null as string | null,
      controls: calendar.retained.map(series) }]
    if (!decision) return []
    const key = ({ local }: typeof decision.target) => JSON.stringify([local.account, local.container, local.master])
    return [{ effect, key: key(decision.target),
      occurrence: decision.target.request.scope === 'occurrence' ? decision.target.local.occurrence : null,
      controls: decision.retained.map(key) }]
  })
  for (const range of ranges) {
    if (range.controls.includes(range.key)) throw stale()
    const conflicts = ranges.filter(other => other !== range && (
      range.controls.includes(other.key) || other.controls.includes(range.key) ||
      (range.key === other.key && (!range.occurrence || !other.occurrence || range.occurrence === other.occurrence))
    )).map(other => other.effect.display.id)
    if (conflicts.length) range.effect.display.conflicts = conflicts
  }
  if (choices && matter.options?.some(option => option.action_kind === 'reply_to_organizer_first')) {
    // Clarifying first must never change a calendar in the same selection.
    for (const effect of effects) {
      const alternatives = effects.filter(other => Boolean(other.draft) !== Boolean(effect.draft))
      if (alternatives.length) effect.display.conflicts = [
        ...(effect.display.conflicts ?? []), ...alternatives.map(other => other.display.id),
      ]
    }
  }
  return effects
}

async function accessible(db: Db, scope: LagebildScope, row: Row, matter?: Matter) {
  if (row.thread_id) await checkChatOrigin(db, scope, row)
  else if (!row.selected_ids) await currentOrigin(db, scope, row, matter)
  await verifyEvidence(db, scope, row.effects.map(effect => effect.display))
  for (const effect of row.effects) {
    if (!supersededDraft(row, effect)) await checkEffect(db, scope, effect, !!row.selected_ids || !!row.withdrawn_at)
  }
  return project(row)
}

async function savedForMatters(db: Db, scope: LagebildScope, matters: Matter[]) {
  if (!matters.length) return new Map<string, Row>()
  const { rows } = await sql<Row>`select * from public.prepared_user_approval
    where ${owner(scope)} and source_key = any(${matters.map(sourceKey)}::text[])`.execute(db)
  return new Map(rows.map(row => [row.source_key, row]))
}

/** Resolve provider evidence before System C takes its publication locks. The returned
 * writer only persists approvals for the layer visible inside the publication transaction. */
export async function stagePreparedApprovals(db: Db, scope: LagebildScope, layer: SystemCLayer) {
  let unavailable = 0
  const matters = Object.values(layer.sections).flatMap(bucket => bucket.matters.flatMap(entry => {
    const parsed = publishedMatter.safeParse(entry)
    if (!parsed.success && entry.proposed_effects?.length) unavailable++
    return parsed.success ? [parsed.data] : []
  }))
  const prepared = new Map<string, { effects: Effect[]; revision: string }>()
  const saved = await savedForMatters(db, scope, matters)
  const { readQuestions, optionSource } = await import('../today/SystemCFeedback')
  const cards = matters.map(m => ({ primary: m.primary_refs, options: m.options ?? [] }))
  const questions = await readQuestions(db, scope, cards)
  for (const [i, matter] of matters.entries()) {
    const key = sourceKey(matter)
    if (saved.has(key)) continue
    try {
      const question = questionBinding(matter, optionSource(cards[i]!, questions))
      const effects = await resolveEffects(db, scope, matter)
      if (question) effects[0]!.question = question
      const revision = digest([scope.tenantId, scope.userId, key, effects])
      prepared.set(key, { effects, revision })
    } catch (error) {
      unavailable++
      // Preserve the advice and let the existing projection disclose unavailability.
      console.warn('Today approval unavailable', { code: error instanceof OperationError ? error.code : 'APPROVAL_UNAVAILABLE' })
    }
  }
  return async (tx: Db) => {
    if (!prepared.size) return unavailable
    let failed = unavailable
    const unmatched = new Set(prepared.keys())
    for (const matter of await currentMatters(tx, scope)) {
      const key = sourceKey(matter)
      const approval = prepared.get(key)
      if (!approval) continue
      unmatched.delete(key)
      // A broken approval row must not abort publication of the other decisions or advice.
      await sql`savepoint today_approval`.execute(tx)
      try {
        await sql`insert into public.prepared_user_approval
          (tenant_id, user_id, run_id, entry_ref, entry_revision, source_key, revision, effects)
          values (${scope.tenantId}, ${scope.userId}, ${matter.editorial_run_id}, ${matter.matter_key},
            ${matter.entry_revision}, ${key}, ${approval.revision}, ${JSON.stringify(approval.effects)}::jsonb)
          on conflict (tenant_id, user_id, source_key) do nothing`.execute(tx)
      } catch {
        await sql`rollback to savepoint today_approval`.execute(tx)
        failed++
        console.error('Today approval could not be saved', { run_id: matter.editorial_run_id })
      }
      await sql`release savepoint today_approval`.execute(tx)
    }
    return failed + unmatched.size
  }
}

export async function prepareForToday(db: Db, scope: LagebildScope, page: TodayBriefPage): Promise<TodayBriefPage> {
  if (!page.items.some(item => item.has_proposed_effects)) return page
  const matters = await currentMatters(db, scope)
  const saved = await savedForMatters(db, scope, matters)
  const items = [...page.items]
  for (const [index, item] of items.entries()) {
    if (!item.has_proposed_effects) continue
    const matter = matters.find(m => m.matter_key === item.entry_ref && m.editorial_run_id === item.editorial_run_id &&
      m.entry_revision === item.entry_revision)
    const row = matter && saved.get(sourceKey(matter))
    if (!row) {
      items[index] = { ...item, approval_unavailable: !matter ? stale().code :
        matter.proposed_effects.some(e => e.kind.startsWith('calendar_')) ? 'CALENDAR_UNAVAILABLE' : 'APPROVAL_UNAVAILABLE' }
      continue
    }
    try {
      items[index] = { ...item, approval: await accessible(db, scope, row, matter) }
    } catch (error) {
      items[index] = { ...item, approval_unavailable: error instanceof OperationError ? error.code : 'APPROVAL_UNAVAILABLE' }
    }
  }
  return { ...page, items }
}

type ChatScope = LagebildScope & { threadId: string; turnId: string; runId: string; agentId: string; toolCallId: string }

async function chatOrigin(db: Db, scope: LagebildScope, threadId: string, turnId: string, creating: boolean) {
  const { rows: [origin] } = await sql<{ id: string; content: string; card_id: string | null; agent_id: string }>`
    select m.id, m.content, m.message_params->>'companion_today_card_id' as card_id, t.agent_id
    from public.chat_turn t
    join public.chat_threads h on h.id=t.thread_id and h.tenant_id=t.tenant_id
    join public.chat_messages m on m.id=t.user_message_id and m.thread_id=h.id
    where t.id=${turnId}::uuid and t.tenant_id=${scope.tenantId}::uuid and t.requested_by_user_id=${scope.userId}::uuid
      and t.cancel_requested_at is null and h.id=${threadId}::uuid and h.owner_user_id=t.requested_by_user_id
      and h.visibility='private' and not h.is_archived and m.semantic_type='plain' and m.role='user'
      and m.message_params#>>'{sender,class}'='owner' and m.message_params->>'test_actor' is null
      and coalesce(m.message_params->>'origin','') not in ('acceptance','lane_test')
      and coalesce(m.message_params#>>'{sender,user_id}',t.requested_by_user_id::text)=t.requested_by_user_id::text
      and m.ai_context_enabled and m.deleted_at is null and m.superseded_by_message_id is null
      and ${creating ? sql`t.status='running' and t.final_message_id is null` : sql`t.status='completed' and exists (
        select from public.chat_messages answer where answer.id=t.final_message_id and answer.thread_id=h.id
          and answer.role='assistant' and answer.ai_context_enabled and answer.deleted_at is null
          and answer.superseded_by_message_id is null)`}
      and not exists (select from public.object_ref r where r.tenant_id=t.tenant_id
        and (r.no_ai_usage or r.deleted_at is not null or (r.visibility_scope <> 'tenant' and r.owner_user_id is distinct from h.owner_user_id))
        and ((r.object_type='chat_thread' and r.object_id=h.id) or (r.object_type='chat_turn' and r.object_id=t.id)
          or (r.object_type='chat_message' and r.object_id in (m.id,t.final_message_id))))
  `.execute(db)
  if (!origin) throw missing()
  return origin
}

async function checkChatOrigin(db: Db, scope: LagebildScope, row: Row) {
  const origin = await chatOrigin(db, scope, row.thread_id!, row.turn_id!, false)
  if (digest(origin) !== row.entry_revision) throw stale()
}

/** Bind only references issued by Core in this owner's Chat. Broker labels are selectors, never grants. */
function chatReadReferences(input: CanonicalAgentExecutorInput, proposals: ProposedEffect[]) {
  const store = input.referenceStore
  const runtime = input.runtime
  if (!store || !runtime) throw missing()
  const records = new Map<string, string>()
  const remember = (alias: string, value: string) => {
    if (records.has(alias) && records.get(alias) !== value) throw stale()
    records.set(alias, value)
    records.set(value, value)
  }
  for (const binding of store.recordChangeReferences?.values() ?? []) {
    if (!binding.read || binding.stale || binding.tenantId !== input.tenantId || binding.actorId !== input.userId ||
        binding.runId !== runtime.runId || binding.turnId !== runtime.chatTurnId) continue
    remember(binding.handle, binding.canonical_ref)
  }
  for (const source of store.currentTurnWorkspaceSources ?? []) {
    if (source.tool === 'runtime_context' || !source.entity_id) continue
    const type = source.entity_type ?? source.kind
    const value = source.entity_id.includes(':') ? source.entity_id : type + ':' + source.entity_id
    remember(value, value)
  }
  // The calendar reader records its event handles in this conversation's reference store.
  for (const [handle, id] of store.calendarEventIdsByRef ?? []) {
    const ref = 'calendar_event:' + id
    if (records.has(ref) || store.currentCalendarReads?.get(id) === runtime.chatTurnId + ':' + runtime.runId)
      remember(handle, ref)
  }
  const resolve = (selector: string) => {
    const broker = store.modelReferences?.get(selector)
    if (broker && (broker.tenantId !== input.tenantId || broker.actorId !== input.userId || broker.runId !== runtime.runId ||
        broker.turnId !== runtime.chatTurnId || broker.sessionId !== runtime.sessionId)) throw missing()
    const value = records.get(broker?.value ?? selector)
    if (!value) throw new OperationError('Read the exact source first and use its returned reference.', 'REFERENCE_NOT_ACCESSIBLE', 404)
    return value
  }
  return {
    items: [...new Set(records.values())].map(ref => ({ ref, title: '' })),
    proposed_effects: proposals.map(p => ({ ...p, target_ref: resolve(p.target_ref),
      retained_refs: p.retained_refs.map(resolve), source_refs: p.source_refs.map(resolve) })),
  }
}

function toolReceipt(row: Row) {
  const approval = project(row)
  return { approval_id: row.id, count: row.effects.length, state: approval.state,
    ...(approval.result ? { result: approval.result } : {}) }
}

/** Called inside the canonical tool's lease, step and direct owner locks. */
export async function publishChatApproval(db: Db, scope: ChatScope, input: CanonicalAgentExecutorInput, proposals: ProposedEffect[] | import('../calendarDecisionTypes').GoogleGuestChange, running: boolean) {
  const origin = await chatOrigin(db, scope, scope.threadId, scope.turnId, true)
  const { rows: [previous] } = await sql<Row>`select * from public.prepared_chat_approval where ${owner(scope)}
    and thread_id=${scope.threadId}::uuid and turn_id=${scope.turnId}::uuid and entry_ref=${scope.toolCallId}`.execute(db)
  if (previous) {
    if (previous.entry_revision !== digest(origin)) throw stale()
    return toolReceipt(previous)
  }
  if (!running || origin.agent_id !== scope.agentId) throw missing()
  if (origin.card_id && uuid.safeParse(origin.card_id).success) {
    // A linked decision is already projected by Companion. Never clone or replace it with a tool call.
    const { rows: [linked] } = await sql<Row>`select * from public.prepared_user_approval where ${owner(scope)}
      and id=${origin.card_id}::uuid`.execute(db)
    if (linked) {
      await accessible(db, scope, linked)
      return toolReceipt(linked)
    }
  }
  let effects: Effect[]
  if (Array.isArray(proposals)) {
    effects = await resolveEffects(db, scope, chatReadReferences(input, proposals))
  } else {
    const ref = 'calendar_event:' + proposals.eventId
    if (!chatReadReferences(input, []).items.some(item => item.ref === ref)) throw missing()
    const { prepareGuestChange } = await import('../calendarDecision')
    effects = [await prepareGuestChange({ db, ...scope }, proposals)]
  }
  const chatKey = digest([scope.threadId, effects.map(({ display, decision }) =>
    [display.kind, display.target_ref, display.before, display.after, display.updated_at, display.draft,
      display.calendar, display.decision, display.depends_on,
      ...(decision?.target.request.action === 'edit' ? [decision.revision] : [])])])
  const revision = digest([scope.tenantId, scope.userId, digest(origin), chatKey, effects])
  const { rows: [created] } = await sql<Row>`insert into public.prepared_chat_approval
    (tenant_id, user_id, thread_id, turn_id, run_id, entry_ref, entry_revision, source_key, revision, effects)
    values (${scope.tenantId}, ${scope.userId}, ${scope.threadId}, ${scope.turnId}, ${scope.runId}, ${scope.toolCallId},
      ${digest(origin)}, ${chatKey}, ${revision}, ${JSON.stringify(effects)}::jsonb)
    on conflict (tenant_id, user_id, source_key) do nothing returning *`.execute(db)
  if (created) return { approval_id: created.id, count: created.effects.length, state: 'pending' as const }
  const { rows: [open] } = await sql<Row>`select * from public.prepared_chat_approval where ${owner(scope)}
    and source_key=${chatKey}`.execute(db)
  if (!open) throw stale()
  if (open.turn_id !== scope.turnId) await accessible(db, scope, open)
  return toolReceipt(open)
}

export async function withdrawChatApproval(db: Db, scope: ChatScope, id: string) {
  const { rows: [row] } = await sql<Row>`select * from public.prepared_chat_approval where ${owner(scope)}
    and thread_id=${scope.threadId}::uuid and id=${id}::uuid for no key update`.execute(db)
  if (!row) throw missing()
  const origin = await chatOrigin(db, scope, scope.threadId, row.turn_id!, scope.turnId === row.turn_id)
  if (origin.agent_id !== scope.agentId || digest(origin) !== row.entry_revision || row.selected_ids) throw stale()
  await sql`update public.prepared_chat_approval set withdrawn_at=coalesce(withdrawn_at,clock_timestamp())
    where ${owner(scope)} and id=${id}::uuid`.execute(db)
  return { approval_id: id, count: row.effects.length, state: 'withdrawn' as const }
}

function relation(row: Row) {
  return row.thread_id ? sql`public.prepared_chat_approval` : sql`public.prepared_user_approval`
}

async function currentOrigin(db: Db, scope: LagebildScope, row: Row, known?: Matter) {
  if (row.withdrawn_at) throw stale()
  if (row.thread_id) return checkChatOrigin(db, scope, row)
  const matter = known ?? (await currentMatters(db, scope)).find(m => sourceKey(m) === row.source_key)
  if (!matter || sourceKey(matter) !== row.source_key) throw stale()
  const saved = row.effects[0]?.question
  if (!saved && !matter.decision_origin && !matter.options?.length) return
  const { readQuestions, optionSource } = await import('../today/SystemCFeedback')
  const card = { primary: matter.primary_refs, options: matter.options ?? [] }
  const current = questionBinding(matter, optionSource(card, await readQuestions(db, scope, [card])))
  if (current?.id !== saved?.id || current?.key !== saved?.key ||
      saved?.revision && current?.revision !== saved.revision) throw stale()
}

async function locked(db: Db, scope: LagebildScope, id: string) {
  const { rows: [today] } = await sql<Row>`select * from public.prepared_user_approval
    where ${owner(scope)} and id = ${id}::uuid for no key update`.execute(db)
  if (today) return today
  const { rows: [row] } = await sql<Row>`select * from public.prepared_chat_approval
    where ${owner(scope)} and id = ${id}::uuid for no key update`.execute(db)
  if (!row) throw missing()
  return row
}

async function saveEntry(db: Db, scope: LagebildScope, source: Row, index: number, entry: Entry) {
  const { rows: [row] } = await sql<Row>`update ${relation(source)}
    set results = case when results->${index}::int->>'state' = 'verified' then results
      else jsonb_set(results, array[${String(index)}]::text[], ${JSON.stringify(entry)}::jsonb) end
    where ${owner(scope)} and id = ${source.id}::uuid returning *`.execute(db)
  if (!row) throw missing()
  return row
}

// Keep and Accept take the same question lock before the approval lock. The binding is immutable.
export async function keepPreparedQuestion(db: Db, scope: LagebildScope, notificationId: string, key: string) {
  const { rows } = await sql<Row>`select * from public.prepared_user_approval where ${owner(scope)}
    and effects #>> '{0,question,id}' = ${notificationId} and effects #>> '{0,question,key}' = ${key}
    order by id for no key update`.execute(db)
  for (const row of rows) {
    if (row.selected_ids?.length) throw new OperationError('This question was already answered.', 'DECISION_STATE_CONFLICT', 409)
    const entries = row.effects.map(({ display }) => ({ effect_id: display.id, state: 'declined', reason: 'KEEP_AS_IS' }))
    await sql`update public.prepared_user_approval set selected_ids='{}', decided_at=coalesce(decided_at,clock_timestamp()),
      results=${JSON.stringify(entries)}::jsonb where ${owner(scope)} and id=${row.id}::uuid`.execute(db)
  }
}

// A CalDAV resource has one ETag. All selected edits to its distinct slots
// must share a conditional PUT, with every external prerequisite satisfied first.
function selectionUnits(effects: Effect[], selected: string[]) {
  const groups = new Map<string, number[]>()
  for (const [index, effect] of effects.entries()) {
    if (!selected.includes(effect.display.id)) continue
    const target = effect.decision?.target
    const e = target?.evidence
    const key = e?.provider === 'caldav' && e.role !== 'local' && target?.request.scope === 'occurrence'
      ? JSON.stringify([e.accountId,e.calendarId,e.masterId]) : String(index)
    const group = groups.get(key) ?? []
    group.push(index)
    groups.set(key,group)
  }
  const units: number[][] = [], done = new Set<string>()
  while (groups.size) {
    const ready = [...groups].find(([,indices]) => indices.every(i =>
      effects[i]!.display.depends_on.every(id => done.has(id) || indices.some(j=>effects[j]!.display.id === id))))
    if (!ready) throw invalid()
    groups.delete(ready[0])
    units.push(ready[1])
    for (const i of ready[1]) done.add(effects[i]!.display.id)
  }
  return units
}

function groupedEffect(row: Row, indices: number[]): Effect {
  const first = row.effects[indices[0]!]!
  if (indices.length === 1) return first
  const members = indices.map(i => row.effects[i]!)
  const group = members.map(({ decision, display }) => ({
    target: decision!.target, idempotencyKey: `approval:${row.id}:${display.id}`,
  }))
  return { ...first, decision: { ...first.decision!, group,
    retained: members.flatMap(member=>member.decision!.retained),
    revision: digest([row.revision, members.map(member=>[member.display.id,member.decision!.revision])]),
  } }
}

async function saveUnit(db: Db, scope: LagebildScope, row: Row, indices: number[], patch: Partial<Entry>) {
  for (const i of indices) {
    const entry = row.results![i]!
    row = await saveEntry(db,scope,row,i,{ ...entry, ...patch, effect_id: entry.effect_id })
  }
  return row
}

async function claim(db: Db, scope: LagebildScope, id: string, choice: PreparedApprovalDecision) {
  const actor = getDatabaseTenantContext()
  if (actor?.canonicalAgentOperation || actor?.login?.guest)
    throw new OperationError('A verified owner click is required.', 'CHAT_APPROVAL_OWNER_CLICK_REQUIRED', 403)
  const { rows: [link] } = await sql<{question: Question | null}>`select effects #> '{0,question}' as question
    from public.prepared_user_approval where ${owner(scope)} and id=${id}::uuid`.execute(db)
  const question = link?.question
  const notification = question && await db.selectFrom('user_notification').select(['metadata', 'resolved_at', 'dismissed_at'])
    .where('id', '=', question.id).where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
    .where('type', '=', 'sara.info').forUpdate().executeTakeFirst()
  const row = await locked(db, scope, id)
  if (row.withdrawn_at || row.revision !== choice.revision) throw stale()
  if (row.effects.some(effect => effect.decision) && (!actor?.login || actor.login.ended || actor.login.userId !== scope.userId))
    throw new OperationError('A verified owner click is required.', 'CHAT_APPROVAL_OWNER_CLICK_REQUIRED', 403)
  const requested = choice.decision === 'accept' ? choice.effect_ids : []
  const selected = row.effects.filter(({ display }) => requested.includes(display.id))
  if (selected.length !== requested.length ||
      selected.some(({ display }) => display.depends_on.some(dependency => !requested.includes(dependency)) ||
        display.conflicts?.some(conflict => requested.includes(conflict)))) throw invalid()
  const ids = selected.map(effect => effect.display.id)
  selectionUnits(row.effects, ids)
  if (row.selected_ids !== null) {
    if (JSON.stringify(ids) !== JSON.stringify(row.selected_ids))
      throw new OperationError('A different choice was saved.', 'CHAT_APPROVAL_ALREADY_DECIDED', 409)
    await accessible(db, scope, row)
    return row
  }
  if (question && (!notification || notification.metadata.question_key !== question.key ||
      notification.metadata.decision_reply || notification.resolved_at || notification.dismissed_at)) throw stale()
  if (question && (await sql`select id from public.prepared_user_approval where ${owner(scope)}
    and effects #>> '{0,question,id}' = ${question.id} and effects #>> '{0,question,key}' = ${question.key}
    and cardinality(selected_ids) > 0`.execute(db)).rows.length) {
    throw new OperationError('This question was already answered.', 'CHAT_APPROVAL_ALREADY_DECIDED', 409)
  }
  await accessible(db, scope, row)
  for (const effect of selected) {
    if (effect.decision) {
      const { checkCalendarDecision } = await import('../calendarDecision')
      await checkCalendarDecision({ db, ...scope }, effect.decision, 'dispatch')
    } else if (effect.calendar) {
      const { revalidateGoogleSeriesCleanup } = await import('../googleCalendarCleanup')
      await revalidateGoogleSeriesCleanup({ db, ...scope, prepared: effect.calendar })
    }
  }
  const entries = row.effects.map(({ display }) => ({
    effect_id: display.id, state: ids.includes(display.id) ? 'unattempted' : 'declined', reason: null,
  }))
  const { rows: [saved] } = await sql<Row>`update ${relation(row)}
    set selected_ids = ${ids}::text[], decided_at = clock_timestamp(), results = ${JSON.stringify(entries)}::jsonb
    where ${owner(scope)} and id = ${id}::uuid returning *`.execute(db)
  if (!saved) throw missing()
  return saved
}

async function startEffect(db: Db, scope: LagebildScope, id: string, indices: number[]) {
  const row = await locked(db, scope, id)
  const index = indices[0]!
  const effect = groupedEffect(row,indices)
  const pending = indices.map(i=>row.results![i]!)
  if (pending.some(entry=>entry.state !== 'unattempted' ||
      (entry.reason !== null && entry.reason !== 'PREREQUISITE_NOT_VERIFIED'))) return { row, dispatch: false }
  const required = new Set(indices.flatMap(i=>row.effects[i]!.display.depends_on))
  const prerequisites = row.results!.filter((other,i)=>!indices.includes(i) && required.has(other.effect_id))
  if (prerequisites.some(other => other.state !== 'verified')) {
    if (prerequisites.some(other => other.reason === 'DISPATCH_STARTED') ||
        pending.every(entry=>entry.reason === 'PREREQUISITE_NOT_VERIFIED')) return { row, dispatch: false }
    return { row: await saveUnit(db,scope,row,indices,{ reason:'PREREQUISITE_NOT_VERIFIED' }), dispatch:false }
  }
  try {
    await currentOrigin(db, scope, row)
    await verifyEvidence(db, scope, row.effects.map(e => e.display))
    // A verified edit earlier in this selection owns the next version of this same task.
    // Unrelated changes still fail the writer's compare-and-set.
    const expected = { ...effect.display }
    for (const [priorIndex, prior] of row.effects.slice(0, index).entries()) {
      if (prior.display.target_ref !== expected.target_ref || !expected.kind.startsWith('task_') ||
          expected.kind === 'task_create' || prior.display.kind === 'task_create') continue
      const result = row.results![priorIndex]!
      if (result.state === 'uncertain') return { row, dispatch: false }
      if (result.state !== 'verified' || !result.updated_at) continue
      expected.updated_at = result.updated_at
      if (prior.display.kind === 'task_title') expected.name = prior.display.after!
    }
    effect.display = expected
    await checkEffect(db, scope, effect)
  } catch (error) {
    if (!(error instanceof OperationError)) throw error
    return { row: await saveUnit(db, scope, row, indices, { reason: error.code }), dispatch: false }
  }
  // An interrupted response must never make this operation look safe to reissue.
  const started = await saveUnit(db, scope, row, indices, { state: 'uncertain', reason: 'DISPATCH_STARTED' })
  return { row: started, dispatch: true, effect }
}

// Commit the final verification and the producer's reply together. A lost
// response or failed reply leaves a reconcilable dispatch, never a new write.
// Keep, Accept and completion all take the question lock before the approval.
async function saveOutcome(db: Db, scope: LagebildScope, row: Row, indices: number[], patch: Partial<Entry>) {
  const question = row.effects[0]?.question
  if (!question?.revision || patch.state !== 'verified') return indices.length === 1
    ? saveUnit(db,scope,row,indices,patch)
    : db.transaction().execute(tx => saveUnit(tx,scope,row,indices,patch))
  return db.transaction().execute(async tx => {
    const saved = await tx.selectFrom('user_notification').select(['metadata', 'resolved_at', 'dismissed_at'])
      .where('id', '=', question.id).where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
      .where('type', '=', 'sara.info').forUpdate().executeTakeFirst()
    const result = await saveUnit(tx, scope, row, indices, patch)
    if (!saved || saved.dismissed_at || saved.resolved_at || saved.metadata.decision_reply ||
        questionRevision(saved.metadata) !== question.revision || !result.selected_ids?.length ||
        !result.selected_ids.every(id => result.results?.some(e => e.effect_id === id && e.state === 'verified'))) return result
    // State the actual verified operations, never the unselected producer label.
    // The existing receipt supplies target details after fresh access checks.
    const operations = result.effects.flatMap(({display}) => {
      if (!result.selected_ids!.includes(display.id)) return []
      if (display.kind === 'email_draft') return ['Draft saved. No email sent.']
      const detail = display.decision ? ' (' + display.decision.scope + ')' : ''
      return [display.kind.replaceAll('_', ' ') + detail]
    })
    const { NotificationService } = await import('../NotificationService')
    await new NotificationService(tx).recordSaraDecisionReply({ ...scope, notificationId: question.id,
      eventId: row.id, actionKind: 'prepared', text: 'Verified selection: ' + operations.join(' · ') })
    return result
  })
}

export async function decidePrepared(db: Db, scope: LagebildScope, id: string, choice: PreparedApprovalDecision) {
  let row = await db.transaction().execute(trx => claim(trx, scope, id, choice))
  for (const indices of selectionUnits(row.effects, row.selected_ids!)) {
    const effect = groupedEffect(row, indices)
    const entry = row.results![indices[0]!]!
    const save = (patch: Partial<Entry>) => saveOutcome(db, scope, row, indices, patch)
    if (entry.state === 'uncertain') {
      // Read-only reconciliation after a lost response. Never send an uncertain operation again.
      const verified = await verifiedResult(db, scope, effect, `approval:${id}:${effect.display.id}`).catch(() => null)
      if (verified) row = await save({ ...verified, state: 'verified', reason: null })
      continue
    }
    if (entry.state !== 'unattempted' || (entry.reason !== null && entry.reason !== 'PREREQUISITE_NOT_VERIFIED')) continue
    const start = await db.transaction().execute(trx => startEffect(trx, scope, id, indices))
    row = start.row
    if (!start.dispatch) continue
    const { ActionApprovalService } = await import('../ActionApprovalService')
    const outcome = await new ActionApprovalService(db).executePreparedEffect({ ...scope, approvalId: id, ...start.effect! })
      .catch((error: unknown) => error instanceof OperationError && [403, 404, 409].includes(error.statusCode)
        ? { state: 'unattempted' as const, reason: error.code }
        : { state: 'uncertain' as const, reason: 'APPROVAL_RESULT_UNKNOWN' })
    row = await save(outcome)
  }
  return project(row)
}

async function visibleRows(db: Db, scope: LagebildScope, rows: Row[]) {
  const visible = new Map<string, PreparedApproval>()
  for (const row of rows) {
    try {
      visible.set(row.id, await accessible(db, scope, row))
    } catch (error) {
      if (!(error instanceof OperationError) || ![403, 404, 409].includes(error.statusCode)) throw error
    }
  }
  return visible
}

// Calendar detail and the notification list project the same immutable choice.
// Do not create a new approval, call a provider or expose a private Chat through a notification.
export async function projectPreparedSources(db: Db, scope: LagebildScope, lookup:
  { eventId: string } | { questionIds: string[] }) {
  const result = new Map<string, PreparedApproval[]>()
  if ('questionIds' in lookup && !lookup.questionIds.length) return result
  const filter = 'eventId' in lookup
    ? sql`effects @> ${JSON.stringify([{display:{target_ref:'calendar_event:'+lookup.eventId}}])}::jsonb`
    : sql`effects #>> '{0,question,id}' = any(${lookup.questionIds}::text[])`
  const { rows } = await sql<Row>`select * from public.prepared_user_approval
    where ${owner(scope)} and ${filter} order by created_at,id`.execute(db)
  const current = rows.some(row=>!row.selected_ids) ? new Set((await currentMatters(db,scope)).map(sourceKey)) : null
  const allowed = rows.filter(row=>row.selected_ids || current?.has(row.source_key))
  if ('eventId' in lookup) {
    const direct = await sql<Row>`select * from public.prepared_chat_approval
      where ${owner(scope)} and withdrawn_at is null and ${filter} order by created_at,id`.execute(db)
    allowed.push(...direct.rows)
  }
  const visible = await visibleRows(db,scope,allowed)
  for (const row of allowed) {
    const approval = visible.get(row.id)
    const key = 'eventId' in lookup ? lookup.eventId : row.effects[0]?.question?.id
    if (approval && key) result.set(key,[...(result.get(key)??[]),approval])
  }
  return result
}

export async function projectPreparedMessages(db: Db, scope: LagebildScope & { threadId: string }, ids: readonly string[]) {
  // The card ID on an owner-authored Companion message is a link, never an authorization.
  const { rows } = await sql<Row & { message_id: string }>`
    select approval.*, t.final_message_id as message_id
    from public.chat_turn t
    join public.chat_threads h on h.id=t.thread_id and h.tenant_id=t.tenant_id
    join public.chat_messages m on m.id=t.user_message_id and m.thread_id=h.id
    join public.chat_messages page on page.id::text=m.message_params->>'companion_page_id' and page.thread_id=h.id
    join public.prepared_user_approval approval on approval.id::text=m.message_params->>'companion_today_card_id'
      and approval.tenant_id=t.tenant_id and approval.user_id=t.requested_by_user_id
    where t.tenant_id=${scope.tenantId}::uuid and t.requested_by_user_id=${scope.userId}::uuid
      and h.owner_user_id=t.requested_by_user_id and h.visibility='private' and not h.is_archived
      and h.id=${scope.threadId}::uuid and t.final_message_id=any(${ids}::uuid[])
      and m.role='user' and m.message_params#>>'{sender,class}'='owner'
      and m.ai_context_enabled and m.deleted_at is null and m.superseded_by_message_id is null
      and page.role='system' and page.semantic_type='system_notice' and page.created_at <= m.created_at
      and page.message_key='chat.runtime.companionContext'
      and page.message_params#>>'{companion_context,path}'='/today'
      and page.message_params#>>'{companion_context,send_bound}'='true'
      and page.ai_context_enabled and page.deleted_at is null and page.superseded_by_message_id is null
      and not exists (select from public.object_ref r where r.tenant_id=t.tenant_id
        and (r.no_ai_usage or r.deleted_at is not null or (r.visibility_scope <> 'tenant' and r.owner_user_id is distinct from h.owner_user_id))
        and ((r.object_type='chat_thread' and r.object_id=h.id) or (r.object_type='chat_turn' and r.object_id=t.id)
          or (r.object_type='chat_message' and r.object_id in (m.id,page.id,t.final_message_id))))
  `.execute(db)
  const direct = await sql<Row & { message_id: string }>`select a.*, t.final_message_id as message_id
    from public.prepared_chat_approval a join public.chat_turn t on t.id=a.turn_id and t.tenant_id=a.tenant_id
    where a.tenant_id=${scope.tenantId}::uuid and a.user_id=${scope.userId}::uuid and a.thread_id=${scope.threadId}::uuid
      and t.final_message_id=any(${ids}::uuid[]) order by a.created_at, a.id`.execute(db)
  const combined = [...rows, ...direct.rows]
  const visible = await visibleRows(db, scope, combined)
  const byMessage = new Map<string, PreparedApproval[]>()
  for (const row of combined) {
    const approval = visible.get(row.id)
    if (approval) byMessage.set(row.message_id, [...(byMessage.get(row.message_id) ?? []), approval])
  }
  return byMessage
}

export async function readPreparedReceipts(db: Db, scope: LagebildScope & { turnId: string }) {
  const { rows } = await sql<Row>`select * from public.prepared_user_approval
    where ${owner(scope)} and context_turn_id = ${scope.turnId}::uuid order by decided_at, id`.execute(db)
  const direct = await sql<Row>`select * from public.prepared_chat_approval
    where ${owner(scope)} and context_turn_id=${scope.turnId}::uuid and thread_id=(
      select thread_id from public.chat_turn where tenant_id=${scope.tenantId}::uuid
      and requested_by_user_id=${scope.userId}::uuid and id=${scope.turnId}::uuid)
    order by decided_at,id`.execute(db)
  rows.push(...direct.rows)
  const visible = await visibleRows(db, scope, rows)
  return [...visible.values()].flatMap(approval => approval.effects.map((effect, index) => ({
    kind: effect.kind, name: effect.calendar?.target.title ?? effect.name,
    after: effect.kind === 'email_draft' ? null : effect.after, state: approval.result!.entries[index]!.state,
  })))
}
