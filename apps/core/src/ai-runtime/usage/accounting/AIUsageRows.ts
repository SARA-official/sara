import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'

const DAY_MS = 24 * 60 * 60 * 1_000

/** How finely the sums are split in time. */
export type AIUsageGrain = 'hour' | 'day'

interface AttemptGroup {
  /** Start of the UTC hour or day. */
  at: string
  provider: string
  model: string
  workload: string
  /** The attempt was reserved against the separate test budget. */
  test_pot: boolean
}

/** Sums are text: exact at any size, also after JSON.parse. `null` means that no row had a value. */
export interface AIUsageAttemptLine extends AttemptGroup {
  attempts: number
  succeeded: number
  failed: number
  timed_out: number
  cancelled: number
  terminal_unknown: number
  terminal_known: number
  usage_known: number
  cost_known: number
  input: string | null
  cached_input: string | null
  cache_write_input: string | null
  output: string | null
  reasoning: string | null
  total: string | null
  audio_input: string | null
  audio_output: string | null
  item_count: string | null
  first_started_at: string
  control_plane: boolean
  /** Attempts that reported input and output tokens, and the tokens of only those. */
  counted: number
  counted_input: string | null
  counted_cached_input: string | null
  counted_output: string | null
  counted_reasoning: string | null
  counted_total: string | null
  /** Attempts whose every USD cost line has a price, and their cost. */
  usd_known: number
  usd: string | null
}

export interface AIUsageCostLine extends AttemptGroup {
  currency: string | null
  /** Attempts whose cost is known when only this currency is looked at. */
  cost_known: number
  estimated: string
  reported: string
  reconciled: string
  adjustment: string
  effective: string | null
  estimated_count: string
  reported_count: string
  reconciled_count: string
  adjustment_count: string
  unknown_count: string
}

export interface AIUsageReservationLine {
  provider: string
  model: string
  workload: string
  budget_key: string
  currency: string
  period_kind: 'day' | 'month'
  period_timezone: 'UTC'
  period_start: string
  period_end: string
  policy_version_id: string
  lifecycle_state: 'reserve' | 'settle' | 'release' | 'expire' | 'unknown-liability'
  liability_quality: 'known' | 'partial' | 'unknown'
  items: number
  liability: string | null
}

export interface AIUsagePart {
  tenantId: string
  from: number
  to: number
  attempts: AIUsageAttemptLine[]
  costs: AIUsageCostLine[]
  reservations: AIUsageReservationLine[]
}

/** UTC days inside [from, to), the first and the last one cut where the range starts and ends. */
function days(from: number, to: number): Array<{ from: number; to: number }> {
  const parts: Array<{ from: number; to: number }> = []
  for (let start = from; start < to; ) {
    const end = Math.min((Math.floor(start / DAY_MS) + 1) * DAY_MS, to)
    parts.push({ from: start, to: end })
    start = end
  }
  return parts
}

/**
 * The accounting rows of one report, summed per UTC hour or day, provider, model and workload.
 *
 * A whole closed day comes from `ai_usage_day_total`. The open day, a cut day, a day without a total
 * and a day with a row in `ai_usage_day_change` are computed from the accounting rows by
 * `ai_usage_rows_v1`, which also makes the totals. Every part is read once per report, so one
 * object belongs to one report and must not be kept.
 */
export class AIUsageRows {
  private readonly parts = new Map<string, Promise<AIUsagePart[]>>()

  constructor(private readonly db: Kysely<Database>) {}

  /** `tenantId` null reads every tenant the caller may see. */
  async read(tenantId: string | null, from: Date, to: Date, grain: AIUsageGrain = 'day'): Promise<AIUsagePart[]> {
    const wanted = days(from.getTime(), to.getTime()).map(part => ({ ...part, key: `${tenantId}|${grain}|${part.from}|${part.to}` }))
    const missing = wanted.filter(part => !this.parts.has(part.key))
    if (missing.length > 0) {
      const loaded = this.load(tenantId, missing, grain)
      for (const part of missing) {
        this.parts.set(part.key, loaded.then(rows => rows.filter(row => row.from === part.from && row.to === part.to)))
      }
    }
    return (await Promise.all(wanted.map(part => this.parts.get(part.key)!))).flat()
  }

  private async load(
    tenantId: string | null, parts: Array<{ from: number; to: number }>, grain: AIUsageGrain
  ): Promise<AIUsagePart[]> {
    const tenants = tenantId === null
      ? sql`SELECT id FROM public.tenant`
      : sql`SELECT ${tenantId}::uuid AS id`
    const result = await sql<{
      tenant_id: string
      part_from: Date
      part_to: Date
      attempts: AIUsageAttemptLine[]
      costs: AIUsageCostLine[]
      reservations: AIUsageReservationLine[]
    }>`
      WITH part AS MATERIALIZED (
        SELECT tenant.id AS tenant_id, part.part_from, part.part_to, total.tenant_id IS NOT NULL AS totalled,
          total.attempts, total.costs, total.reservations
        FROM (${tenants}) AS tenant
        CROSS JOIN unnest(${parts.map(part => new Date(part.from))}::timestamptz[],
          ${parts.map(part => new Date(part.to))}::timestamptz[]) AS part(part_from, part_to)
        LEFT JOIN public.ai_usage_day_total AS total ON total.tenant_id = tenant.id
          AND total.day = (part.part_from AT TIME ZONE 'UTC')::date
          AND total.grain = ${grain}
          AND part.part_to - part.part_from = INTERVAL '24 hours'
          AND NOT EXISTS (
            SELECT 1 FROM public.ai_usage_day_change AS change
            WHERE change.tenant_id = total.tenant_id AND change.day IN (total.day, '-infinity')
          )
      )
      SELECT tenant_id, part_from, part_to, attempts, costs, reservations FROM part WHERE totalled
      UNION ALL
      -- Written as a second branch: in an outer join the function would run for the totalled days as well.
      SELECT part.tenant_id, part.part_from, part.part_to, fresh.attempts, fresh.costs, fresh.reservations
      FROM part CROSS JOIN LATERAL public.ai_usage_rows_v1(part.tenant_id, part.part_from, part.part_to, ${grain}) AS fresh
      WHERE NOT part.totalled
    `.execute(this.db)
    return result.rows.map(row => ({
      tenantId: row.tenant_id,
      from: row.part_from.getTime(),
      to: row.part_to.getTime(),
      attempts: row.attempts,
      costs: row.costs,
      reservations: row.reservations,
    }))
  }
}
