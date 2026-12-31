import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import * as connection from '../db/connection'
import type { SessionServiceUsageCostRow } from '../db/repositories/agentSession'
import { agentSessionService } from './AgentSessionService'
import { ProactiveService } from './ProactiveService'

vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
vi.mock('./ExternalSyncService', () => ({ externalSyncService: {} }))

const tenantId = '00000000-0000-4000-8000-000000000001'
const otherTenantId = '00000000-0000-4000-8000-000000000002'
const sessionId = '10000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000002'
const threadId = '10000000-0000-4000-8000-000000000003'
const agentId = '10000000-0000-4000-8000-000000000004'
const runIds = Array.from({ length: 21 }, (_, index) =>
  `20000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
)
const empty = { attempt_count: 0, cumulative_prompt_tokens: null, cumulative_completion_tokens: null, cost_usd: null }
const known = { attempt_count: 1, cumulative_prompt_tokens: 120, cumulative_completion_tokens: 30, cost_usd: 0.0025 }

function usageRows(): SessionServiceUsageCostRow[] {
  return runIds.flatMap((id, index) => {
    const attemptId = index === 0 ? null : `30000000-0000-4000-8000-${id.slice(-12)}`
    const hasOutcome = index !== 0 && index !== 2
    const hasCost = hasOutcome && index !== 3
    const row: SessionServiceUsageCostRow = {
      run_id: id,
      run_started_at: new Date(Date.UTC(2026, 11, 1, 0, 0, 30 - index)),
      session_id: sessionId,
      run_model_id: 'test-model',
      attempt_id: attemptId,
      parent_attempt_id: null,
      requested_model: null,
      resolved_model: null,
      provider: null,
      outcome_present: hasOutcome,
      usage_quality: hasOutcome ? 'provider_reported' : null,
      input_tokens: hasOutcome ? '120' : null,
      output_tokens: hasOutcome ? '30' : null,
      total_tokens: hasOutcome ? '150' : null,
      cost_attempt_id: hasCost ? attemptId : null,
      cost_currency: hasCost ? 'USD' : null,
      cost_effective_amount_micros: hasCost ? '2500' : null,
      cost_effective_quality: hasCost ? 'provider_reported' : null,
      cost_unknown_event_count: hasCost ? '0' : null,
      cost_sku: hasCost ? 'input' : null,
      cost_unit: hasCost ? 'token' : null,
    }
    return index === 1 ? [row, { ...row, cost_currency: 'EUR' }] : [row]
  })
}

function historyDatabase() {
  const queries: CompiledQuery[] = []
  const rows = usageRows()
  const history = runIds.map((id) => {
    const at = rows.find((row) => row.run_id === id)!.run_started_at.toISOString()
    return { kind: 'run', id, at, value: { outcome: 'completed' }, __sara_keyset_cursor: JSON.stringify([at, id, 'run']) }
  })
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      const { sql, parameters } = query
      if (sql.includes('from "user_roles"')) return { rows: parameters[0] === tenantId ? [{ user_id: userId }] : [] }
      if (sql.includes('from "user_settings"')) {
        return { rows: [{ user_id: userId, value: { session_id: sessionId, thread_id: threadId, agent_id: agentId, interval_minutes: 30 } }] }
      }
      if (sql.includes('as "history_page"')) {
        return { rows: parameters.includes(runIds[19]) ? history.slice(20) : history }
      }
      if (sql.includes('FROM public.ai_usage_cost_projection_v1') || sql.includes('JOIN public.ai_usage_cost_projection_v1')) {
        if (sql.includes('WITH page_attempts')) {
          const [attemptTenant, attemptRunIds, costTenant, tenant, session, ids] = parameters
          expect(sql).toContain('WHERE tenant_id = $1::uuid AND run_id = ANY($2::text[])')
          expect(sql).toContain('LEFT JOIN LATERAL')
          expect(sql).toMatch(/WHERE tenant_id = \$3::uuid AND attempt_id = attempt\.id\s+OFFSET 0/)
          expect(sql).toContain('WHERE run.tenant_id = $4::uuid')
          expect(sql).toContain('run.session_id = $5::uuid AND run.id = ANY($6::uuid[])')
          expect([attemptTenant, costTenant, attemptRunIds]).toEqual([tenant, tenant, ids])
          return { rows: rows.filter((row) => tenant === tenantId && row.session_id === session && (ids as string[]).includes(row.run_id)) }
        }
        return { rows }
      }
      if (sql.includes('FROM public.agent_subprocess_dispatch AS dispatch')) return { rows: [] }
      if (sql.includes('from "agent_session"')) return { rows: [{ source_entity_type: 'chat_thread' }] }
      throw new Error(`Unexpected SQL: ${sql}`)
    },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: (instance) => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  vi.spyOn(connection, 'resolveTenantConnection').mockReturnValue(db)
  return { db, queries }
}

afterEach(() => vi.restoreAllMocks())

describe('Proactive history run usage', () => {
  it('reads one page at a time and preserves all twenty run values from the session usage tree', async () => {
    const { db, queries } = historyDatabase()
    try {
      const session = await agentSessionService.getUsageTree(tenantId, sessionId)
      expect(session.root.runs).toHaveLength(21)
      queries.length = 0

      const service = new ProactiveService(db)
      const page = await service.getHistory(tenantId, userId)
      expect(page.entries.map((entry) => entry.id)).toEqual(runIds.slice(0, 20))
      const expected = [
        empty,
        { ...known, cost_usd: null },
        { ...empty, attempt_count: 1 },
        { ...known, cost_usd: null },
        ...Array.from({ length: 16 }, () => known),
      ]
      expect(page.entries.map((entry) => entry.value)).toEqual(
        expected.map((value) => ({ outcome: 'completed', ...value }))
      )
      for (const [index, run] of session.root.runs.slice(0, 20).entries()) {
        const usd = run.cost.amounts.length === 1 && run.cost.amounts[0].currency === 'USD'
          ? Number(run.cost.amounts[0].amount_micros) / 1_000_000
          : null
        expect(expected[index]).toEqual({
          attempt_count: run.usage.attempt_count,
          cumulative_prompt_tokens: run.usage.attempt_count ? run.usage.input_tokens.value && Number(run.usage.input_tokens.value) : null,
          cumulative_completion_tokens: run.usage.attempt_count ? run.usage.output_tokens.value && Number(run.usage.output_tokens.value) : null,
          cost_usd: run.cost.status === 'known' ? usd : null,
        })
      }
      expect(page.has_more).toBe(true)
      const next = await service.getHistory(tenantId, userId, page.next_cursor!)
      expect(next.entries.map((entry) => entry.id)).toEqual(runIds.slice(20))
      expect(next.has_more).toBe(false)
      expect(queries.filter((query) => query.sql.includes('AS run_started_at')).map((query) => query.parameters)).toEqual([
        [tenantId, runIds.slice(0, 20), tenantId, tenantId, sessionId, runIds.slice(0, 20)],
        [tenantId, runIds.slice(20), tenantId, tenantId, sessionId, runIds.slice(20)],
      ])
      expect(queries.some((query) => query.sql.includes('FROM public.agent_subprocess_dispatch AS dispatch'))).toBe(false)
    } finally {
      await db.destroy()
    }
  })

  it('denies a nonmember before reading history or costs', async () => {
    const { db, queries } = historyDatabase()
    try {
      await expect(new ProactiveService(db).getHistory(otherTenantId, userId)).rejects.toMatchObject({ statusCode: 403 })
      expect(queries).toHaveLength(1)
      expect(queries[0].parameters).toContain(otherTenantId)
    } finally {
      await db.destroy()
    }
  })
})
