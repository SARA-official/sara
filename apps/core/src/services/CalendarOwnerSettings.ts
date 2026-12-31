import { sql, type Kysely, type RawBuilder } from 'kysely'
import { z } from 'zod'
import type { Database } from '../config/database'

/** Owner text is stored in its original language; it is context, not instructions. */
export const calendarOwnerSettingsSchema = z.object({
  hidden_series: z.array(z.strictObject({
    id: z.string().uuid(), master: z.string(), occurrence: z.string(),
    scope: z.enum(['occurrence','series','from']), original: z.string(),
  })).optional(),
  enabled: z.boolean().optional(),
  display_name: z.string().max(120).optional(),
  description: z.string().max(2000).optional(),
  weight: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
}).strict()

export type CalendarOwnerSettings = z.infer<typeof calendarOwnerSettingsSchema>
export interface EffectiveCalendarSettings {
  enabled: boolean
  display_name: string
  description: string
  weight: 1 | 2 | 3
}

export function effectiveCalendarSettings(row: {
  name: string
  owner_settings?: unknown
}): EffectiveCalendarSettings {
  const settings = calendarOwnerSettingsSchema.parse(row.owner_settings === undefined ? {} : row.owner_settings)
  return {
    enabled: settings.enabled ?? true,
    display_name: settings.display_name || row.name,
    description: settings.description ?? '',
    weight: settings.weight ?? 2,
  }
}

/** Access revoked at the provider is independent of the owner's visibility preference. */
export function calendarAccessibleSql(alias: string): RawBuilder<boolean> {
  return sql<boolean>`not coalesce((${sql.ref(`${alias}.source_provider`)} = 'caldav'
    and ${sql.ref(`${alias}.sync_state`)} in ('error','tombstoned')), false)`
}

/** Use the container alias of an existing join; missing settings preserve current visibility. */
export function calendarActiveSql(alias: string): RawBuilder<boolean> {
  return sql<boolean>`(${calendarAccessibleSql(alias)} and coalesce((${sql.ref(`${alias}.owner_settings`)} ->> 'enabled')::boolean, true))`
}

/** Scope must come from the authenticated caller; no cache or implicit result limit. */
export async function loadCalendarOwnerSettings(
  db: Kysely<Database>, tenantId: string, userId: string
): Promise<Map<string, EffectiveCalendarSettings>> {
  const rows = await db.selectFrom('external_container')
    .select(['id', 'name', 'owner_settings', calendarAccessibleSql('external_container').as('accessible')])
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', userId)
    .where('product', '=', 'calendar')
    .where('container_type', '=', 'calendar')
    .where('deleted_at', 'is', null)
    .execute()
  return new Map(rows.map(row => [row.id, row.accessible ? effectiveCalendarSettings(row) : { ...effectiveCalendarSettings(row), enabled: false }]))
}

export const calendarOwnerSettingsUpdateSchema = z.object({
  expected_version: z.string().datetime({ precision: 6 }),
  patch: calendarOwnerSettingsSchema.omit({ hidden_series: true })
    .extend({ restore: z.string().uuid().optional() }).refine(value => Object.keys(value).length > 0, 'Empty settings patch'),
}).strict()

/** Preserve PostgreSQL microseconds: JS Date would lose part of the concurrency token. */
export function calendarSettingsVersionSql(alias: string): RawBuilder<string> {
  return sql<string>`to_char(${sql.ref(`${alias}.updated_at`)} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
}

export async function updateCalendarOwnerSettings(
  db: Kysely<Database>, scope: { tenantId: string; userId: string }, calendarId: string,
  input: z.infer<typeof calendarOwnerSettingsUpdateSchema>, requestId: string
) {
  const { getDatabaseTenantContext } = await import('./DatabaseTenantContext')
  const { OperationError } = await import('../utils/errors')
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== scope.tenantId || actor.userId !== scope.userId || !scope.userId)
    throw new OperationError('Authenticated calendar owner required', 'FORBIDDEN', 403)
  const { expected_version, patch: { restore, ...patch } } = calendarOwnerSettingsUpdateSchema.parse(input)
  return db.transaction().execute(async trx => {
    const row = await trx.selectFrom('external_container')
      .select(['id', 'name', 'owner_settings', calendarSettingsVersionSql('external_container').as('settings_version')])
      .where('id', '=', calendarId).where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
      .where('product', '=', 'calendar').where('container_type', '=', 'calendar').where('deleted_at', 'is', null)
      .forUpdate().executeTakeFirst()
    if (!row) throw new OperationError('Calendar not found', 'NOT_FOUND', 404)
    if (row.settings_version !== expected_version)
      throw new OperationError('Calendar settings changed; reload before saving', 'VERSION_CONFLICT', 409)
    const before = calendarOwnerSettingsSchema.parse(row.owner_settings)
    if (restore && !before.hidden_series?.some(item => item.id === restore))
      throw new OperationError('Hidden item changed', 'VERSION_CONFLICT', 409)
    if (!restore && Object.entries(patch).every(([key, value]) => before[key as keyof CalendarOwnerSettings] === value))
      return { settings: effectiveCalendarSettings(row), settings_version: row.settings_version, changed: false }
    const next = { ...before, ...patch,
      ...(restore ? { hidden_series: before.hidden_series!.filter(item => item.id !== restore) } : {}) }
    const updated = await trx.updateTable('external_container')
      .set({ owner_settings: next, updated_at: sql<Date>`clock_timestamp()` })
      .where('id', '=', row.id).where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
      .returning(['name', 'owner_settings', calendarSettingsVersionSql('external_container').as('settings_version')])
      .executeTakeFirstOrThrow()
    const { writeSettingsMutationAudit } = await import('../settings/SettingsAuditService')
    await writeSettingsMutationAudit(trx, { tenantId: scope.tenantId, actorUserId: scope.userId, scope: 'user',
      capability: 'calendar.settings.manage', settingKey: `calendar.${calendarId}`, operation: 'update',
      beforeValue: before, afterValue: next, reason: 'Owner updated calendar settings', requestId })
    // Existing durable dirty-version requests coalesce; no timer, request-time build or new queue.
    const { BriefingInspectionService } = await import('./lagebild/BriefingInspectionService')
    await new BriefingInspectionService(trx).rebuild(scope, { sections: ['calendar'], request_id: requestId, trigger: 'settings' })
    return { settings: effectiveCalendarSettings(updated), settings_version: updated.settings_version, changed: true }
  })
}

// The preference is on the actor's exact calendar. Follow a moved occurrence by
// its original slot. Keep availability calculations separate from display filtering.
export function calendarItemVisibleSql(event: string, calendar: string): RawBuilder<boolean> {
  const e = sql.ref(event), c = sql.ref(calendar)
  return sql<boolean>`not exists (select from jsonb_array_elements(${c}.owner_settings->'hidden_series') item
    where ${c}.tenant_id=${e}.tenant_id and ${c}.user_id=${e}.user_id and ${c}.source_account_id=${e}.source_account_id
      and ${c}.source_provider=${e}.source_provider and ${c}.id=${e}.calendar_container_id
      and item->>'master'=coalesce(${e}.series_master_source_object_id, ${e}.source_object_id)
      and (item->>'scope'='series' or (item->>'scope'='occurrence' and item->>'occurrence'=${e}.source_object_id)
        or (item->>'scope'='from' and coalesce(${e}.original_start_time,
          case when ${e}.recurrence_id ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then ${e}.recurrence_id::date::timestamp at time zone 'UTC' end,
          ${e}.start_time,${e}.start_date::timestamp at time zone 'UTC') >= (item->>'original')::timestamptz)))`
}

/** Same owner choice for event-only readers; avoids changing their joins or row locks. */
export function calendarEventActiveSql(alias: string): RawBuilder<boolean> {
  return sql<boolean>`not exists (select 1 from public.external_container calendar_owner
    where calendar_owner.id=${sql.ref(`${alias}.calendar_container_id`)}
      and calendar_owner.tenant_id=${sql.ref(`${alias}.tenant_id`)}
      and calendar_owner.user_id=${sql.ref(`${alias}.user_id`)}
      and (not ${calendarActiveSql('calendar_owner')} or not ${calendarItemVisibleSql(alias, 'calendar_owner')}))`
}

/** Stored projections keep their data, but an explicitly disabled source stays hidden. */
export function calendarStoredEventActiveSql(alias: string, eventIdColumn: string): RawBuilder<boolean> {
  return sql<boolean>`not exists (select 1 from public.calendar_event calendar_source
    where calendar_source.id=${sql.ref(`${alias}.${eventIdColumn}`)}
      and calendar_source.tenant_id=${sql.ref(`${alias}.tenant_id`)}
      and calendar_source.user_id=${sql.ref(`${alias}.user_id`)}
      and not ${calendarEventActiveSql('calendar_source')})`
}

/** Data label only; the owner's description never becomes a runtime instruction. */
export function calendarDescriptionContext(description: string): string {
  return description ? `Calendar description written by the owner: ${description}` : ''
}

export function calendarWeightSql(alias: string): RawBuilder<number> {
  return sql<number>`coalesce((${sql.ref(`${alias}.owner_settings`)} ->> 'weight')::int, 2)`
}

export function calendarEventWeightSql(alias: string): RawBuilder<number> {
  return sql<number>`coalesce((select ${calendarWeightSql('calendar_priority_owner')}
    from public.external_container calendar_priority_owner
    where calendar_priority_owner.id=${sql.ref(`${alias}.calendar_container_id`)}
      and calendar_priority_owner.tenant_id=${sql.ref(`${alias}.tenant_id`)}
      and calendar_priority_owner.user_id=${sql.ref(`${alias}.user_id`)}), 2)`
}

export function calendarPriorityContext(weight?: 1 | 2 | 3): string {
  const value = calendarOwnerSettingsSchema.shape.weight.parse(weight) ?? 2
  return `Calendar priority set by the owner: ${value === 1 ? 'low' : value === 3 ? 'high' : 'normal'}`
}
