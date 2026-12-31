import type { Kysely } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
// The builder's model-backed and file-backed collaborators are stubbed; the loop's own plumbing
// and the real data-source reader stay real.
vi.mock('./CapabilityReasoningService', () => ({ capabilityReasoningService: {} }))
vi.mock('./CapabilityTypeScriptToolRuntime', () => ({ capabilityTypeScriptToolRuntime: {} }))
vi.mock('./CapabilityArtifactService', () => ({
  capabilityArtifactService: {
    generateArtifact: vi.fn(() => ({
      artifact_type: 'python_script',
      language: 'python',
      runtime: 'python_sandbox',
      content: 'print("{}")',
      entrypoint: 'main.py',
      dependencies: [],
      input_schema: {},
      output_schema: {},
      permissions_requested: [],
    })),
    storeArtifact: vi.fn(async () => ({ id: 'artifact-1', content_hash: 'hash-1' })),
  },
}))
vi.mock('./CapabilitySandboxService', () => ({
  capabilitySandboxService: {
    analyzePython: vi.fn(() => ({ passed: true, issues: [], risk_flags: [], metadata: {} })),
    runPython: vi.fn(async () => ({
      success: true,
      output_json: { status: 'ok', data: {}, confidence: 1, warnings: [], metadata: {} },
      logs_ref: null,
      duration_ms: 1,
      error: null,
      resource_usage: {},
    })),
  },
}))
vi.mock('./CapabilityEvaluatorService', () => ({
  evaluateCapabilityTaskEvidence: () => ({ passed: true, issues: [], requiredChanges: [] }),
  capabilityEvaluatorService: {
    evaluateAttempt: vi.fn(async () => ({
      passed: true,
      evaluations: [],
      version_status: 'passed',
    })),
  },
}))

import { CapabilityAttemptLoopService } from './CapabilityAttemptLoopService'
import { CapabilityDataSourceService } from './CapabilityDataSourceService'
import { capabilitySandboxService } from './CapabilitySandboxService'
import type { CapabilityBuildContext, CapabilityDataPlan } from './types'

const TENANT = '40000000-0000-4000-8000-000000000001'
const OWNER = '40000000-0000-4000-8000-000000000002'
const OTHER_USER = '40000000-0000-4000-8000-000000000003'

type Row = Record<string, unknown>
type Where = [string, string, unknown]

/** Records every email_message query's equality filters and serves in-memory rows through them. */
function recordingEmailDb(rows: Row[], log: Where[][]): Kysely<Database> {
  return {
    selectFrom() {
      const wheres: Where[] = []
      let counting = false
      const matching = () =>
        rows.filter((row) =>
          wheres.every(([column, op, value]) => op !== '=' || row[column] === value)
        )
      const builder = {
        select(arg: unknown) {
          if (typeof arg === 'function') counting = true
          return builder
        },
        where(...args: unknown[]) {
          if (typeof args[0] === 'string') wheres.push(args as Where)
          return builder
        },
        orderBy: () => builder,
        limit: () => builder,
        offset: () => builder,
        async executeTakeFirst() {
          log.push([...wheres])
          return counting ? { count: String(matching().length) } : matching()[0]
        },
        async execute() {
          log.push([...wheres])
          return matching()
        },
      }
      return builder
    },
  } as unknown as Kysely<Database>
}

/** The loop's own writes (attempt plan, version policy, test rows) go nowhere. */
function sinkDb(): Kysely<Database> {
  const proxy: unknown = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') return undefined
        if (typeof prop === 'string' && prop.startsWith('execute')) {
          return async () => ({ id: 'test-row', passed: true })
        }
        return () => proxy
      },
    }
  )
  return proxy as Kysely<Database>
}

const dataPlan = {
  version: '2026-05-13.v1',
  purpose: 'newsletter discovery',
  source: 'email_message',
  source_tables: ['email_message'],
  mode: 'predicate_scan',
  fields: [],
  signals: [{ terms: ['newsletter'] }],
  locale_terms: [],
  dedupe: { key: 'sender_key', fields: [] },
  output: { array_key: 'newsletter_candidates', unique_key: 'sender_key' },
  coverage: {
    strategy: 'count_then_paginate',
    page_size: 100,
    max_rows: 100,
    promotion_requires_complete_scan: false,
  },
  safety: {
    read_only: true,
    tenant_scope_required: true,
    deleted_at_filter_required: true,
    no_mutation: true,
  },
  generated_by: { source: 'deterministic', model: null, error: null },
} as unknown as CapabilityDataPlan

function context(): CapabilityBuildContext {
  const spec = {
    runtime_type: 'python_sandbox',
    required_data_sources: ['email_message'],
    execution_policy: { capability_template: 'email_newsletter_discovery_v1' },
    sandbox_policy: {},
    test_plan: [],
  }
  return {
    capability: {
      id: 'capability-1',
      tenant_id: TENANT,
      created_by_principal_id: OWNER,
    },
    version: {
      id: 'version-1',
      runtime_type: 'python_sandbox',
      side_effect_level: 'read_only',
      execution_policy: {},
    },
    attempt: { id: 'attempt-1', attempt_number: 1, plan_json: {} },
    spec,
  } as unknown as CapabilityBuildContext
}

function email(id: string, userId: string): Row {
  return {
    id,
    tenant_id: TENANT,
    user_id: userId,
    from_email_norm: `${id}@example.test`,
    subject: `Newsletter ${id}`,
    raw_headers: {},
  }
}

function buildLoop(emailRows: Row[], log: Where[][]) {
  const dataSourceService = new CapabilityDataSourceService({
    db: recordingEmailDb(emailRows, log),
  })
  const executeDataPlan = vi.spyOn(dataSourceService, 'executeDataPlanForSpec')
  const loop = new CapabilityAttemptLoopService({
    db: sinkDb(),
    defaultSleepMs: 0,
    dataSourceService,
    reasoningService: { buildDataPlan: vi.fn(async () => dataPlan) },
  })
  return { loop, executeDataPlan }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('capability build real-data tests: mailbox owner scope', () => {
  it("reads only the demand owner's own rows into the real-data sandbox test", async () => {
    const log: Where[][] = []
    const { loop, executeDataPlan } = buildLoop(
      [email('mine-1', OWNER), email('theirs-1', OTHER_USER), email('mine-2', OWNER)],
      log
    )

    const result = await loop.runAttemptLoop({
      context: context(),
      rawRequest: 'Find my newsletters',
      ownerUserId: OWNER,
      maxAttempts: 1,
    })

    expect(result.status).toBe('passed')
    expect(executeDataPlan).toHaveBeenCalledWith(expect.objectContaining({ userId: OWNER }))
    expect(log.length).toBeGreaterThan(0)
    for (const wheres of log) {
      expect(wheres).toContainEqual(['tenant_id', '=', TENANT])
      expect(wheres).toContainEqual(['user_id', '=', OWNER])
    }
    const realDataRun = vi
      .mocked(capabilitySandboxService.runPython)
      .mock.calls.map(([call]) => call.inputJson as { items?: Array<{ id: string }> })
      .find((inputJson) => (inputJson.items ?? []).length > 0)
    expect(realDataRun?.items?.map((item) => item.id).sort()).toEqual(['mine-1', 'mine-2'])
    expect(realDataRun).toMatchObject({ real_data_source: { owner_user_scoped: true } })
  })

  it("reads only the starter's rows when a Labs holder builds someone else's demand", async () => {
    const log: Where[][] = []
    const { loop } = buildLoop([email('admin-1', OWNER), email('member-1', OTHER_USER)], log)

    await loop.runAttemptLoop({
      context: context(),
      rawRequest: 'Find my newsletters',
      ownerUserId: OWNER,
      demandUserId: OTHER_USER,
      maxAttempts: 1,
    })

    for (const wheres of log) expect(wheres).toContainEqual(['user_id', '=', OWNER])
    const realDataRun = vi
      .mocked(capabilitySandboxService.runPython)
      .mock.calls.map(([call]) => call.inputJson as { items?: Array<{ id: string }> })
      .find((inputJson) => (inputJson.items ?? []).length > 0)
    expect(realDataRun?.items?.map((item) => item.id)).toEqual(['admin-1'])
    expect(realDataRun).toMatchObject({
      real_data_source: { owner_user_id: OWNER, demand_user_id: OTHER_USER },
    })
  })

  it('refuses with a typed error and reads no email when the demand has no owner', async () => {
    const log: Where[][] = []
    const { loop } = buildLoop([email('mine-1', OWNER)], log)

    await expect(
      loop.runAttemptLoop({
        context: context(),
        rawRequest: 'Find my newsletters',
        ownerUserId: null,
        maxAttempts: 1,
      })
    ).rejects.toMatchObject({
      name: 'CapabilityDataSourceError',
      code: 'EMAIL_SOURCE_OWNER_REQUIRED',
    })
    expect(log).toHaveLength(0)
  })
})
