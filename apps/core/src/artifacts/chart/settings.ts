/** Chart defaults use existing tenant settings ownership and audited user-setting transactions. */
import { sql } from 'kysely'
import { getDatabase } from '../../config/database'
import { TenantSettingsService } from '../../services/TenantSettingsService'
import { writeSettingsMutationAudit } from '../../settings/SettingsAuditService'
import { CHART_EXPORT_SETTINGS_KEY, SYSTEM_CHART_EXPORT_DEFAULTS, chartExportPatchSchema, mergeChartExportOptions, mergeChartExportPatch, type ChartExportPatch } from './exportOptions'

function storedPatch(value: unknown): ChartExportPatch | null {
  if (value === null || value === undefined) return null
  const parsed = chartExportPatchSchema.safeParse(value)
  if (!parsed.success) throw new Error('Stored chart export defaults are invalid.')
  return Object.keys(parsed.data).length ? parsed.data : null
}
export async function readChartExportSettings(tenantId: string, userId: string) {
  const db = getDatabase()
  const settings = new TenantSettingsService(db)
  const [workspaceValue, userRow] = await Promise.all([
    settings.getSetting(tenantId, CHART_EXPORT_SETTINGS_KEY),
    db.selectFrom('user_settings').select('value').where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('key', '=', CHART_EXPORT_SETTINGS_KEY).executeTakeFirst(),
  ])
  const workspace = storedPatch(workspaceValue), user = storedPatch(userRow?.value)
  return { system: SYSTEM_CHART_EXPORT_DEFAULTS, workspace, user, effective: mergeChartExportOptions(SYSTEM_CHART_EXPORT_DEFAULTS, workspace, user) }
}
export async function updateChartExportSettings(input: { tenantId: string; userId: string; scope: 'workspace' | 'user'; patch: ChartExportPatch | null; requestId?: string }) {
  const db = getDatabase()
  if (input.scope === 'workspace') {
    const settings = new TenantSettingsService(db)
    const current = await settings.getSettingRecord(input.tenantId, CHART_EXPORT_SETTINGS_KEY)
    // The canonical generic service represents inheritance by an empty configured document.
    const value = input.patch === null ? {} : mergeChartExportPatch(storedPatch(current?.value), input.patch)
    await settings.upsertSetting({ tenantId: input.tenantId, key: CHART_EXPORT_SETTINGS_KEY, value, actorId: input.userId, expectedRevision: current?.revision ?? 0, reason: input.patch === null ? 'chart_export_defaults_clear' : 'chart_export_defaults_update', requestId: input.requestId })
  } else {
    await db.transaction().execute(async transaction => {
      // Same lock/read/merge/write pattern as the existing user settings mutation owner; first
      // writes and partial updates cannot lose another concurrently configured include field.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`chart-export-setting:${input.tenantId}:${input.userId}`}, 0))`.execute(transaction)
      const current = await transaction.selectFrom('user_settings').select(['id', 'value']).where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId).where('key', '=', CHART_EXPORT_SETTINGS_KEY).forUpdate().executeTakeFirst()
      const value = input.patch === null ? null : mergeChartExportPatch(storedPatch(current?.value), input.patch)
      if (value === null) {
        await transaction.deleteFrom('user_settings').where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId).where('key', '=', CHART_EXPORT_SETTINGS_KEY).execute()
      } else if (current) {
        await transaction.updateTable('user_settings').set({ value, updated_at: new Date() }).where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId).where('id', '=', current.id).execute()
      } else {
        await transaction.insertInto('user_settings').values({ tenant_id: input.tenantId, user_id: input.userId, key: CHART_EXPORT_SETTINGS_KEY, value, is_encrypted: false }).execute()
      }
      await writeSettingsMutationAudit(transaction, { tenantId: input.tenantId, actorUserId: input.userId, scope: 'user', capability: 'workspace.settings.self', settingKey: CHART_EXPORT_SETTINGS_KEY, operation: value === null ? 'delete' : current ? 'update' : 'create', beforeValue: current?.value, afterValue: value, reason: 'chart_export_defaults_update', requestId: input.requestId })
    })
  }
  return readChartExportSettings(input.tenantId, input.userId)
}
