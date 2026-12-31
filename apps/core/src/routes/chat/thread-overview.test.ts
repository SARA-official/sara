import type { CompiledQuery } from 'kysely'
import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { chatThreadOverviewSchema } from '@sara/contracts'
import { as, DENIED, fakeDatabase, MEMBER, OWNER, PRIVATE_THREAD, SHARED_THREAD, TENANT, THREADS } from './thread-menu.test-fixture'

const fake = vi.hoisted(() => {
  // The env check of the imported services wants a URL; nothing connects to it.
  process.env.DATABASE_URL ??= 'postgres://unit:unit@127.0.0.1:1/unit'
  return { current: null as any }
})
// The repositories take their connection from the runtime module behind config/database.
vi.mock('../../config/database-runtime', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: () => (fake.current ??= fakeDatabase()).db,
}))
vi.mock('../../config/database', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: () => (fake.current ??= fakeDatabase()).db,
}))
vi.mock('../../middleware/auth', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAuth: async (request: any) => {
    request.tenantId = request.headers['x-test-tenant']
    request.user = { id: request.headers['x-test-user'] }
  },
}))
import { TenantAccessService } from '../../services/TenantAccessService'
import { registerChatThreadMenuRoutes } from './thread-menu'
import { chatRunDetailsRoutes } from './run-details'
import { registerChatErrorContract } from './threadSchemas'

const RUN = '50000000-0000-4000-8000-000000000001'

async function get(url: string, headers: Record<string, string>) {
  const app = Fastify()
  await app.register(async plugin => { registerChatErrorContract(plugin); registerChatThreadMenuRoutes(plugin) })
  await app.register(chatRunDetailsRoutes)
  try { const response = await app.inject({ url, headers }); return { status: response.statusCode, body: response.json() } }
  finally { await app.close() }
}

const empty = {
  links_from_start: true, recording_started_after_creation: null,
  first_run_at: null, last_run_at: null, latest: null, current_run: null, attempts: null,
  notebook_count: 0, files: 0, compacts: null, tools: { calls: 0, failed: 0 },
  turns: { total: 0, answered: 0, failed: 0, stopped: 0, ongoing: 0, first_start: null, last_end: null },
}

function overviewRow(row: Record<string, unknown> = {}) {
  fake.current.respond((sql: string) => sql.includes('WITH readable AS MATERIALIZED'), (query: CompiledQuery) => {
    const [id, tenant, reader] = query.parameters
    expect(query.sql).toContain('"t"."owner_user_id"')
    expect(query.sql).toContain('"t"."visibility" = \'tenant\'')
    expect(query.sql).toContain('private_binding.user_id IS DISTINCT FROM')
    expect(query.sql).toContain('subject.deleted_at IS NULL AND NOT subject.no_ai_usage')
    expect(query.sql).toContain('t.owner_user_id =')
    const thread = THREADS.find(t => t.id === id && t.tenant_id === tenant &&
      (t.owner_user_id === reader || t.visibility === 'tenant'))
    return thread ? [{ ...empty, ...row, notebook_count: thread.owner_user_id === reader ? row.notebook_count ?? 0 : 0 }] : []
  })
}

const main = {
  id: 'attempt', run_id: RUN, runtime_key: 'canonical_agent.chat', workload: 'canonical_agent.chat',
  resolved_provider: 'anthropic', protocol: 'anthropic_messages', resolved_model: 'fixture-model',
  reported_model: 'fixture-model', input_tokens: 84000, cached_input_tokens: 72000, output_tokens: 10,
  total_tokens: 84010, reasoning_tokens: null, cache_write_input_tokens: null, audio_input_tokens: null,
  audio_output_tokens: null, terminal_status: 'succeeded', usage_quality: 'provider_reported', parent_attempt_id: null, trace_id: null,
  retry_number: 0, latency_ms: 500, started_at: '2026-12-29T17:39:01.000Z', ended_at: '2026-12-29T17:39:01.500Z',
  prices: null,
}

/** The overview and details must continue to agree on the latest MAIN call. */
function answeredRun(threadId: string, run: Record<string, unknown> = {}, served: Record<string, unknown> = {},
  answered: Record<string, unknown> = {}, attempts?: unknown[]) {
  const { respond } = fake.current
  const attempt = { ...main, ...served }
  const receipt = JSON.stringify({ provider: 'anthropic', model: 'fixture-model', model_label: 'Fixture 5', preset: 'deep',
    prompt_id: 'p', thinking_enabled: true, thinking_effort: 'high', thinking_budget: null, failed_over_from: null,
    ...answered })
  const saved = { id: RUN, session_id: 'session', chat_turn_id: null,
    source_entity_type: 'chat_thread', source_entity_id: threadId, model_id: 'fixture-model',
    cumulative_prompt_tokens: 0, cumulative_completion_tokens: 0, receipt_user_id: OWNER,
    tool_scope_snapshot_json: { context_budget: { context_window_tokens: 1_000_000 } }, ...run }
  const latest = { ...saved, answered_by: receipt, started_at: '2026-12-29T17:39:00.000Z',
    finished_at: '2026-12-29T17:39:02.000Z', context_budget: saved.tool_scope_snapshot_json.context_budget }
  overviewRow({ latest, current_run: latest, attempts: attempts ?? [attempt], notebook_count: 7,
    first_run_at: new Date('2026-12-29T17:00:00Z'), last_run_at: new Date('2026-12-29T17:39:00Z') })
  respond((sql: string) => sql.includes('"receipt_turn"'), () => [saved])
  respond((sql: string) => sql.includes('from "ai_provider_attempt" as "attempt"'),
    () => [{ ...attempt, input_tokens: '84000', cached_input_tokens: '72000', output_tokens: '10' }])
  respond((sql: string) => sql.includes('from "chat_messages" as "answer"'),
    () => [{ id: 'answer', message_params: { answered_by: receipt } }])
  respond((sql: string) => sql.startsWith('select "id" from "chat_threads"'), () => [{ id: threadId }])
}

beforeEach(() => {
  fake.current ??= fakeDatabase()
  fake.current.reset()
  // The workspace membership lookup the notebook makes before it reads; not what is tested here.
  vi.spyOn(TenantAccessService.prototype, 'resolveTenantContextForRead')
    .mockResolvedValue({ tenantId: TENANT, memberships: [{ tenant_id: TENANT }] } as never)
})

describe('GET /:id/overview', () => {
  it.each(DENIED)('answers 404 when %s', async (_case, id, headers) => {
    overviewRow()
    const result = await get(`/${id}/overview`, headers)
    expect(result.status).toBe(404)
    expect(fake.current.executed).toHaveLength(1)
  })

  it('has no numbers, never zeros, for a chat without runs', async () => {
    overviewRow()
    const result = await get(`/${PRIVATE_THREAD}/overview`, as(OWNER))
    expect(result.status).toBe(200)
    const { usage, ...legacy } = result.body
    expect(usage).toMatchObject({ context: null, last_answer: null, total: { requests: 0, total_tokens: 0 },
      compacts: { count: 0, events: [] }, scope: 'this_thread_only', breakdown: [] })
    expect(legacy).toEqual({ thread_id: PRIVATE_THREAD, first_run_at: null, last_run_at: null,
      latest_run: null, notebook_count: 0 })
  })

  it('shows exactly the numbers of the run details, and the notebook total', async () => {
    answeredRun(PRIVATE_THREAD)
    const overview = await get(`/${PRIVATE_THREAD}/overview`, as(OWNER))
    expect(overview.status).toBe(200)
    expect(fake.current.executed).toHaveLength(1)
    const { usage, ...legacy } = chatThreadOverviewSchema.parse(overview.body)
    expect(usage?.last_answer?.requests).toBe(1)
    expect(legacy).toEqual({ thread_id: PRIVATE_THREAD,
      first_run_at: '2026-12-29T17:00:00.000Z', last_run_at: '2026-12-29T17:39:00.000Z',
      latest_run: { run_id: RUN, model_label: 'Fixture 5', reasoning_effort: 'high', context_used_tokens: 84000,
        context_window_tokens: 1_000_000, context_used_percent: 8.4, cached_input_tokens: 72000 },
      notebook_count: 7 })

    const details = await get(`/api/chat/runs/${RUN}/details`, as(OWNER))
    expect(details.status).toBe(200)
    const { context_used_tokens, context_window_tokens, context_used_percent, cached_input_tokens } = details.body.tokens
    expect(overview.body.latest_run).toMatchObject({ context_used_tokens, context_window_tokens, context_used_percent, cached_input_tokens })
    expect(details.body.answered_by).toMatchObject({ model_label: 'Fixture 5', thinking_effort: 'high' })
  })

  it('reads the window of a run saved without one from the model that ran, and names it as the input does', async () => {
    const selection = 'chat-model:v1:tokenplan:openai_chat_completions:' + 'a'.repeat(43) + ':' +
      Buffer.from('deepseek-v4.1-flash-1214').toString('base64url')
    answeredRun(PRIVATE_THREAD, { model_id: selection, tool_scope_snapshot_json: {} },
      { resolved_provider: 'tokenplan', resolved_model: 'deepseek-v4.1-flash-1214', reported_model: 'deepseek-v4.1-flash-1214' },
      { model: 'deepseek-v4.1-flash-1214', model_label: 'deepseek-v4.1-flash-1214' })
    const overview = await get(`/${PRIVATE_THREAD}/overview`, as(OWNER))
    expect(overview.body.latest_run).toMatchObject({ model_label: 'DeepSeek Flash',
      context_window_tokens: 1_000_000, context_used_percent: 8.4 })
    const details = await get(`/api/chat/runs/${RUN}/details`, as(OWNER))
    expect(details.body.tokens).toMatchObject({ context_window_tokens: 1_000_000, context_used_percent: 8.4 })
  })

  it('does not give another model\'s window to a run that failed over, nor guess an unknown one', async () => {
    answeredRun(PRIVATE_THREAD, {}, { resolved_provider: 'custom', resolved_model: 'somebody-elses-model' })
    const overview = await get(`/${PRIVATE_THREAD}/overview`, as(OWNER))
    expect(overview.body.latest_run).toMatchObject({ context_used_tokens: 84000,
      context_window_tokens: null, context_used_percent: null })
  })

  it('lets a member read a shared chat, whose notebook lists nothing for them', async () => {
    answeredRun(SHARED_THREAD)
    const result = await get(`/${SHARED_THREAD}/overview`, as(MEMBER))
    expect(result.status).toBe(200)
    expect(result.body.latest_run.run_id).toBe(RUN)
    expect(result.body.notebook_count).toBe(0)
  })

  it('reconciles usage by purpose and historical price, without counting retry subsets twice', async () => {
    const tier = { sku: 'input_tokens', unit: 'token', currency: 'USD', price_version_id: 'price-1',
      prompt_tokens_min: '1', prompt_tokens_max: '99999', unit_quantity: '1000', quantity: '84000', rate_micros: '2700', amount_micros: '226800', event_type: 'estimated' }
    answeredRun(PRIVATE_THREAD, {}, {}, {}, [
      { ...main, terminal_status: 'failed', prices: [tier] },
      { ...main, retry_number: 1, prices: [tier] },
      { ...main, prices: [{ ...tier, price_version_id: 'price-2' }] },
      { ...main, run_id: 'memory', workload: 'chat.memory_pass', cached_input_tokens: null },
      { ...main, run_id: null, workload: 'prepared.query_embedding', output_tokens: null, input_tokens: 100,
        total_tokens: 100, cached_input_tokens: null },
      { ...main, run_id: null, workload: 'new.purpose', terminal_status: null, usage_quality: null, input_tokens: null,
        cached_input_tokens: null, output_tokens: null, total_tokens: null, latency_ms: null, ended_at: null },
    ])
    const result = await get(`/${PRIVATE_THREAD}/overview`, as(OWNER))
    const { usage } = chatThreadOverviewSchema.parse(result.body)
    expect(usage?.context).toMatchObject({ context_used_tokens: 84000, new_input_tokens: 84000 })
    expect(usage?.last_answer).toMatchObject({ requests: 3, total_tokens: 252030, duration_ms: 2000 })
    expect(usage?.total).toMatchObject({ requests: 6, total_tokens: 336140, counted_tokens: 336040, counted_requests: 4,
      missing_usage: 1, unknown_status: 1, missing_duration: 1, reasoning_tokens: null, missing: { reasoning_tokens: 6 },
      failed: { requests: 1, total_tokens: 84010 }, repeated: { requests: 1, total_tokens: 84010 } })
    expect(usage?.breakdown.map(row => row.purpose)).toEqual(['answers', 'answers', 'memory', 'embeddings', 'other'])
    expect(usage?.breakdown[0]?.price_tiers[0]).toMatchObject({
      quantity: '168000', amount_micros: '453600', rate_micros: '2700', currency: 'USD',
    })
    expect(usage?.last_answer?.helpers.total_tokens).toBe(0)
    expect(usage?.breakdown.at(-1)?.total_tokens).toBeNull()
    for (const field of ['requests', 'input_tokens', 'cached_input_tokens', 'new_input_tokens', 'output_tokens',
      'total_tokens', 'counted_tokens', 'counted_requests', 'missing_usage', 'duration_ms'] as const) {
      expect(usage!.breakdown.reduce((sum, line) => sum + (line[field] ?? 0), 0)).toBe(usage!.total[field])
    }
    expect(fake.current.executed).toHaveLength(1)
  })
})
