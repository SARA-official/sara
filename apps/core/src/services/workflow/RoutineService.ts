import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { OperationError } from '../../utils/errors'
import { AutomationService, automationService, type AutomationDetails } from '../AutomationService'
import { WorkflowBuilderService, workflowBuilderService } from '../WorkflowBuilderService'
import { NotificationService } from '../NotificationService'
import { SARA_CHIEF_OF_STAFF_AGENT_KEY } from '../standardEmployees'
import { compileWorkflowGraph, type WorkflowGraph } from './graphCompiler'
import { nextRoutineRun, parseRoutineCadence } from './routineSchedule'
import { holidayRegions, holidaysFor, regionsForProfile } from './workdayCalendar'
import { canDisableOtherRoutine } from './routineContentRight'
import { standardRoutines } from './StandardRoutines'

export type { RoutinePreparation } from './routineSchedule'
import type { RoutinePreparation } from './routineSchedule'

export type RoutineDeletionRequest = { id: string; state: 'pending' | 'accepted' | 'rejected' }

// Routine restoration uses the saved trash marker without a time cutoff.
export const ROUTINE_TRASH_RESTORATION = { reversible: true, restore_window_days: null } as const

export interface RoutineInput {
  name?: string
  text?: string
  cadence?: unknown
  schedule_timezone?: string
  holder_agent_id?: string | null
  signoff_user_id?: string | null
  prepare_before_minutes?: number | null
  preparation?: RoutinePreparation
  overlap_policy?: 'erlaubt' | 'zusammengeführt' | 'blockiert'
  misfire_policy?: 'auto' | 'überspringen' | 'nachholen' | 'gebündelt'
  report_failures?: boolean
  is_enabled?: boolean
  is_deleted?: boolean
  routine_sara_locked?: boolean
  routine_class?: 'routine' | 'waechter'
  routine_daily_limit?: number | null
  next_run_at?: string
  origin?: 'acceptance' | 'lane_test' | null
  test_actor?: string
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}

function routineTrashMetadata(
  metadata: Record<string, unknown>, deleted: boolean, deleting: boolean, wasEnabled: boolean, now: Date,
) {
  return {
    routine_deleted_at: deleted ? (metadata.routine_deleted_at || now.toISOString()) : null,
    routine_enabled_before_delete: deleting ? wasEnabled : metadata.routine_enabled_before_delete ?? null,
  }
}

function scheduleCron(cadence: ReturnType<typeof parseRoutineCadence>): string {
  if (cadence.kind === 'hourly') return '0 * * * *'
  const [hour, minute] = cadence.time.split(':').map(Number)
  if (cadence.kind === 'weekly') return `${minute} ${hour} * * ${cadence.weekdays.join(',')}`
  if (cadence.kind === 'monthly_day') return `${minute} ${hour} ${cadence.day} * *`
  // The profile-aware first-workday rule is held in cadence, never inferred from this mirror.
  if (cadence.kind === 'monthly_first_workday') return `${minute} ${hour} 1-7 * *`
  return `${minute} ${hour} * * *`
}

export class RoutineService {
  private db = getDatabase()

  private async holder(tenantId: string, id: string | null | undefined, db = this.db) {
    const query = db.selectFrom('agent').select(['id'])
      .where('tenant_id', '=', tenantId).where('status', '=', 'active')
    const holder = id
      ? await query.where('id', '=', id).executeTakeFirst()
      : await query.where('agent_key', '=', SARA_CHIEF_OF_STAFF_AGENT_KEY).executeTakeFirst()
    if (!holder) throw new OperationError('Der gewählte Mitarbeiter ist hier nicht verfügbar.', 'NOT_FOUND', 404)
    return holder.id
  }

  /** Apply only the owner-Chat state command. The caller's transaction also owns its Chat receipt. */
  async setStateFromOwnerChat(
    trx: Transaction<Database>,
    input: { tenantId: string; userId: string; routineId: string; enabled: boolean },
  ) {
    const target = await this.lockOwnedRoutine(trx, input)
    if (!target) return null
    const { routine, metadata } = target
    if (routine.write_protected || metadata.routine_deleted_at != null ||
        (metadata.routine_sara_locked != null && metadata.routine_sara_locked !== false)) return null
    try { parseRoutineCadence(routine.cadence) } catch { return null }
    if (routine.is_enabled !== input.enabled ||
        (input.enabled && object(metadata.routine_delete_request).state === 'pending')) {
      await this.save(input.tenantId, input.userId, { is_enabled: input.enabled }, routine.id, trx)
    }
    return { name: routine.name, before: routine.is_enabled, after: input.enabled }
  }

  private async lockOwnedRoutine(
    trx: Transaction<Database>, input: { tenantId: string; userId: string; routineId: string },
  ) {
    const graph = await trx.selectFrom('automation_graph as g')
      .innerJoin('automation as a', 'a.id', 'g.automation_id').select('g.graph_json')
      .where('a.tenant_id', '=', input.tenantId).where('a.created_by', '=', input.userId)
      .where('a.id', '=', input.routineId).forNoKeyUpdate('g').executeTakeFirst()
    if (!graph) return null
    const routine = await trx.selectFrom('automation as a')
      .innerJoin('automation_trigger as t', 't.automation_id', 'a.id')
      .select(['a.id', 'a.name', 'a.is_enabled', 'a.write_protected', 't.cadence'])
      .where('a.tenant_id', '=', input.tenantId).where('a.created_by', '=', input.userId)
      .where('a.id', '=', input.routineId).where('t.trigger_type', '=', 'schedule')
      .where('t.cadence', 'is not', null).forNoKeyUpdate(['a', 't']).executeTakeFirst()
    if (!routine) return null
    return { routine, metadata: object(object(graph.graph_json).metadata) }
  }

  async markForDeletion(
    trx: Transaction<Database>,
    input: { tenantId: string; userId: string; routineId: string; reason: string; runId: string },
    authorize: () => Promise<string | null>,
  ) {
    const target = await this.lockOwnedRoutine(trx, input)
    if (!target || target.metadata.routine_deleted_at != null || target.routine.write_protected ||
        (target.metadata.routine_sara_locked != null && target.metadata.routine_sara_locked !== false)) return null
    const current = object(target.metadata.routine_delete_request)
    if (current.state === 'pending' && typeof current.id === 'string') {
      return { id: current.id, name: target.routine.name, created: false, before: false }
    }
    const refusal = await authorize()
    if (refusal) return { refusal }
    const request: RoutineDeletionRequest = { id: randomUUID(), state: 'pending' }
    await this.persistDeletionRequest(trx, input, request, target.routine.is_enabled)
    await new NotificationService(trx).notifyRoutineDeletionRequested({
      ...input, requestId: request.id, name: target.routine.name,
    })
    return { id: request.id, name: target.routine.name, created: true, before: target.routine.is_enabled }
  }

  async decideDeletion(input: {
    tenantId: string; userId: string; routineId: string; requestId: string; decision: 'accept' | 'reject'
  }, db = this.db, options: { pendingOnly?: true } = {}) {
    const decide = async (trx: Transaction<Database>) => {
      const { tenantId, userId, routineId, requestId, decision } = input
      const target = await this.lockOwnedRoutine(trx, input)
      if (!target) throw new OperationError('Routine not found.', 'NOT_FOUND', 404)
      const current = object(target.metadata.routine_delete_request)
      const state = decision === 'accept' ? 'accepted' : 'rejected'
      if (current.id !== requestId || (current.state !== 'pending' && (options.pendingOnly || current.state !== state))) {
        throw new OperationError('This routine deletion request has changed.', 'ROUTINE_DELETE_REQUEST_STALE', 409)
      }
      if (current.state === 'pending') {
        await this.persistDeletionRequest(trx, input, { id: requestId, state }, target.routine.is_enabled)
        await new NotificationService(trx).resolveRoutineDeletionRequest(input)
      }
      return new AutomationService(trx).getById(tenantId, routineId, userId)
    }
    return db.isTransaction ? decide(db as Transaction<Database>) : db.transaction().execute(decide)
  }

  private async persistDeletionRequest(
    trx: Transaction<Database>, input: { tenantId: string; userId: string; routineId: string },
    request: RoutineDeletionRequest, wasEnabled: boolean,
  ) {
    const { tenantId, userId, routineId: automationId } = input
    const builder = new WorkflowBuilderService(trx)
    const stored = await builder.getGraph(tenantId, automationId)
    const graph = stored.graph
    if (request.state === 'accepted') {
      const metadata = object(graph.metadata)
      graph.metadata = { ...metadata, ...routineTrashMetadata(metadata, true, true, wasEnabled, new Date()) }
      await trx.updateTable('automation_trigger').set({ next_run_at: null })
        .where('automation_id', '=', automationId).where('trigger_type', '=', 'schedule').execute()
    }
    const saved = await builder.saveGraph({
      tenantId, userId, automationId, graph, expectedGraphVersion: stored.graph_version, routineDeleteRequest: request,
    })
    await builder.compileGraph({ tenantId, automationId, userId, expectedGraphVersion: saved.graph_version })
    await builder.publish({ tenantId, automationId, userId, is_enabled: false })
  }

  async save(
    tenantId: string, userId: string, input: RoutineInput, automationId?: string,
    executor?: Kysely<Database>, options: { standardRoutineKey?: string; ownerForm?: true } = {},
  ): Promise<AutomationDetails | null> {
    // Capture handover supplies its locked transaction; all canonical writers must share it.
    const db = executor ?? this.db
    const saraLocked = input.routine_sara_locked
    if (saraLocked !== undefined && (!options.ownerForm || typeof saraLocked !== 'boolean')) {
      throw new OperationError('Only the routine owner can change SARA protection in the routine form.', 'FORBIDDEN', 403)
    }
    if (automationId && !db.isTransaction) {
      return db.transaction().execute(trx => this.save(tenantId, userId, input, automationId, trx, options))
    }
    // Serialize routine form/draft updates against changes to the deletion request.
    if (automationId) {
      await db.selectFrom('automation_graph as g').innerJoin('automation as a', 'a.id', 'g.automation_id')
        .select('g.automation_id').where('a.tenant_id', '=', tenantId).where('a.id', '=', automationId)
        .forNoKeyUpdate('g').executeTakeFirst()
      const owner = await db.selectFrom('automation').select('id')
        .where('id', '=', automationId).where('tenant_id', '=', tenantId).where('created_by', '=', userId)
        .forNoKeyUpdate().executeTakeFirst()
      if (!owner && input.is_enabled === false && Object.keys(input).length === 1) {
        const target = await db.selectFrom('automation')
          .innerJoin('automation_trigger as t', 't.automation_id', 'automation.id')
          .select(['automation.created_by', 'automation.signoff_user_id'])
          .where('automation.id', '=', automationId).where('automation.tenant_id', '=', tenantId)
          .where('t.trigger_type', '=', 'schedule').where('t.cadence', 'is not', null)
          .forNoKeyUpdate().executeTakeFirst()
        if (target && canDisableOtherRoutine(tenantId, target, userId)) {
          // Never rebuild the graph or schedule with the administrator's or signer's profile.
          return (await new AutomationService(db).setEnabled(tenantId, automationId, userId, false)).automation
        }
      }
      if (!owner) throw new OperationError('Routine not found.', 'NOT_FOUND', 404)
    }
    const automations = executor ? new AutomationService(executor) : automationService
    const builder = executor ? new WorkflowBuilderService(executor) : workflowBuilderService
    const existing = automationId ? await automations.getById(tenantId, automationId, userId) : null
    if (automationId && !existing) throw new OperationError('Die Routine wurde nicht gefunden.', 'NOT_FOUND', 404)
    if (existing?.write_protected) throw new OperationError('Diese Routine ist geschützt. Hebe zuerst den Schreibschutz auf.', 'WORKFLOW_WRITE_PROTECTED', 409)
    const stored = existing ? await builder.getGraph(tenantId, existing.id) : null
    const metadata = object(stored?.graph.metadata)
    if (existing && !existing.trigger?.cadence) throw new OperationError('Diese Automation ist keine Routine mit Zeitplan.', 'INVALID_ROUTINE', 400)
    const settings = {
      routineSaraLocked: saraLocked,
      routineClass: input.routine_class,
      routineDailyLimit: input.routine_daily_limit,
    }
    const keys = Object.keys(input)
    if (existing && stored && keys.length && keys.every(key =>
      ['routine_sara_locked', 'routine_class', 'routine_daily_limit'].includes(key))) {
      if (keys.every(key => metadata[key] === input[key as keyof RoutineInput])) return existing
      // Metadata-only saves must leave the scheduler's slot and settings alone.
      const saved = await builder.saveGraph({
        tenantId, userId, automationId: existing.id, graph: stored.graph,
        expectedGraphVersion: stored.graph_version, ...settings,
      })
      await builder.compileGraph({ tenantId, automationId: existing.id, userId, expectedGraphVersion: saved.graph_version })
      return automations.getById(tenantId, existing.id, userId)
    }
    if (!existing && input.is_deleted) throw new OperationError('Lege die Routine zuerst an.', 'INVALID_ROUTINE', 400)

    const signoffUserId = input.signoff_user_id || existing?.signoff_user_id || userId
    if (!(await automations.routineSigners(tenantId, signoffUserId)).length) {
      throw new OperationError('Die Person zum Abzeichnen ist hier nicht verfügbar.', 'NOT_FOUND', 404)
    }
    const holderAgentId = await this.holder(tenantId, input.holder_agent_id === undefined ? existing?.holder_agent_id : input.holder_agent_id, db)
    const profile = await automations.routineProfile(tenantId, userId)
    const timezoneSource = input.schedule_timezone ? 'explicit' : metadata.routine_timezone_source || 'profile'
    const timezone = input.schedule_timezone || (timezoneSource === 'profile' ? profile.timezone : existing?.trigger?.schedule_timezone) || 'Europe/Vienna'
    try { new Intl.DateTimeFormat('de', { timeZone: timezone }).format() } catch {
      throw new OperationError('Bitte wähle eine gültige Zeitzone.', 'INVALID_TIMEZONE', 400)
    }
    let cadence: ReturnType<typeof parseRoutineCadence>
    try { cadence = parseRoutineCadence(input.cadence ?? existing?.trigger?.cadence) } catch (error) {
      throw new OperationError(error instanceof Error ? error.message : 'Bitte wähle einen gültigen Rhythmus.', 'INVALID_CADENCE', 400)
    }
    const text = input.text ?? existing?.description ?? ''
    const name = input.name ?? existing?.name ?? ''
    if (!name.trim() || !text.trim()) throw new OperationError('Bitte gib der Routine einen Namen und einen Auftrag.', 'INVALID_ROUTINE', 400)
    const id = existing?.id || randomUUID()
    const now = new Date()
    const deleting = input.is_deleted === true
    const restoring = input.is_deleted === false && typeof metadata.routine_deleted_at === 'string'
    const deleted = deleting || (!restoring && typeof metadata.routine_deleted_at === 'string')
    const enabled = deleted ? false : input.is_enabled ?? (restoring ? metadata.routine_enabled_before_delete === true : existing?.is_enabled ?? true)
    const pendingDeletion = object(metadata.routine_delete_request)
    let deletionDecision: RoutineDeletionRequest | undefined
    if (pendingDeletion.state === 'pending' && typeof pendingDeletion.id === 'string' &&
        (deleting || (enabled && input.is_enabled === true))) {
      if (existing?.created_by !== userId) throw new OperationError('Routine not found.', 'NOT_FOUND', 404)
      deletionDecision = { id: pendingDeletion.id, state: deleting ? 'accepted' : 'rejected' }
    }
    const scheduleChanged = !existing || restoring || input.cadence !== undefined || input.schedule_timezone !== undefined
      || timezone !== existing?.trigger?.schedule_timezone || (input.is_enabled === true && !existing.is_enabled)
    // Notification/text controls must not erase a due slot before the dispatcher claims it.
    let next = deleted ? null : !scheduleChanged && existing?.trigger?.next_run_at
      ? new Date(existing.trigger.next_run_at) : nextRoutineRun(cadence, now, timezone, profile)
    const origin = input.origin === undefined ? existing?.origin ?? null : input.origin
    if (input.next_run_at !== undefined) {
      if (!existing || !origin || deleted) throw new OperationError('Ein abweichender Termin ist nur bei einer bestehenden Testroutine möglich.', 'INVALID_TEST_SCHEDULE', 400)
      const requested = new Date(input.next_run_at)
      if (!Number.isFinite(requested.getTime())) throw new OperationError('Der Termin ist ungültig.', 'INVALID_TEST_SCHEDULE', 400)
      next = requested
    }
    if (input.preparation !== undefined && input.prepare_before_minutes !== undefined) {
      throw new OperationError('Bitte lege die Vorbereitung nur einmal fest.', 'INVALID_PREPARATION', 400)
    }
    const preparation: RoutinePreparation | undefined = input.preparation ?? (
      input.prepare_before_minutes === undefined ? undefined : input.prepare_before_minutes === null
        ? { kind: 'off' } : { kind: 'minutes', minutes: input.prepare_before_minutes }
    )
    if (preparation?.kind === 'previous_evening' && !/^([01]\d|2[0-3]):[0-5]\d$/u.test(preparation.time)) {
      throw new OperationError('Bitte wähle eine gültige Uhrzeit für die Vorbereitung.', 'INVALID_PREPARATION', 400)
    }
    if (preparation?.kind === 'minutes' && (!Number.isSafeInteger(preparation.minutes) || preparation.minutes < 0)) {
      throw new OperationError('Bitte wähle eine gültige Vorbereitungszeit.', 'INVALID_PREPARATION', 400)
    }
    const prepareBeforeMinutes = preparation === undefined ? existing?.trigger?.prepare_before_minutes ?? null
      : preparation.kind === 'minutes' ? preparation.minutes : null
    const testActor = input.test_actor || metadata.test_actor
    if (origin && (typeof testActor !== 'string' || !/^lane:[a-z0-9][a-z0-9_-]{0,47}$/u.test(testActor))) {
      throw new OperationError('Für diesen Testlauf fehlt die zuständige Lane.', 'INVALID_TEST_ACTOR', 400)
    }
    const graph: WorkflowGraph = stored?.graph || { nodes: [
      { id: 'routine_schedule', type: 'trigger.schedule', label: 'Zeitplan', data: {} },
    ], edges: [] }
    const trigger = graph.nodes.find(node => node.type === 'trigger.schedule')
    if (!trigger) throw new OperationError('Der Zeitplan dieser Routine fehlt.', 'INVALID_ROUTINE', 400)
    // A routine saved before its text could run gets the executable node here, never in bulk.
    graph.nodes = graph.nodes.filter(node => node.id !== 'routine_schedule_only')
    graph.edges = graph.edges.filter(edge => edge.target !== 'routine_schedule_only')
    const agentRun = graph.nodes.find(node => node.type === 'agent.run')
    if (agentRun) {
      agentRun.data = { ...object(agentRun.data), text, holder_agent_id: holderAgentId }
    } else {
      graph.nodes.push(
        { id: 'routine_agent_run', type: 'agent.run', label: 'Run routine text', data: { text, holder_agent_id: holderAgentId } },
        { id: 'routine_stop', type: 'stop', label: 'Stop', data: {} },
      )
      graph.edges.push(
        { id: 'routine_schedule_to_agent_run', source: trigger.id, target: 'routine_agent_run' },
        { id: 'routine_agent_run_to_stop', source: 'routine_agent_run', target: 'routine_stop' },
      )
    }
    trigger.data = { ...object(trigger.data), cadence, schedule_cron: scheduleCron(cadence), schedule_timezone: timezone }
    graph.metadata = {
      ...metadata, ...(options.standardRoutineKey ? { standard_routine_key: options.standardRoutineKey } : {}), routine: true, routine_text: text, routine_timezone_source: timezoneSource,
      ...(testActor ? { test_actor: testActor } : {}),
      ...(preparation ? { routine_preparation: preparation } : {}),
      ...routineTrashMetadata(metadata, deleted, deleting, existing?.is_enabled === true, now),
      routine_execution_stage: 'agent_run',
    }

    // Validate with the Builder's own registry before creating even a disabled database row.
    const [nodeDefinitions, tools] = await Promise.all([
      builder.getNodeRegistry(tenantId),
      db.selectFrom('tool_catalog').select(['tool_key', 'risk_level']).where('status', '=', 'active').execute(),
    ])
    compileWorkflowGraph(id, graph, { nodeDefinitions, tools })
    if (!existing) {
      await db.insertInto('automation').values({
        id, tenant_id: tenantId, name, description: text, is_enabled: false,
        dry_run_only: true, enable_writes: false, holder_agent_id: holderAgentId,
        signoff_user_id: signoffUserId, report_failures: input.report_failures ?? true,
        origin, created_by: userId, updated_by: userId, created_at: now, updated_at: now,
      }).execute()
    }
    try {
      const saved = await builder.saveGraph({
        tenantId, userId, automationId: id, graph, expectedGraphVersion: stored?.graph_version ?? null,
        ...settings, routineDeleteRequest: deletionDecision,
      })
      await builder.compileGraph({ tenantId, automationId: id, userId, expectedGraphVersion: saved.graph_version })
      const persistSchedule = async (trx: Kysely<Database>) => {
        await trx.updateTable('automation').set({ name, description: text,
          holder_agent_id: holderAgentId, signoff_user_id: signoffUserId,
          report_failures: input.report_failures ?? existing?.report_failures ?? true,
          origin, updated_by: userId, updated_at: now,
        }).where('id', '=', id).where('tenant_id', '=', tenantId).execute()
        const triggerFields = {
          trigger_type: 'schedule' as const, schedule_cron: scheduleCron(cadence), schedule_timezone: timezone,
          cadence, next_run_at: next,
          prepare_before_minutes: prepareBeforeMinutes,
          overlap_policy: input.overlap_policy ?? existing?.trigger?.overlap_policy ?? 'zusammengeführt',
          misfire_policy: input.misfire_policy ?? existing?.trigger?.misfire_policy ?? 'auto',
        }
        if (existing?.trigger) {
          await trx.updateTable('automation_trigger').set(triggerFields).where('id', '=', existing.trigger.id).where('automation_id', '=', id).execute()
        } else {
          await trx.insertInto('automation_trigger').values({ id: randomUUID(), automation_id: id,
            ...triggerFields, event_key: null, source_provider: null, created_at: now,
          }).execute()
        }
      }
      if (db.isTransaction) await persistSchedule(db)
      else await db.transaction().execute(persistSchedule)
      await builder.publish({ tenantId, automationId: id, userId, is_enabled: enabled })
      if (deletionDecision) {
        await new NotificationService(db).resolveRoutineDeletionRequest({
          tenantId, userId, routineId: id, requestId: deletionDecision.id,
        })
      }
    } catch (error) {
      if (!existing && !executor) {
        // Only this request's fresh, still-disabled row is removed. Owned graph rows cascade.
        await db.deleteFrom('automation').where('id', '=', id).where('tenant_id', '=', tenantId).where('is_enabled', '=', false).execute()
      }
      throw error
    }
    return automations.getById(tenantId, id, userId)
  }

  async ensureStandardRoutines(tenantId: string, userId: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      // Serialize concurrent list requests for this user, including the initial creation.
      await sql`select pg_advisory_xact_lock(hashtextextended(${`standard-routines:${tenantId}:${userId}`}, 0))`.execute(trx)
      const existing = await sql<{ key: string }>`
        select g.graph_json->'metadata'->>'standard_routine_key' as key
        from automation a join automation_graph g on g.automation_id = a.id
        where a.tenant_id = ${tenantId}::uuid and a.created_by = ${userId}::uuid
          and g.graph_json->'metadata' ? 'standard_routine_key'
      `.execute(trx)
      const keys = new Set(existing.rows.map(row => row.key))
      const profile = await new AutomationService(trx).routineProfile(tenantId, userId)
      const language = profile.language?.toLowerCase().startsWith('en') ? 'en' : 'de'
      for (const routine of standardRoutines) {
        if (keys.has(routine.key)) continue
        await this.save(tenantId, userId, {
          ...routine.translations[language], cadence: routine.cadence,
          signoff_user_id: userId, is_enabled: false,
        }, undefined, trx, { standardRoutineKey: routine.key })
      }
    })
  }

  async regions(tenantId: string, userId: string) {
    const profile = await automationService.routineProfile(tenantId, userId)
    return { countries: holidayRegions(profile.language || 'de') }
  }

  async preview(tenantId: string, userId: string, requestedRegions?: string[]) {
    const profile = await automationService.routineProfile(tenantId, userId)
    const timezone = profile.timezone || 'Europe/Vienna'
    const regions = requestedRegions ?? regionsForProfile(profile)
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())
    const from = ['year', 'month', 'day'].map(key => parts.find(part => part.type === key)?.value).join('-')
    // Several regions can name the same date differently. The preview promises five days,
    // so combine the names and origins before choosing its first five calendar dates.
    const days = new Map<string, { names: Set<string>; regions: Set<string> }>()
    const collect = (holidays: ReturnType<typeof holidaysFor>) => {
      for (const holiday of holidays) {
        const day = days.get(holiday.date) || { names: new Set<string>(), regions: new Set<string>() }
        day.names.add(holiday.name)
        for (const region of holiday.regions) day.regions.add(region)
        days.set(holiday.date, day)
      }
    }
    collect(holidaysFor(regions, from, `${Number(from.slice(0, 4)) + 1}-12-31`, profile.language || 'de'))
    // Countries without public holidays retain an explicit empty preview.
    if (days.size && days.size < 5) {
      let year = Number(from.slice(0, 4)) + 2
      while (days.size < 5) {
        const more = holidaysFor(regions, `${year}-01-01`, `${year}-12-31`, profile.language || 'de')
        if (!more.length) break
        collect(more)
        year += 1
      }
    }
    const holidays = [...days.entries()].sort(([left], [right]) => left.localeCompare(right))
      .slice(0, 5).map(([date, day]) => ({ date, name: [...day.names].join(' / '), regions: [...day.regions] }))
    return { regions, timezone, derived_from_timezone: requestedRegions === undefined && profile.holidays === undefined, holidays }

  }
}

export const routineService = new RoutineService()
