import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../../config/database'
import type { AICostBudgetKey } from './types'

/**
 * Owner edit of the tenant AI cost budget.
 *
 * Reads go through the `sara_app` SELECT policy on `ai_budget_policy_version`. The only write is
 * `public.app_supersede_ai_budget_policy_v1` (V20261008235956): it authorizes from the request's
 * database context, closes the active version now and records its successor in one transaction.
 * Core holds no table privilege and never writes the table directly.
 */

export type AIBudgetPeriodKind = 'day' | 'month'
export type AIBudgetPolicyMode = 'observe' | 'warn' | 'enforce'

/** Mirrors the range the database function enforces and names in its errors. */
export const AI_BUDGET_EDIT_LIMITS = {
  currency: 'USD',
  min_limit_usd: '0.000001',
  max_limit_usd: '1000000000',
  max_decimal_places: 6,
  min_warning_threshold_bps: 0,
  max_warning_threshold_bps: 10000,
  modes: ['observe', 'warn', 'enforce'],
  periods: ['day', 'month'],
} as const

export interface AIBudgetPolicyVersionView {
  id: string
  policy_scope?: 'platform' | 'tenant'
  period_kind: AIBudgetPeriodKind
  limit_micros: string
  warning_threshold_bps: number
  mode: AIBudgetPolicyMode
  effective_from: string
  effective_until: string
  /** True when the version has no recorded end other than the open-ended sentinel. */
  open_ended: boolean
  active: boolean
  source_revision: string
  changed_by: string
  /** Display name when `changed_by` is a user of this tenant; null means not resolvable. */
  changed_by_name: string | null
  changed_at: string
}

export interface AIBudgetPolicyEditView {
  schema: 'sara.ai-budget-policy-edit.v1'
  tenant_id: string
  budget_key?: AICostBudgetKey
  read_at: string
  limits: typeof AI_BUDGET_EDIT_LIMITS
  /** The version in force now per period; null means no tenant budget is in force for it. */
  active: Record<AIBudgetPeriodKind, AIBudgetPolicyVersionView | null>
  /** Every tenant-scope version, newest first. Not shortened. */
  history: AIBudgetPolicyVersionView[]
}

export interface AIBudgetPolicyEditInput {
  budgetKey?: AICostBudgetKey
  period: AIBudgetPeriodKind
  /** Decimal USD string, at most six decimal places. Passed to the database unrounded. */
  limitUsd: string
  warningThresholdBps: number
  mode: AIBudgetPolicyMode
}

export type AIBudgetPolicyEditErrorCode =
  | 'AI_BUDGET_EDIT_FORBIDDEN'
  | 'AI_BUDGET_PERIOD_INVALID'
  | 'AI_BUDGET_LIMIT_OUT_OF_RANGE'
  | 'AI_BUDGET_LIMIT_PRECISION'
  | 'AI_BUDGET_WARNING_THRESHOLD_OUT_OF_RANGE'
  | 'AI_BUDGET_MODE_INVALID'
  | 'AI_BUDGET_EDIT_CONFLICT'
  | 'AI_BUDGET_EDIT_UNAVAILABLE'

export class AIBudgetPolicyEditError extends Error {
  constructor(
    readonly code: AIBudgetPolicyEditErrorCode,
    readonly statusCode: number,
    message: string
  ) {
    super(message)
    this.name = 'AIBudgetPolicyEditError'
  }
}

const OPEN_ENDED_YEAR = 9999

const TYPED_DATABASE_ERRORS: Record<string, { code: AIBudgetPolicyEditErrorCode; status: number }> =
  {
    AI_BUDGET_EDIT_FORBIDDEN: { code: 'AI_BUDGET_EDIT_FORBIDDEN', status: 403 },
    AI_BUDGET_PERIOD_INVALID: { code: 'AI_BUDGET_PERIOD_INVALID', status: 400 },
    AI_BUDGET_LIMIT_OUT_OF_RANGE: { code: 'AI_BUDGET_LIMIT_OUT_OF_RANGE', status: 400 },
    AI_BUDGET_LIMIT_PRECISION: { code: 'AI_BUDGET_LIMIT_PRECISION', status: 400 },
    AI_BUDGET_WARNING_THRESHOLD_OUT_OF_RANGE: {
      code: 'AI_BUDGET_WARNING_THRESHOLD_OUT_OF_RANGE',
      status: 400,
    },
    AI_BUDGET_MODE_INVALID: { code: 'AI_BUDGET_MODE_INVALID', status: 400 },
    AI_BUDGET_EDIT_CONFLICT: { code: 'AI_BUDGET_EDIT_CONFLICT', status: 409 },
  }

function databaseErrorField(error: unknown, field: 'code' | 'message' | 'detail'): string | null {
  if (typeof error !== 'object' || error === null) return null
  const value = (error as Record<string, unknown>)[field]
  return typeof value === 'string' ? value : null
}

/** Maps the function's typed errors; anything else is rethrown unchanged. */
export function mapAIBudgetPolicyEditDatabaseError(error: unknown): AIBudgetPolicyEditError | null {
  const sqlState = databaseErrorField(error, 'code')
  const message = databaseErrorField(error, 'message') ?? ''
  const detail = databaseErrorField(error, 'detail')
  const typed = TYPED_DATABASE_ERRORS[message]
  if (typed) return new AIBudgetPolicyEditError(typed.code, typed.status, detail ?? message)
  // 42883: the function does not exist yet — the migration has not been applied to this database.
  if (sqlState === '42883' && (message.includes('app_supersede_ai_budget_policy_v1') ||
      message.includes('app_supersede_ai_test_budget_policy_v1'))) {
    return new AIBudgetPolicyEditError(
      'AI_BUDGET_EDIT_UNAVAILABLE',
      503,
      'The budget cannot be changed on this database yet: the budget edit migration is not applied.'
    )
  }
  // 55P03 lock timeout / 40P01 deadlock / 23P01 exclusion: another budget change ran concurrently.
  if (sqlState === '55P03' || sqlState === '40P01' || sqlState === '23P01') {
    return new AIBudgetPolicyEditError(
      'AI_BUDGET_EDIT_CONFLICT',
      409,
      'Another budget change was being saved at the same moment. Nothing was changed; try again.'
    )
  }
  return null
}

interface PolicyVersionRow {
  id: string
  scope: 'platform' | 'tenant'
  period_kind: AIBudgetPeriodKind
  limit_micros: string | number | bigint
  warning_threshold_bps: number
  mode: AIBudgetPolicyMode
  effective_from: Date
  effective_until: Date
  source_revision: string
  created_by: string
  created_at: Date
  changed_by_name: string | null
  active: boolean
}

function toView(row: PolicyVersionRow): AIBudgetPolicyVersionView {
  return {
    id: row.id,
    policy_scope: row.scope,
    period_kind: row.period_kind,
    limit_micros: String(row.limit_micros),
    warning_threshold_bps: row.warning_threshold_bps,
    mode: row.mode,
    effective_from: row.effective_from.toISOString(),
    effective_until: row.effective_until.toISOString(),
    open_ended: row.effective_until.getUTCFullYear() >= OPEN_ENDED_YEAR,
    active: row.active,
    source_revision: row.source_revision,
    changed_by: row.created_by,
    changed_by_name: row.changed_by_name,
    changed_at: row.created_at.toISOString(),
  }
}

export class AIBudgetPolicyEditService {
  constructor(private readonly resolveDb: () => Kysely<Database> = getDatabase) {}

  async read(tenantId: string, budgetKey: AICostBudgetKey = 'ai-cost-total'): Promise<AIBudgetPolicyEditView> {
    const result = await sql<PolicyVersionRow & { read_at: Date }>`
      SELECT policy.id, policy.scope, policy.period_kind, policy.limit_micros, policy.warning_threshold_bps,
        policy.mode, policy.effective_from, policy.effective_until, policy.source_revision,
        policy.created_by, policy.created_at,
        (
          SELECT COALESCE(NULLIF(profile.display_name, ''), NULLIF(profile.full_name, ''))
          FROM public.user_profiles AS profile
          WHERE profile.tenant_id = policy.tenant_id
            AND policy.created_by = 'user:' || profile.user_id::TEXT
          ORDER BY profile.id
          LIMIT 1
        ) AS changed_by_name,
        (policy.effective_from <= clock_timestamp() AND policy.effective_until > clock_timestamp())
          AS active,
        clock_timestamp() AS read_at
      FROM public.ai_budget_policy_version AS policy
      WHERE ((policy.scope = 'tenant' AND policy.tenant_id = ${tenantId}::UUID)
          OR (${budgetKey} = 'ai-cost-test' AND policy.scope = 'platform'))
        AND policy.budget_key = ${budgetKey}
        AND policy.currency = 'USD'
        AND policy.period_timezone = 'UTC'
      ORDER BY policy.effective_from DESC, policy.created_at DESC, policy.id
    `.execute(this.resolveDb())

    const effective = (period: AIBudgetPeriodKind) =>
      result.rows.find(row => row.active && row.period_kind === period && row.scope === 'tenant') ??
      result.rows.find(row => row.active && row.period_kind === period && row.scope === 'platform')
    const activeIds = new Set([effective('day')?.id, effective('month')?.id])
    const history = result.rows.map(row => toView({ ...row, active: activeIds.has(row.id) }))
    return {
      schema: 'sara.ai-budget-policy-edit.v1',
      tenant_id: tenantId,
      budget_key: budgetKey,
      read_at: (result.rows[0]?.read_at ?? new Date()).toISOString(),
      limits: AI_BUDGET_EDIT_LIMITS,
      active: {
        day: history.find((row) => row.active && row.period_kind === 'day') ?? null,
        month: history.find((row) => row.active && row.period_kind === 'month') ?? null,
      },
      history,
    }
  }

  /** Returns whether a new version was recorded; an identical value records nothing. */
  async supersede(input: AIBudgetPolicyEditInput): Promise<{ changed: boolean }> {
    try {
      if (input.budgetKey === 'ai-cost-test') {
        const result = await sql<{ outcome: { changed?: unknown } | null }>`
          SELECT public.app_supersede_ai_test_budget_policy_v1(
            ${input.period}::TEXT, ${input.limitUsd}::NUMERIC,
            ${input.warningThresholdBps}::INTEGER, ${input.mode}::TEXT
          ) AS outcome
        `.execute(this.resolveDb())
        return { changed: result.rows[0]?.outcome?.changed === true }
      }
      const result = await sql<{ outcome: { changed?: unknown } | null }>`
        SELECT public.app_supersede_ai_budget_policy_v1(
          ${input.period}::TEXT,
          ${input.limitUsd}::NUMERIC,
          ${input.warningThresholdBps}::INTEGER,
          ${input.mode}::TEXT
        ) AS outcome
      `.execute(this.resolveDb())
      return { changed: result.rows[0]?.outcome?.changed === true }
    } catch (error) {
      const mapped = mapAIBudgetPolicyEditDatabaseError(error)
      if (mapped) throw mapped
      throw error
    }
  }
}

export const aiBudgetPolicyEditService = new AIBudgetPolicyEditService()
