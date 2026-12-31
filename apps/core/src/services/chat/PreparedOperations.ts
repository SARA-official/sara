import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'
import type { PreparedApproval, ProposedEffect } from '@sara/contracts'
import type { Database } from '../../config/database'
import type { PreparedGoogleSeriesCleanup } from '../../coreengine/executor/calendarProviderWrites'
import { workspaceObjectAiVisibility } from '../../db/repositories/objectRef'
import { OperationError } from '../../utils/errors'
import type { LagebildScope } from '../lagebild/types'
import type { OutboundDraftService } from '../outbound/drafts/OutboundDraftService'

type Db = Kysely<Database>
type Display = PreparedApproval['effects'][number]
export type Entry = NonNullable<PreparedApproval['result']>['entries'][number]
type Draft = Awaited<ReturnType<OutboundDraftService['prepareLocal']>> & { requestId: string; revision: string }
type Routine = { id: string; version: number; requestId: string | null }
export type Effect = {
  calendarChoices?: PreparedApproval['calendar_choices']
  decision?: import('../calendarDecision').CalendarDecision
  display: Display; calendar?: PreparedGoogleSeriesCleanup; question?: { id: string; key: string; revision?: string }
  routine?: Routine; draft?: Draft
}
export const missing = () => new OperationError('Approval not found.', 'CHAT_APPROVAL_NOT_FOUND', 404)
export const stale = () => new OperationError('The proposal changed. Refresh to see the current action.', 'CHAT_APPROVAL_STALE_REQUEST', 409)
export function targetId(ref: string, type: 'task' | 'calendar_event' | 'email_message') {
  const id = ref.slice(type.length + 1)
  if (!ref.startsWith(type + ':') || !z.string().uuid().safeParse(id).success) throw stale()
  return id
}

export const taskFields = {
  task_due: 'due_date', task_start: 'start_date', task_priority: 'priority', task_title: 'title', task_status: 'status',
} as const

export async function readPreparedTask(db: Db, scope: LagebildScope, ref: string, kind: Display['kind'] = 'task_due') {
  if (!Object.hasOwn(taskFields, kind)) throw stale()
  const row = await db.selectFrom('task as t')
    .select(['t.title', 't.due_date', 't.start_date', 't.priority', 't.status', 't.updated_at'])
    .where('t.id', '=', targetId(ref, 'task')).where('t.tenant_id', '=', scope.tenantId).where('t.deleted_at', 'is', null)
    .where(workspaceObjectAiVisibility('task', 't', scope.userId)).executeTakeFirst()
  if (!row) throw missing()
  const value = row[taskFields[kind as keyof typeof taskFields]]
  return { name: row.title, before: value instanceof Date ? value.toISOString() : value, updated_at: row.updated_at.toISOString() }
}

async function taskAnchor(db: Db, scope: LagebildScope, ref: string) {
  const { readBackgroundSourceObjects } = await import('../read-adapters/BackgroundWorkReadAdapter')
  const anchor = (await readBackgroundSourceObjects(db, scope, [ref], 'approval')).get(ref)
  if (!anchor?.title) throw missing()
  return anchor.title
}

async function routineSource(db: Db, scope: LagebildScope, ref: string, deleted?: Routine) {
  const { readRoutineSource } = await import('../read-adapters/RoutineReadAdapter')
  const source = await readRoutineSource(db, scope, ref)
  if (!source && !deleted) throw missing()
  const { rows: [row] } = await sql<{
    id: string; name: string; is_enabled: boolean; updated_at: Date; write_protected: boolean
    graph_version: number; cadence: unknown; schedule_timezone: string | null; deleted: string | null
    locked: boolean; request: { id: string; state: string } | null
  }>`select a.id,a.name,a.is_enabled,a.updated_at,a.write_protected,g.graph_version,t.cadence,t.schedule_timezone,
    g.graph_json #>> '{metadata,routine_deleted_at}' as deleted,
    coalesce(g.graph_json #> '{metadata,routine_sara_locked}', 'false'::jsonb) <> 'false'::jsonb as locked,
    g.graph_json #> '{metadata,routine_delete_request}' as request
    from public.automation a join public.automation_graph g on g.automation_id=a.id
    join public.automation_trigger t on t.automation_id=a.id and t.trigger_type='schedule' and t.cadence is not null
    where a.id=${source?.routine_id ?? deleted!.id}::uuid and a.tenant_id=${scope.tenantId}::uuid
      and a.created_by=${scope.userId}::uuid
      and not exists (select from public.object_ref r where r.tenant_id=a.tenant_id
        and (r.no_ai_usage or r.deleted_at is not null or (r.visibility_scope <> 'tenant' and r.owner_user_id is distinct from a.created_by))
        and ((r.object_type in ('routine','automation') and r.object_id=a.id)
          or r.object_type || ':' || r.object_id::text=${ref}))`.execute(db)
  if (!row || (!source && !(row.deleted && row.request?.id === deleted?.requestId && row.request?.state === 'accepted'))) throw missing()
  return row
}

async function mailSource(db: Db, scope: LagebildScope, ref: string) {
  if (ref.startsWith('calendar_event:')) {
    const { readCalendarDraftTarget } = await import('../calendarSeriesInvestigation')
    return readCalendarDraftTarget({ db, ...scope, eventId: targetId(ref, 'calendar_event') })
  }
  targetId(ref, 'email_message')
  const { EmailRetrievalGatewayService } = await import('../retrieval/EmailRetrievalGatewayService')
  const { message, disclosure_receipt } = await new EmailRetrievalGatewayService(db).messageDetail({ ...scope, messageRef: ref })
  if (!message?.from_email_norm || message.direction !== 'inbound' || !disclosure_receipt?.source_revision) throw missing()
  return { name: message.subject || message.from_email_norm, recipient: message.from_email_norm, revision: disclosure_receipt.source_revision }
}

/** Resolve every target from the current actor. No proposed address, account or write command is trusted. */
export async function bindOperation(db: Db, scope: LagebildScope, proposal: ProposedEffect, title?: string,
  batch?: import('../calendarProviderDecision').CalendarPreparationReads): Promise<Effect> {
  const { kind, target_ref: ref } = proposal
  const base = { ...proposal, cost: 'internal', consequences: [kind] as string[] }
  if (kind === 'calendar_remove') {
    const { prepareGoogleSeriesCleanup } = await import('../../coreengine/executor/calendarProviderWrites')
    const calendar = await prepareGoogleSeriesCleanup({ db, ...scope, eventId: targetId(ref, 'calendar_event'),
      retainedEventIds: proposal.retained_refs.map(r => targetId(r, 'calendar_event')), reason: proposal.reason })
    const { name, before, after, consequences, cost } = calendar
    return { calendar, display: { ...base, name, before, after, consequences, cost, calendar: calendar.calendar } }
  }
  if (kind.startsWith('calendar_')) {
    const { prepareCalendarDecision } = await import('../calendarDecision')
    return prepareCalendarDecision({ db, ...scope }, proposal, targetId(ref, 'calendar_event'),
      proposal.retained_refs.map(r => targetId(r, 'calendar_event')), batch)
  }
  if (proposal.retained_refs.length) throw stale()
  if (kind === 'task_create') {
    return { display: { ...base, name: await taskAnchor(db, scope, ref), before: null, after: proposal.after!.trim() } }
  }
  if (kind === 'routine_enabled' || kind === 'routine_delete') {
    const row = await routineSource(db, scope, ref)
    const requestId = row.request?.state === 'pending' ? row.request.id : null
    if (row.write_protected || row.locked || row.deleted ||
        (kind === 'routine_delete' ? !requestId : String(row.is_enabled) === proposal.after)) throw stale()
    const { parseRoutineCadence } = await import('../workflow/routineSchedule')
    const consequences = kind === 'routine_delete' ? ['routine_delete']
      : proposal.after === 'true' ? ['routine_start', ...(requestId ? ['cancel_deletion'] : [])] : ['routine_pause']
    return { routine: { id: row.id, version: row.graph_version, requestId },
      display: { ...base, name: row.name, before: String(row.is_enabled), updated_at: row.updated_at.toISOString(),
        consequences, routine: { cadence: parseRoutineCadence(row.cadence), zone: row.schedule_timezone } } }
  }
  if (kind === 'email_draft') {
    const { name, recipient, revision } = await mailSource(db, scope, ref)
    if (!z.string().email().safeParse(recipient).success) throw missing()
    const { DraftError, OutboundDraftService } = await import('../outbound/drafts/OutboundDraftService')
    const draft = await new OutboundDraftService().prepareLocal(scope, db, recipient, proposal.subject!, proposal.after!)
      .catch(error => {
        if (error instanceof DraftError && [403, 404, 409].includes(error.statusCode)) throw stale()
        throw error
      })
    if (!draft.body_text) throw stale()
    return { draft: { ...draft, requestId: randomUUID(), revision },
      display: { ...base, name, before: null, draft: { sender: draft.sender, recipient, subject: draft.input.subject, body: draft.body_text } } }
  }
  const task = await readPreparedTask(db, scope, ref, kind)
  const date = kind === 'task_start' || kind === 'task_due'
  const after = proposal.after === null ? null : date ? new Date(proposal.after).toISOString() : proposal.after.trim()
  if (task.before === after || (proposal.updated_at && Date.parse(proposal.updated_at) !== Date.parse(task.updated_at)) ||
      (title && !proposal.updated_at && title !== task.name) ||
      (title && kind === 'task_due' && (proposal.before === null ? null : Date.parse(proposal.before)) !==
        (task.before === null ? null : Date.parse(task.before)))) throw stale()
  return { display: { ...base, ...task, after } }
}

export async function checkEffect(db: Db, scope: LagebildScope, effect: Effect, receipt = false) {
  const { display, calendar, routine, draft } = effect
  if (effect.decision) {
    const { checkCalendarDecision } = await import('../calendarDecision')
    await checkCalendarDecision({ db, ...scope }, effect.decision, receipt ? 'receipt' : 'read')
  } else if (calendar) {
    const writer = await import('../../coreengine/executor/calendarProviderWrites')
    const validate = receipt ? writer.canReadGoogleSeriesReceipt : writer.isGoogleSeriesCleanupCurrent
    if (!await validate({ db, ...scope, prepared: calendar })) throw stale()
  } else if (receipt) {
    if (routine) await routineSource(db, scope, display.target_ref, routine)
    else if (draft) {
      await mailSource(db, scope, display.target_ref)
      const allowed = await db.selectFrom('integration_account').select('id').where('id', '=', draft.input.source_account_id)
        .where('user_id', '=', scope.userId).where('tenant_id', '=', scope.tenantId).where('status', '=', 'active').executeTakeFirst()
      if (!allowed) throw missing()
    } else if (display.kind === 'task_create') await taskAnchor(db, scope, display.target_ref)
    else await readPreparedTask(db, scope, display.target_ref, display.kind)
  } else {
    if (display.kind === 'calendar_edit') throw stale()
    const current = await bindOperation(db, scope, { ...display, kind: display.kind })
    if (draft && current.draft) current.draft.requestId = draft.requestId
    if (!isDeepStrictEqual(current.display, display) || !isDeepStrictEqual(current.draft, draft) ||
        !isDeepStrictEqual(current.routine, routine)) throw stale()
  }
}

export async function verifiedResult(db: Db, scope: LagebildScope, effect: Effect, idempotencyKey: string): Promise<Partial<Entry> | null> {
  const { display, draft, routine, calendar } = effect
  if (effect.decision) {
    const { verifyCalendarDecision } = await import('../calendarDecision')
    return await verifyCalendarDecision({ db, ...scope }, effect.decision, idempotencyKey) ? {} : null
  }
  if (calendar) {
    const { reconcileGoogleSeriesCleanup } = await import('../../coreengine/executor/calendarProviderWrites')
    return await reconcileGoogleSeriesCleanup({ db, ...scope, prepared: calendar }) ? {} : null
  }
  if (routine) {
    const row = await routineSource(db, scope, display.target_ref, routine)
    const matches = display.kind === 'routine_delete'
      ? row.deleted && row.request?.state === 'accepted' && row.request.id === routine.requestId
      : !row.deleted && String(row.is_enabled) === display.after
    return matches ? { target: { kind: 'routine', id: routine.id } } : null
  }
  if (draft) {
    const { rows: [verified] } = await sql<{id: string}>`select d.id from public.outbound_draft_request r
      join public.outbound_draft d on d.id=r.draft_id and d.tenant_id=r.tenant_id and d.user_id=r.user_id
      where r.tenant_id=${scope.tenantId}::uuid and r.user_id=${scope.userId}::uuid
        and r.operation='create' and r.request_id=${draft.requestId}::uuid and d.state='draft'
        and d.version=r.result_version and d.subject=${draft.input.subject} and d.source_account_id=${draft.input.source_account_id}::uuid
        and d.body_text is not distinct from ${draft.body_text} and d.body_html is not distinct from ${draft.body_html}
        and jsonb_array_length(d.to_addrs)=1 and d.to_addrs #>> '{0,email}'=${draft.input.to_addrs[0]!.email}
        and d.cc_addrs='[]'::jsonb and d.bcc_addrs='[]'::jsonb and d.attachments='[]'::jsonb`.execute(db)
    return verified ? { target: { kind: 'draft', id: verified.id } } : null
  }
  const create = display.kind === 'task_create'
  const { rows: [logged] } = await sql<{ id: string; updated_at: string }>`
    select result #>> '{task,id}' as id, result #>> '{task,updated_at}' as updated_at from public.action_log a,
    jsonb_array_elements(a.result_json->'data') result
    where a.tenant_id=${scope.tenantId}::uuid and a.actor_id=${scope.userId}::uuid and a.actor_type='user' and a.source='ui'
      and a.idempotency_key=${idempotencyKey} and a.result_json->>'status'='success'
      and result->>'type'=${create ? 'task.create.result' : 'tasks.update.result'}`.execute(db)
  if (!logged || (!create && display.target_ref !== 'task:' + logged.id)) return null
  const actual = await readPreparedTask(db, scope, 'task:' + logged.id, create ? 'task_title' : display.kind)
  return actual.before === display.after && Date.parse(logged.updated_at) === Date.parse(actual.updated_at)
    ? { target: { kind: 'task', id: logged.id }, updated_at: actual.updated_at } : null
}

export async function saveRoutine(db: Db, scope: LagebildScope, effect: Effect) {
  const { routineService } = await import('../workflow/RoutineService')
  return db.transaction().execute(async trx => {
    const input = { ...scope, routineId: effect.routine!.id }
    await trx.selectFrom('automation_graph').select('automation_id').where('automation_id', '=', input.routineId)
      .forNoKeyUpdate().executeTakeFirstOrThrow()
    await checkEffect(trx, scope, effect)
    if (effect.display.kind === 'routine_delete') {
      await routineService.decideDeletion({ ...input, requestId: effect.routine!.requestId!, decision: 'accept' }, trx, { pendingOnly: true })
    } else if (!await routineService.setStateFromOwnerChat(trx, { ...input, enabled: effect.display.after === 'true' })) throw stale()
  })
}
