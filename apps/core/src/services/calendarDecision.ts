import { sourceCovered } from './lagebild/CalendarSeriesInventory'
import { calendarOccurrenceRows } from './calendarOccurrenceRows'
import type { CalendarPreparationReads } from './calendarProviderDecision'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { sql } from 'kysely'
import type { CalendarSummary, PreparedApproval, ProposedEffect } from '@sara/contracts'
import { OperationError } from '../utils/errors'
import { calendarActiveSql, calendarItemVisibleSql } from './CalendarOwnerSettings'
import type { CalendarDecisionEvidence, CalendarDecisionInput, CalendarDecisionWrite, GoogleGuestChange } from './calendarDecisionTypes'
import { getDatabaseTenantContext } from './DatabaseTenantContext'

type Owner = Pick<CalendarDecisionInput, 'tenantId' | 'userId' | 'db'>
type Request = Omit<CalendarDecisionInput, keyof Owner>
type Display = PreparedApproval['effects'][number]
type Binding = { request: Request; local: Awaited<ReturnType<typeof source>>; evidence: CalendarDecisionEvidence }
export type CalendarDecision = {
  tenantId: string; userId: string; revision: string; target: Binding; retained: Binding[]
  group?: Array<{ target: Binding; idempotencyKey: string }>
}
function changed(): never {
  throw new OperationError('CALENDAR_CHANGED', 'STALE_SOURCE', 409)
}

// Keep the local identity separate from provider identifiers. An inaccessible sibling
// makes a series ineligible even when the representative occurrence remains readable.
async function source({ db, tenantId, userId }: Owner, request: Request, receipt = false) {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== tenantId || actor.userId !== userId) changed()
  const { rows: [row] } = await sql<{
    provider: CalendarDecisionEvidence['provider']; account: string; container: string; master: string
    occurrence: string; version: string; deleted: boolean
  }>`select e.source_provider as provider, e.source_account_id as account, c.id as container,
      coalesce(e.series_master_source_object_id, e.source_object_id) as master, e.source_object_id as occurrence,
      e.updated_at::text as version, (e.deleted_at is not null or e.sync_state='tombstoned' or e.status='cancelled') as deleted
    from ${calendarOccurrenceRows({ tenantId, userId }, { ids: [request.eventId] })} e
    join public.external_container c on c.id=e.calendar_container_id and c.tenant_id=e.tenant_id and c.user_id=e.user_id
      and c.source_provider=e.source_provider and c.source_account_id=e.source_account_id
    join public.integration_account a on a.id=e.source_account_id and a.tenant_id=e.tenant_id
      and a.user_id=e.user_id and a.provider=e.source_provider::text
    where e.id=${request.eventId}::uuid and e.tenant_id=${tenantId}::uuid and e.user_id=${userId}::uuid
      and e.source_provider in ('google','microsoft','caldav','sara') and e.visibility not in ('private','confidential')
      and a.scope_type='user' and a.enabled_products->>'calendar'='true' and a.status='active' and a.deleted_at is null
      and c.product='calendar' and c.container_type='calendar' and c.deleted_at is null and c.sync_state<>'tombstoned'
      and ${calendarActiveSql('c')} and (${receipt} or ${calendarItemVisibleSql('e','c')})
      and not exists (select from public.object_ref r where r.tenant_id=e.tenant_id
        and ((r.object_type='integration_account' and r.object_id=a.id)
          or (r.object_type in ('calendar','external_container') and r.object_id=c.id))
        and (r.deleted_at is not null or r.no_ai_usage or (r.visibility_scope<>'tenant' and r.owner_user_id is distinct from e.user_id)))
      and not exists (select from public.calendar_event m
        where m.tenant_id=e.tenant_id and m.user_id=e.user_id and m.source_account_id=e.source_account_id
          and m.calendar_container_id=e.calendar_container_id and m.source_provider=e.source_provider
          and (m.id=e.id or (m.series_master_source_object_id=coalesce(e.series_master_source_object_id,e.source_object_id)
            or m.source_object_id=e.series_master_source_object_id))
          and (m.visibility in ('private','confidential') or exists (select from public.object_ref r
            where r.tenant_id=m.tenant_id and r.object_type='calendar_event' and r.object_id=m.id
              and (r.no_ai_usage or (r.deleted_at is not null and m.deleted_at is null)
                or (r.visibility_scope<>'tenant' and r.owner_user_id is distinct from e.user_id)))))`.execute(db)
  if (!row?.occurrence || !row.master || (!receipt && row.deleted)) changed()
  // Unpinned occurrences have the same sibling protections as physical
  // copies. Include a deleted first occurrence when it still carries the rule.
  if (row.provider === 'sara') {
    const { rows: anchors } = await sql<{ id: string }>`select id from public.calendar_event
      where tenant_id=${tenantId}::uuid and user_id=${userId}::uuid and source_account_id=${row.account}::uuid
        and calendar_container_id=${row.container}::uuid and source_provider='sara'
        and coalesce(series_master_source_object_id,source_object_id)=${row.master}
        and raw#>>'{ics_import,source}' is not null and jsonb_array_length(raw#>'{ics_import,runs}')>0
        and raw#>>'{ics_import,removed_series}' is distinct from 'true'`.execute(db)
    for (const anchor of anchors) {
      if (!await sourceCovered(db, { tenantId, userId }, anchor.id, 'decision')) changed()
    }
  }
  return row
}

function requestFor(eventId: string, proposal: ProposedEffect): Request {
  const { kind, after } = proposal
  const scope = after?.startsWith('series') ? 'series' : 'occurrence'
  switch (kind) {
    case 'calendar_hide': return { eventId, action: 'hide', scope: after === 'from' ? 'from' : scope }
    case 'calendar_stop_reminders': return { eventId, action: 'stop_reminders', scope: after === 'from' ? 'from' : scope }
    case 'calendar_remove_copy': return { eventId, action: 'remove_copy', scope }
    case 'calendar_decline': return { eventId, action: 'decline', scope, sendResponse: after!.endsWith('_notify') }
    case 'calendar_cancel': return { eventId, action: 'cancel', scope }
    case 'calendar_move': {
      const [start, end] = after!.split('/')
      return { eventId, action: 'move', scope: 'occurrence', start, end }
    }
    case 'calendar_end': return { eventId, action: 'end', scope: 'from' }
    case 'calendar_silence': return { eventId, action: 'silence', scope }
    default: return changed()
  }
}

async function inspect(owner: Owner, request: Request, batch?: CalendarPreparationReads): Promise<Binding> {
  const local = await source(owner, request)
  if (request.action === 'edit' && local.provider !== 'google') changed()
  const input = { ...owner, ...request }
  const value = local.provider === 'sara' || request.action === 'hide' || request.action === 'stop_reminders'
    ? await (await import('./localCalendarDecision')).prepareLocalCalendarDecision(input)
    : local.provider === 'caldav'
    ? await (await import('./calendarDavDecision')).prepareDavDecision(input)
    : await (await import('./calendarProviderDecision')).prepareProviderDecision(input, batch)
  if (value.provider !== local.provider || value.accountId !== local.account || !value.revision ||
      (request.action === 'cancel' && value.role !== 'organizer') ||
      (request.action === 'decline' && value.role !== 'invitee') ||
      (request.action === 'silence' && !value.reminders)) changed()
  // Compare the same JSON representation that survives durable JSONB storage.
  return { request, local, evidence: JSON.parse(JSON.stringify(value)) }
}

function summary(value: Binding): CalendarSummary {
  const e = value.evidence
  return { title: e.title, account: e.account, calendar: e.calendar,
    date: value.request.scope === 'occurrence' ? e.actual : e.masterStart ?? e.actual, timeZone: e.zone,
    recurrence: e.recurrence, exceptions: e.exceptions }
}

export async function prepareGuestChange(owner: Owner, change: GoogleGuestChange) {
  const { eventId, changes } = change
  const target = await inspect(owner, { eventId, action: 'edit', scope: 'occurrence', edit: changes })
  const ref = 'calendar_event:' + eventId
  const kind = changes ? 'calendar_edit' : target.evidence.role === 'organizer' ? 'calendar_cancel' : 'calendar_remove_copy'
  return preparedDisplay(owner, target, [], {
    id: 'guest-change', kind, target_ref: ref, source_refs: [ref], retained_refs: [], depends_on: [],
    before: null, after: 'occurrence', updated_at: null, reason: 'google_guest',
  })
}

export async function prepareCalendarDecision(owner: Owner, proposal: ProposedEffect, eventId: string, controls: string[], batch?: CalendarPreparationReads) {
  let target: Binding
  try {
    target = await inspect(owner, requestFor(eventId, proposal), batch)
  } catch (error) {
    // Cutting at the very first slot has no predecessor. Recompute the whole
    // effect before publication only, never reinterpret an accepted cutoff.
    const choice = error instanceof OperationError && error.message === 'CALENDAR_FIRST_SLOT' && error.params?.choice
    if (proposal.kind !== 'calendar_end' || (choice !== 'calendar_remove_copy' && choice !== 'calendar_cancel')) throw error
    proposal = { ...proposal, kind: choice, after: 'series' }
    target = await inspect(owner, requestFor(eventId, proposal), batch)
  }
  const retained: Binding[] = []
  for (const id of new Set(controls)) retained.push(await inspect(owner, { eventId: id, action: 'inspect', scope: 'series' }))
  return preparedDisplay(owner, target, retained, proposal)
}

function preparedDisplay({ tenantId, userId }: Owner, target: Binding, retained: Binding[],
  proposal: Omit<ProposedEffect, 'kind'> & { kind: Display['kind'] }) {
  const revision = createHash('sha256').update(JSON.stringify([tenantId, userId, target, retained])).digest('hex')
  const decision: CalendarDecision = { tenantId, userId, target, retained, revision }
  const { provider, role, organizer, participants, notifications, reminders, original, actual, ends,
    response, inheritsDefaults, reminderMinutes } = target.evidence
  const { scope, sendResponse } = target.request
  const display: Display = {
    ...proposal, before: actual, name: target.evidence.title || target.evidence.calendar, cost: role === 'local' ? 'internal' : 'calendar_provider',
    decision: { provider, role, organizer, participants, notifications, reminders, original, actual, ends,
      scope, sendResponse, response, inheritsDefaults, reminderMinutes, changes: target.evidence.changes },
    consequences: [target.request.edit === null && role === 'invitee' ? 'google_remove_invitation' : proposal.kind], calendar: { target: summary(target), retained: retained.map(summary) },
  }
  return { decision, display }
}

export async function checkCalendarDecision(owner: Owner, prepared: CalendarDecision, mode: 'read' | 'receipt' | 'dispatch') {
  if (prepared.tenantId !== owner.tenantId || prepared.userId !== owner.userId) changed()
  const targets = prepared.group?.map(member => member.target) ?? [prepared.target]
  for (const item of [...prepared.retained, ...targets]) {
    const receipt = mode === 'receipt' && targets.includes(item)
    const row = await source(owner, item.request, receipt)
    if (row.provider !== item.local.provider || row.account !== item.local.account || row.container !== item.local.container ||
        row.occurrence !== item.local.occurrence || row.master !== item.local.master ||
        (mode !== 'receipt' && row.version !== item.local.version)) changed()
    if (mode === 'dispatch' && !isDeepStrictEqual(item, await inspect(owner, item.request))) changed()
  }
}

function davWrites(owner: Owner, prepared: CalendarDecision) {
  const first = prepared.target.evidence
  return prepared.group!.map(({ target: { request,evidence }, idempotencyKey }) => {
    if (evidence.provider !== 'caldav' || evidence.role === 'local' || request.scope !== 'occurrence' ||
        evidence.accountId !== first.accountId || evidence.calendarId !== first.calendarId || evidence.masterId !== first.masterId)
      changed()
    return { ...owner, ...request, evidence, idempotencyKey }
  })
}

export async function verifyCalendarDecision(owner: Owner, prepared: CalendarDecision, idempotencyKey: string) {
  await checkCalendarDecision(owner, prepared, 'receipt')
  const { request, evidence } = prepared.target
  const write: CalendarDecisionWrite = { ...owner, ...request, evidence, idempotencyKey }
  const verified = prepared.group
    ? await (await import('./calendarDavDecision')).verifyDavDecisions(davWrites(owner,prepared))
    : evidence.role === 'local'
    ? await (await import('./localCalendarDecision')).verifyLocalCalendarDecision(write)
    : evidence.provider === 'caldav'
    ? await (await import('./calendarDavDecision')).verifyDavDecision(write)
    : await (await import('./calendarProviderDecision')).verifyProviderDecision(write)
  if (!verified) return false
  for (const item of prepared.retained) if (!isDeepStrictEqual(item, await inspect(owner, item.request))) return false
  return true
}

/** Invoked only by the CoreEngine calendar writer after validating the exact UI grant. */
export async function dispatchCalendarDecision(owner: Owner, prepared: CalendarDecision, idempotencyKey: string) {
  await checkCalendarDecision(owner, prepared, 'dispatch')
  const { request, evidence } = prepared.target
  const write: CalendarDecisionWrite = { ...owner, ...request, evidence, idempotencyKey }
  if (request.action === 'inspect') changed()
  if (prepared.group) await (await import('./calendarDavDecision')).executeDavDecisions(davWrites(owner,prepared))
  else if (evidence.role === 'local') await (await import('./localCalendarDecision')).executeLocalCalendarDecision(write)
  else if (evidence.provider === 'caldav') await (await import('./calendarDavDecision')).executeDavDecision(write)
  else await (await import('./calendarProviderDecision')).executeProviderDecision(write)
  return verifyCalendarDecision(owner, prepared, idempotencyKey)
}

export async function executeCalendarDecision(owner: Owner, prepared: CalendarDecision, idempotencyKey: string) {
  const { tenantId, userId } = owner
  const { coreEngine } = await import('../coreengine/coreEngine')
  const traceId = randomUUID()
  const { eventId, action, scope } = prepared.target.request
  const result = await coreEngine.execute({
    source: 'ui', lane: 'execution', tenant_id: tenantId, actor: { type: 'user', id: userId },
    principal_type: 'human', principal_id: userId, idempotency_key: idempotencyKey,
    raw_intent: { intent: 'calendar.event.update', payload: {
      event_id: eventId, prepared_effect: { action, scope, revision: prepared.revision },
    } },
  }, {
    traceId, authenticatedTenantId: tenantId, authenticatedUserId: userId, approvedCalendarDecision: prepared,
    actorContext: { traceId, actorId: userId, tenantId, actorType: 'user', source: 'prepared-action-approval' },
  })
  const output = result.data?.find((row: any) => row.type === 'calendar.event.update.result' &&
    row.decision_revision === prepared.revision && row.projection_sync?.success)
  if (result.status === 'success' && output) return { state: 'verified' as const, reason: null }
  const code = (result.errors[0]?.details as {code?: string})?.code
  if (result.status === 'denied' || code === 'STALE_SOURCE' || code === 'FORBIDDEN' || code === 'CONFIRMATION_REQUIRED')
    return { state: 'unattempted' as const, reason: 'CALENDAR_CHANGED' }
  if (code === 'PROVIDER_REJECTED') return { state: 'failed' as const, reason: 'CALENDAR_REJECTED' }
  return { state: 'uncertain' as const, reason: 'CALENDAR_UNCERTAIN' }
}
