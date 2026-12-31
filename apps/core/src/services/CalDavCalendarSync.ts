import { ownCalendarAddress, type CalDavEvent } from './calendarRecurrence'
import { withOccurrences, PAGE_SIZE } from './calendarOccurrenceStore'
export { prepareTimeZones, type CalDavEvent } from './calendarRecurrence'
import { getDatabase } from '../config/database'
import { effectiveCalendarSettings } from './CalendarOwnerSettings'
import { CALENDAR_SYNC_FORWARD_MONTHS } from './IntegrationSyncProfileService'
import { calendarDay } from './externalSyncChanges'
import { CalDavClient, CalDavError, type CalDavObject } from './CalDavClient'
import { integrationAccountService, type IntegrationAccountRecord, type SyncItemBatch } from './IntegrationAccountService'

interface CalendarWindow {
  calendar_id: string
  window_start: string
  window_end: string
  complete: boolean
  fetched: number
  delta_changed: number
  delta_deleted: number
  duration_ms: number
  enabled?: boolean
}

export interface CalDavSyncResult {
  success: boolean
  synced_count: number
  created: number
  updated: number
  deleted: number
  skipped: number
  fetched: number
  errors: string[]
  code?: string
  windows: CalendarWindow[]
}

interface CalDavSyncHooks {
  ensureContainer(input: { sourceContainerId: string; name: string; attributes?: Record<string, unknown> }): Promise<string>
  upsertEvent(containerId: string, event: CalDavEvent, syncItems: SyncItemBatch): Promise<'created' | 'updated' | 'unchanged'>
  tombstone(containerId: string, sourceObjectId: string, expectedWindowRow: any, syncItems: SyncItemBatch): Promise<number>
}

const safeCode = (error: unknown): string => error instanceof CalDavError ? error.code : 'CALDAV_CALENDAR_SYNC_FAILED'
const record = (value: unknown): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}
const valueText = (value: unknown): string | null => typeof value === 'string' && value.length ? value : null
function timestamp(value: unknown): number {
  const number = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : NaN
  if (!Number.isFinite(number)) throw new CalDavError('CALDAV_STORED_TIME_INVALID')
  return number
}

/** The canonical sync owns storage operations; this adapter owns complete provider evidence. */
export class CalDavCalendarSync {
  private readonly db = getDatabase()
  constructor(private readonly hooks: CalDavSyncHooks) {}

  async sync(input: { tenantId: string; userId: string; account: IntegrationAccountRecord;
    syncRunId: string; client: CalDavClient }): Promise<CalDavSyncResult> {
    const { tenantId, userId, account, syncRunId, client } = input
    if (account.tenant_id !== tenantId || account.user_id !== userId || account.provider !== 'caldav') {
      throw new CalDavError('CALDAV_ACCOUNT_SCOPE_INVALID')
    }
    const result: CalDavSyncResult = { success: true, synced_count: 0, created: 0, updated: 0, deleted: 0,
      skipped: 0, fetched: 0, errors: [], windows: [] }
    const start = new Date()
    const apple = !account.provider_account_id.startsWith('dav:')
    const end = new Date(start)
    end.setMonth(end.getMonth() + CALENDAR_SYNC_FORWARD_MONTHS)
    const accessState = async (state: 'error' | 'active', url?: string) => {
      await this.db.updateTable('external_container').set({ sync_state: state, updated_at: new Date() })
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('source_provider', '=', 'caldav')
        .where('source_account_id', '=', account.id).where('product', '=', 'calendar')
        .where('container_type', '=', 'calendar').where('deleted_at', 'is', null)
        .where('sync_state', '!=', state).$if(!!url, q => q.where('source_container_id', '=', url!)).execute()
    }
    const calendars = await client.discoverCalendars().catch(async error => {
      if (error instanceof CalDavError && error.code === 'CALDAV_AUTH_FAILED') await accessState('error')
      throw error
    })
    const calendarUrls = new Set(calendars.map(calendar => calendar.url))
    if (calendarUrls.size !== calendars.length) throw new CalDavError('CALDAV_CALENDAR_IDENTITY_DUPLICATE')
    const previous = record(account.delta_cursor?.calendar)
    const next: Record<string, unknown> = {}
    const syncItems = integrationAccountService.createSyncItemBatch(syncRunId)
    for (const calendar of calendars) {
      const began = Date.now()
      try {
        const containerId = await this.hooks.ensureContainer({ sourceContainerId: calendar.url, name: calendar.displayName,
          attributes: { canCreate: calendar.canCreate === true, canEdit: calendar.canEdit === true, canDelete: calendar.canDelete === true,
            canSchedule: calendar.canSchedule === true, owner: calendar.owner === true } })
        const container = await this.db.selectFrom('external_container').select(['name', 'owner_settings'])
          .where('id', '=', containerId).where('tenant_id', '=', tenantId).where('user_id', '=', userId)
          .where('source_account_id', '=', account.id).where('source_provider', '=', 'caldav').executeTakeFirstOrThrow()
        if (!effectiveCalendarSettings(container).enabled) {
          next[calendar.url] = previous[calendar.url] || {}
          result.windows.push({ calendar_id: calendar.url, window_start: start.toISOString(), window_end: end.toISOString(),
            complete: true, enabled: false, fetched: 0, delta_changed: 0, delta_deleted: 0, duration_ms: Date.now() - began })
          continue
        }
        const snapshotStarted = new Date()
        const cursor = record(previous[calendar.url])
        const validWindow = typeof cursor.window_start === 'string' && typeof cursor.window_end === 'string' &&
          Date.parse(cursor.window_start) < Date.parse(cursor.window_end)
        // Apple accounts once held a 14-day window only; without `full` they are read completely once.
        const oldToken = validWindow && cursor.inventory === true && (!apple || cursor.full === true) &&
          cursor.timeZone === (calendar.timeZone ?? null)
          ? valueText(cursor.sync_token) : null
        let delta: Awaited<ReturnType<CalDavClient['syncCalendar']>> | undefined
        if (oldToken) {
          try {
            delta = await client.syncCalendar(calendar.url, oldToken)
          } catch (error) {
            if (!(error instanceof CalDavError) || !['CALDAV_SYNC_TOKEN_INVALID', 'CALDAV_SYNC_UNSUPPORTED'].includes(error.code)) throw error
          }
        }
        const syncToken = delta?.syncToken ?? calendar.syncToken
        const deletedUrls = delta?.deletedUrls ?? []
        const changed = delta?.objects.length ?? 0
        // A rolling projection needs new occurrences of unchanged series as well as changed objects.
        // On first use, token expiry and non-sync servers query the entire VEVENT inventory.
        const lastEnd = delta && cursor.window_end ? new Date(timestamp(cursor.window_end)) : null
        const listed = !lastEnd ? await client.queryCalendar(calendar.url)
          : lastEnd < end ? await client.queryCalendar(calendar.url, lastEnd, end) : []
        const resources = new Map<string, CalDavObject>()
        for (const object of listed) {
          if (resources.has(object.url)) throw new CalDavError('CALDAV_OBJECT_IDENTITY_DUPLICATE')
          resources.set(object.url, object)
        }
        for (const object of delta?.objects ?? []) {
          const later = resources.get(object.url)
          if (later && later.etag !== object.etag) throw new CalDavError('CALDAV_RECONCILIATION_CONFLICT')
          resources.set(object.url, object)
        }
        if (deletedUrls.some(url => resources.has(url))) throw new CalDavError('CALDAV_RECONCILIATION_CONFLICT')
        await withOccurrences(async store => {
          let history = new Date(start)
          for (const object of resources.values()) {
            history = await store.call('project', object, calendar, history, end,
              !apple && !calendar.addresses?.includes(account.account_email?.toLowerCase() || '') ? null
                : ownCalendarAddress(account.account_email, calendar.addresses, object.data),
              'history')
          }
          const fetched = await store.call('count')
          // A complete, empty collection delta and empty range extension cannot
          // invalidate earlier members.
          const unchanged = delta && lastEnd &&
            !resources.size && !deletedUrls.length
          const stored = this.db.selectFrom('calendar_event')
            .select(['id', 'source_object_id', 'series_master_source_object_id', 'start_date', 'end_date', 'start_time',
              'end_time', 'is_all_day', 'updated_at', 'ical_uid', 'recurrence_id'])
            .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('source_provider', '=', 'caldav')
            .where('source_account_id', '=', account.id).where('calendar_container_id', '=', containerId)
            .where('deleted_at', 'is', null).orderBy('id').limit(PAGE_SIZE)
          type Stored = Awaited<ReturnType<typeof stored.execute>>[number]
          const removedResources = new Set(deletedUrls)
          const covered = (row: Stored) => {
            if (!row.source_object_id.includes('#')) return false
            const url = row.source_object_id.split('#')[0]!
            if (removedResources.has(url)) return true
            if (!delta && !resources.has(url)) return true
            return resources.has(url) && (row.is_all_day
              ? String(calendarDay(row.start_date)) < end.toISOString().slice(0, 10)
              : timestamp(row.start_time) < end.getTime())
          }
          // Prove absence and check every rename before making the first change.
          let after: string | undefined
          while (!unchanged) {
            const rows: Stored[] = await (after ? stored.where('id', '>', after) : stored).execute()
            if (!rows.length) break
            after = rows[rows.length - 1]!.id
            const present = await store.call('present', rows.map(row => row.source_object_id))
            const absent: Stored[] = []
            for (const [index, row] of rows.entries()) {
              if (present[index] || !covered(row)) continue
              if (timestamp(row.updated_at) > snapshotStarted.getTime()) throw new CalDavError('CALDAV_RECONCILIATION_CONFLICT')
              const event = await store.call('move', row.ical_uid, row.recurrence_id)
              if (event) await store.call('record', 'rename', [{ row, event }])
              else absent.push(row)
            }
            if (absent.length) await store.call('record', 'absent', absent)
          }
          const current = await this.db.selectFrom('external_container as c')
            .innerJoin('integration_account as a', join => join.onRef('a.id','=','c.source_account_id')
              .onRef('a.tenant_id','=','c.tenant_id').onRef('a.user_id','=','c.user_id'))
            .select(['c.name','c.owner_settings','a.enabled_products'])
            .where('c.id', '=', containerId).where('c.tenant_id', '=', tenantId).where('c.user_id', '=', userId)
            .where('c.source_account_id', '=', account.id).where('c.source_provider', '=', 'caldav')
            .where('c.source_container_id', '=', calendar.url).where('c.deleted_at', 'is', null)
            .where('a.provider', '=', 'caldav').where('a.status', '=', 'active').where('a.deleted_at', 'is', null)
            .where('a.provider_account_id','=',account.provider_account_id).executeTakeFirst()
          if (!current || !record(current.enabled_products).calendar || !effectiveCalendarSettings(current).enabled)
            throw new CalDavError('CALDAV_RECONCILIATION_CONFLICT')
          // A resource rename keeps the event primary key and all of its local links.
          type Rename = { row: Stored; event: { id: string; master: string | null } }
          for await (const { row, event } of store.records<Rename>('rename')) {
            const renamed = await this.db.updateTable('calendar_event')
              .set({ source_object_id: event.id, series_master_source_object_id: event.master })
              .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('source_provider', '=', 'caldav')
              .where('source_account_id', '=', account.id).where('calendar_container_id', '=', containerId)
              .where('id', '=', row.id).where('deleted_at', 'is', null).where('updated_at', '=', row.updated_at)
              .returning('id').executeTakeFirst()
            if (!renamed) throw new CalDavError('CALDAV_RECONCILIATION_CONFLICT')
          }
          // Parsing and complete absence evidence precede every mutation and checkpoint.
          for await (const page of store.pages()) {
            for (const event of page) {
              const action = await this.hooks.upsertEvent(containerId, event, syncItems)
              if (action === 'created') result.created += 1
              else if (action === 'updated') result.updated += 1
              else result.skipped += 1
            }
            await syncItems.flush()
          }
          let pendingDeletes = 0
          for await (const row of store.records<Stored>('absent')) {
            const deleted = await this.hooks.tombstone(containerId, row.source_object_id, row, syncItems)
            result.deleted += deleted
            if (++pendingDeletes === PAGE_SIZE) {
              await syncItems.flush()
              pendingDeletes = 0
            }
            if (!deleted) {
              const active = await this.db.selectFrom('calendar_event').select('id').where('id', '=', row.id)
                .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('source_provider', '=', 'caldav')
                .where('source_account_id', '=', account.id).where('calendar_container_id', '=', containerId)
                .where('deleted_at', 'is', null).executeTakeFirst()
              if (active) throw new CalDavError('CALDAV_RECONCILIATION_CONFLICT')
            }
          }
          await accessState('active', calendar.url)
          result.fetched += fetched
          if (delta && cursor.window_start && new Date(cursor.window_start) < history) history.setTime(Date.parse(cursor.window_start))
          next[calendar.url] = { inventory: true, ...(apple && { full: true }), timeZone: calendar.timeZone ?? null,
            sync_token: syncToken || null, window_start: history.toISOString(), window_end: end.toISOString() }
          result.windows.push({ calendar_id: calendar.url, window_start: history.toISOString(), window_end: end.toISOString(),
            complete: true, enabled: true, fetched, delta_changed: changed, delta_deleted: deletedUrls.length,
            duration_ms: Date.now() - began })
        })
      } catch (error) {
        const code = safeCode(error)
        result.success = false
        result.errors.push(code)
        result.code = code
        result.windows.push({ calendar_id: calendar.url, window_start: start.toISOString(), window_end: end.toISOString(),
          complete: false, fetched: 0, delta_changed: 0, delta_deleted: 0, duration_ms: Date.now() - began })
        syncItems.add('calendar', calendar.url, 'error', { code })
        if (code === 'CALDAV_AUTH_FAILED') {
          await accessState('error', error instanceof CalDavError && error.status === 403 ? calendar.url : undefined)
          if (error instanceof CalDavError && error.status === 401) break
        }
      } finally {
        await syncItems.flush()
      }
    }
    {
      // Discovery alone cannot distinguish a deleted collection from lost privileges.
      const containers = await this.db.selectFrom('external_container').select(['source_container_id'])
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('source_provider', '=', 'caldav')
        .where('source_account_id', '=', account.id).where('product', '=', 'calendar')
        .where('container_type', '=', 'calendar').where('deleted_at', 'is', null).execute()
      for (const container of containers) {
        if (calendarUrls.has(container.source_container_id)) continue
        result.success = false
        await accessState('error', container.source_container_id)
        result.code = 'CALDAV_COLLECTION_UNAVAILABLE'
        result.errors.push(result.code)
        syncItems.add('calendar', container.source_container_id, 'error', { code: result.code })
      }
      await syncItems.flush()
    }
    result.synced_count = result.created + result.updated + result.deleted
    if (result.success) await integrationAccountService.updateDeltaCursor(account, 'calendar', next, 'delta')
    return result
  }
}
