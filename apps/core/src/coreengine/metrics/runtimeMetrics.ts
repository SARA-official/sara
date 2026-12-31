import { getDatabase } from '../../config/database'
import { sql } from 'kysely'

export const CORE_RUNTIME_METRIC_KEYS = [
  'anchor_hit_rate',
  'not_found_rate',
  'schema_reject_rate',
  'replay_drift_failures',
  'wrong_entity_incidents',
] as const

export type CoreRuntimeMetricKey = (typeof CORE_RUNTIME_METRIC_KEYS)[number]

function dayKey(date = new Date()): string {
  return date.toISOString().slice(0, 10)
}

export async function incrementCoreRuntimeMetric(input: {
  tenantId: string
  key: CoreRuntimeMetricKey
  value?: number
}): Promise<void> {
  const metricValue = Number.isFinite(input.value) ? Number(input.value) : 1
  const db = getDatabase()

  await db
    .insertInto('telemetry_daily')
    .values({
      tenant_id: input.tenantId,
      day: dayKey(),
      metric_key: `coreengine.${input.key}`,
      metric_value: metricValue,
    })
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'day', 'metric_key']).doUpdateSet({
        metric_value: sql`telemetry_daily.metric_value + ${metricValue}`,
      })
    )
    .execute()
}

export async function getCoreRuntimeMetrics(input: { tenantId: string; days?: number }) {
  const days = Math.max(1, Math.min(90, Math.trunc(input.days ?? 30)))
  const start = new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)

  const rows = await getDatabase()
    .selectFrom('telemetry_daily')
    .select(['day', 'metric_key', 'metric_value'])
    .where('tenant_id', '=', input.tenantId)
    .where('day', '>=', start)
    .where(
      'metric_key',
      'in',
      CORE_RUNTIME_METRIC_KEYS.map((key) => `coreengine.${key}`)
    )
    .orderBy('day', 'asc')
    .execute()

  return rows
}
