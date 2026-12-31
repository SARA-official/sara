import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../../config/database'
import { runAbortableRead } from '../../../config/database-abortable-read'
import { AIUsageRows } from './AIUsageRows'

/**
 * Token counts per model for three fixed UTC periods (today, last 7 days, last 30 days).
 *
 * Read from the same day parts as the usage report (`AIUsageRows`), for the tenant in the request
 * context. Three rules shape the result:
 *  - a call whose outcome carries no input/output token count is NOT counted as zero tokens; it
 *    is reported in `calls` but not in `calls_counted`, so the surface can show the gap;
 *  - cost is only a number for calls whose every cost SKU has a non-unknown event (the precedence
 *    of `ai_usage_cost_projection_v1`); everything else stays unknown;
 *  - a model is plan-covered when every token price version in force for it has rate 0 and at
 *    least one is recorded with `source_kind = 'contract'` (V20261008235959 for Qwen).
 * Provider control-plane calls (key check, model listing) are not model calls and carry no
 * tokens; they are left out of the rows and reported as one count.
 */

export const AI_USAGE_TOKEN_PERIODS = ['today', 'days_7', 'days_30'] as const
export type AIUsageTokenPeriod = (typeof AI_USAGE_TOKEN_PERIODS)[number]

export interface AIUsageTokenPeriodCounts {
  from: string
  calls: number
  /** Calls whose outcome reported input and output tokens. */
  calls_counted: number
  input_tokens: string
  cached_input_tokens: string
  output_tokens: string
  reasoning_tokens: string
  total_tokens: string
  /** Calls with a known USD cost. */
  calls_cost_known: number
  /** USD micros over `calls_cost_known` only. */
  known_cost_micros: string
}

export interface AIUsageTokenModelRow {
  provider: string
  model: string
  plan_covered: boolean
  /** A period without any call is absent (null), not a row of zeros. */
  periods: Record<AIUsageTokenPeriod, AIUsageTokenPeriodCounts | null>
}

export interface AIUsageTokenCountsView {
  schema: 'sara.ai-usage-token-counts.v1'
  tenant_id: string
  read_at: string
  timezone: 'UTC'
  period_from: Record<AIUsageTokenPeriod, string>
  models: AIUsageTokenModelRow[]
  control_plane_calls_30d: number
}

function plus(sum: string, value: string | null): string {
  return value === null ? sum : (BigInt(sum) + BigInt(value)).toString()
}

export class AIUsageTokenCountsService {
  constructor(private readonly resolveDb: () => Kysely<Database> = getDatabase) {}

  /** `signal` is the reader's: when it aborts, the running statement ends in the database too. */
  read(tenantId: string, signal: AbortSignal = new AbortController().signal): Promise<AIUsageTokenCountsView> {
    return runAbortableRead(this.resolveDb(), signal, db => this.count(db, tenantId))
  }

  private async count(db: Kysely<Database>, tenantId: string): Promise<AIUsageTokenCountsView> {
    const { rows: [clock] } = await sql<{ read_at: Date }>`SELECT clock_timestamp() AS read_at`.execute(db)
    const readAt = clock!.read_at
    const day = 24 * 60 * 60 * 1000
    const todayStart = Math.floor(readAt.getTime() / day) * day
    const periodFrom: Record<AIUsageTokenPeriod, number> = {
      today: todayStart, days_7: todayStart - 6 * day, days_30: todayStart - 29 * day,
    }
    const parts = await new AIUsageRows(db).read(tenantId, new Date(periodFrom.days_30), new Date(todayStart + day))

    const planCovered = await sql<{ resolved_provider: string; exact_model: string }>`
      SELECT price.resolved_provider, price.exact_model
      FROM public.ai_pricing_version AS price
      WHERE price.effective_from <= clock_timestamp()
        AND price.effective_until > clock_timestamp()
        AND price.unit = 'token'
        AND (price.scope = 'platform' OR price.tenant_id = ${tenantId}::UUID)
      GROUP BY price.resolved_provider, price.exact_model
      HAVING bool_and(price.rate_micros = 0) AND bool_or(price.source_kind = 'contract')
    `.execute(db)
    const covered = new Set(
      planCovered.rows.map((row) => `${row.resolved_provider}\u0000${row.exact_model}`)
    )

    const models = new Map<string, AIUsageTokenModelRow>()
    let controlPlaneCalls = 0
    for (const part of parts) {
      for (const line of part.attempts) {
        if (line.control_plane) {
          controlPlaneCalls += line.attempts
          continue
        }
        const key = `${line.provider}\u0000${line.model}`
        let model = models.get(key)
        if (!model) {
          model = {
            provider: line.provider,
            model: line.model,
            plan_covered: covered.has(key),
            periods: { today: null, days_7: null, days_30: null },
          }
          models.set(key, model)
        }
        for (const period of AI_USAGE_TOKEN_PERIODS) {
          if (part.from < periodFrom[period]) continue
          const counts = (model.periods[period] ??= {
            from: new Date(periodFrom[period]).toISOString(),
            calls: 0, calls_counted: 0, input_tokens: '0', cached_input_tokens: '0', output_tokens: '0',
            reasoning_tokens: '0', total_tokens: '0', calls_cost_known: 0, known_cost_micros: '0',
          })
          counts.calls += line.attempts
          counts.calls_counted += line.counted
          counts.input_tokens = plus(counts.input_tokens, line.counted_input)
          counts.cached_input_tokens = plus(counts.cached_input_tokens, line.counted_cached_input)
          counts.output_tokens = plus(counts.output_tokens, line.counted_output)
          counts.reasoning_tokens = plus(counts.reasoning_tokens, line.counted_reasoning)
          counts.total_tokens = plus(counts.total_tokens, line.counted_total)
          counts.calls_cost_known += line.usd_known
          counts.known_cost_micros = plus(counts.known_cost_micros, line.usd)
        }
      }
    }

    return {
      schema: 'sara.ai-usage-token-counts.v1',
      tenant_id: tenantId,
      read_at: readAt.toISOString(),
      timezone: 'UTC',
      period_from: {
        today: new Date(periodFrom.today).toISOString(),
        days_7: new Date(periodFrom.days_7).toISOString(),
        days_30: new Date(periodFrom.days_30).toISOString(),
      },
      models: [...models.values()].sort((left, right) =>
        left.provider.localeCompare(right.provider) || left.model.localeCompare(right.model)),
      control_plane_calls_30d: controlPlaneCalls,
    }
  }
}

export const aiUsageTokenCountsService = new AIUsageTokenCountsService()
