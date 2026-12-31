import { afterEach, describe, expect, it } from 'vitest'
import { env } from '../config/env'
import {
  buildWithheldToolScopeRecord,
  getCanonicalAgentChatToolDefinitions,
  getCanonicalAgentChatToolSurface,
} from '../ai-employees/canonical/tools'
import {
  getCaseResearchReadiness,
  getMemoryFirewallReadiness,
  getOpportunityResearchReadiness,
  getToolBrokerBriefReadiness,
  getToolBrokerConnectorReadiness,
  getToolBrokerHarnessReadiness,
  isToolBrokerConnectorReadFeatureEnabled,
} from './runtime'
import { createRunRecord } from '../ai-employees/canonical/runtime/loopLifecycle'

describe('Tool Broker runtime readiness', () => {
  const originalEnabled = env.TOOL_BROKER_ENABLED
  const originalConnectorReadsEnabled = env.TOOL_BROKER_CONNECTOR_READS_ENABLED
  const originalWorkPlannerResearchEnabled = env.WORKPLANNER_RESEARCH_ENABLED
  const originalCaseResearchEnabled = env.CASE_RESEARCH_ENABLED
  const originalEvidenceDossierEnabled = env.EVIDENCE_DOSSIER_ENABLED
  const originalMemoryFirewallEnabled = env.MEMORY_FIREWALL_ENABLED
  const originalHeartbeatEnabled = env.HEARTBEAT_ENABLED
  const originalHeartbeatMemoryFirewallEnabled = env.HEARTBEAT_MEMORY_FIREWALL_ENABLED
  const originalHeartbeatLanes = env.HEARTBEAT_ENABLED_LANES
  const originalWorkerQueues = env.SARA_WORKER_ENABLED_QUEUES

  afterEach(() => {
    env.TOOL_BROKER_ENABLED = originalEnabled
    env.TOOL_BROKER_CONNECTOR_READS_ENABLED = originalConnectorReadsEnabled
    env.WORKPLANNER_RESEARCH_ENABLED = originalWorkPlannerResearchEnabled
    env.CASE_RESEARCH_ENABLED = originalCaseResearchEnabled
    env.EVIDENCE_DOSSIER_ENABLED = originalEvidenceDossierEnabled
    env.MEMORY_FIREWALL_ENABLED = originalMemoryFirewallEnabled
    env.HEARTBEAT_ENABLED = originalHeartbeatEnabled
    env.HEARTBEAT_MEMORY_FIREWALL_ENABLED = originalHeartbeatMemoryFirewallEnabled
    env.HEARTBEAT_ENABLED_LANES = originalHeartbeatLanes
    env.SARA_WORKER_ENABLED_QUEUES = originalWorkerQueues
  })

  it.each([
    ['opportunity', getOpportunityResearchReadiness],
    ['case', getCaseResearchReadiness],
    ['memory', getMemoryFirewallReadiness],
  ] as const)(
    'distinguishes absent schema from an unknown %s probe without admitting execution',
    async (_name, probe) => {
      const absent = await probe({
        executeQuery: async () => ({ rows: [{ ready: false }] }),
      } as any)
      const unknown = await probe({
        executeQuery: async () => {
          throw new Error('credential=secret')
        },
      } as any)

      expect(absent).toMatchObject({
        ready: false,
        schema_ready: false,
        probe_status: 'determined',
        probe_error: null,
      })
      expect(unknown).toMatchObject({
        ready: false,
        schema_ready: false,
        probe_status: 'undetermined',
        probe_error: null,
      })
      expect(JSON.stringify(unknown)).not.toContain('secret')
    }
  )

  it('requires both rollout flags and the additive ledger schema', async () => {
    env.TOOL_BROKER_ENABLED = true
    env.TOOL_BROKER_CONNECTOR_READS_ENABLED = true
    const ready = await getToolBrokerConnectorReadiness({
      executeQuery: async () => ({ rows: [{ ready: true }] }),
    } as any)

    expect(isToolBrokerConnectorReadFeatureEnabled()).toBe(true)
    expect(ready).toEqual({ feature_enabled: true, schema_ready: true, ready: true })
  })

  it('remains unavailable when either the feature or schema is absent', async () => {
    env.TOOL_BROKER_ENABLED = false
    env.TOOL_BROKER_CONNECTOR_READS_ENABLED = true
    const disabled = await getToolBrokerConnectorReadiness({
      executeQuery: async () => ({ rows: [{ ready: true }] }),
    } as any)
    env.TOOL_BROKER_ENABLED = true
    const missingSchema = await getToolBrokerConnectorReadiness({
      executeQuery: async () => ({ rows: [{ ready: false }] }),
    } as any)

    expect(disabled.ready).toBe(false)
    expect(missingSchema.ready).toBe(false)
  })

  it('checks opportunity research schema readiness without rollout flags or coverage aggregation', async () => {
    const ready = await getOpportunityResearchReadiness({
      executeQuery: async () => ({ rows: [{ ready: true }] }),
    } as any)
    const unavailable = await getOpportunityResearchReadiness({
      executeQuery: async () => ({ rows: [{ ready: false }] }),
    } as any)

    expect(ready).toEqual({
      schema_ready: true,
      ready: true,
      unavailable_reason: null,
      probe_status: 'determined',
      probe_error: null,
    })
    expect(unavailable).toMatchObject({ schema_ready: false, ready: false })
  })

  it('requires all case-research rollout flags and its additive schemas', async () => {
    env.TOOL_BROKER_ENABLED = true
    env.WORKPLANNER_RESEARCH_ENABLED = true
    env.CASE_RESEARCH_ENABLED = true
    env.EVIDENCE_DOSSIER_ENABLED = true
    const ready = await getCaseResearchReadiness({
      executeQuery: async () => ({ rows: [{ ready: true }] }),
    } as any)

    env.EVIDENCE_DOSSIER_ENABLED = false
    const disabled = await getCaseResearchReadiness({
      executeQuery: async () => ({ rows: [{ ready: true }] }),
    } as any)

    expect(ready).toEqual({
      feature_enabled: true,
      schema_ready: true,
      ready: true,
      unavailable_reason: null,
      probe_status: 'determined',
      probe_error: null,
    })
    expect(disabled).toMatchObject({ feature_enabled: false, schema_ready: true, ready: false })
  })

  /**
   * The brief-readiness probe reads the schema with executeQuery and the worker-runtime settings
   * document with the query builder, so the stub has to answer both. `storedOverrides` is the
   * platform_runtime_settings row; undefined means no row, which is the common case.
   */
  function briefReadinessDb(
    rows: Record<string, unknown>[],
    storedOverrides?: Record<string, unknown>
  ) {
    return {
      executeQuery: async () => ({ rows }),
      selectFrom: () => ({
        select: () => ({
          where: () => ({
            executeTakeFirst: async () =>
              storedOverrides === undefined ? undefined : { value: storedOverrides },
          }),
        }),
      }),
    } as any
  }

  it('gates multi-source briefs on generic Broker and WorkPlanner infrastructure only', async () => {
    env.TOOL_BROKER_ENABLED = true
    env.WORKPLANNER_RESEARCH_ENABLED = true
    process.env.SARA_WORKER_ENABLED_QUEUES = 'workplanner'
    const ready = await getToolBrokerBriefReadiness(
      briefReadinessDb([{ broker_ready: true, workplanner_ready: true }])
    )

    env.WORKPLANNER_RESEARCH_ENABLED = false
    const disabled = await getToolBrokerBriefReadiness(
      briefReadinessDb([{ broker_ready: true, workplanner_ready: true }])
    )
    env.WORKPLANNER_RESEARCH_ENABLED = true
    const missingSchema = await getToolBrokerBriefReadiness(
      briefReadinessDb([{ broker_ready: true, workplanner_ready: false }])
    )

    expect(ready).toEqual({
      feature_enabled: true,
      worker_queue_enabled: true,
      broker_schema_ready: true,
      workplanner_schema_ready: true,
      schema_ready: true,
      ready: true,
      probe_status: 'determined',
      probe_error: null,
      unavailable_reason: null,
    })
    expect(disabled).toMatchObject({
      feature_enabled: false,
      worker_queue_enabled: true,
      broker_schema_ready: true,
      workplanner_schema_ready: true,
      schema_ready: true,
      ready: false,
    })
    expect(missingSchema).toMatchObject({
      feature_enabled: true,
      worker_queue_enabled: true,
      broker_schema_ready: true,
      workplanner_schema_ready: false,
      schema_ready: false,
      ready: false,
    })

    process.env.SARA_WORKER_ENABLED_QUEUES = 'connector'
    const workerDisabled = await getToolBrokerBriefReadiness(
      briefReadinessDb([{ broker_ready: true, workplanner_ready: true }])
    )
    expect(workerDisabled).toMatchObject({
      feature_enabled: false,
      worker_queue_enabled: false,
      ready: false,
      unavailable_reason: 'The WorkPlanner worker queue is disabled in this runtime.',
    })
  })

  it('resolves the queue gate from the effective settings document, not the raw column', async () => {
    env.TOOL_BROKER_ENABLED = true
    env.WORKPLANNER_RESEARCH_ENABLED = true
    const schemaRows = [{ broker_ready: true, workplanner_ready: true }]

    // A stored override outranks the environment, which is the whole point of reading the
    // effective document: the readiness answer matches what the worker fleet resolves.
    process.env.SARA_WORKER_ENABLED_QUEUES = 'connector'
    const overrideEnables = await getToolBrokerBriefReadiness(
      briefReadinessDb(schemaRows, { SARA_WORKER_ENABLED_QUEUES: ['workplanner'] })
    )
    expect(overrideEnables.worker_queue_enabled).toBe(true)

    process.env.SARA_WORKER_ENABLED_QUEUES = 'workplanner'
    const overrideDisables = await getToolBrokerBriefReadiness(
      briefReadinessDb(schemaRows, { SARA_WORKER_ENABLED_QUEUES: ['connector'] })
    )
    expect(overrideDisables.worker_queue_enabled).toBe(false)

    // A malformed stored override entry is salvaged by the shared validation (dropped with a
    // loud log) rather than thrown, since 2026-08-13 a throwing normalize crash-looped every
    // worker boot including rollbacks. The readiness answer keeps matching what the worker
    // fleet actually resolves: the invalid entry is ignored and the environment applies.
    process.env.SARA_WORKER_ENABLED_QUEUES = 'workplanner'
    const malformedOverride = await getToolBrokerBriefReadiness(
      briefReadinessDb(schemaRows, { SARA_WORKER_ENABLED_QUEUES: ['not-a-queue'] })
    )
    expect(malformedOverride.worker_queue_enabled).toBe(true)
  })

  it('requires the Memory Firewall rollout flag and complete lifecycle schema', async () => {
    env.MEMORY_FIREWALL_ENABLED = true
    env.HEARTBEAT_ENABLED = true
    env.HEARTBEAT_MEMORY_FIREWALL_ENABLED = true
    env.HEARTBEAT_ENABLED_LANES = ['memory.firewall']
    env.SARA_WORKER_ENABLED_QUEUES = ['memory_firewall']
    const ready = await getMemoryFirewallReadiness({
      executeQuery: async () => ({ rows: [{ ready: true }] }),
    } as any)
    const missingSchema = await getMemoryFirewallReadiness({
      executeQuery: async () => ({ rows: [{ ready: false }] }),
    } as any)
    env.MEMORY_FIREWALL_ENABLED = false
    const disabled = await getMemoryFirewallReadiness({
      executeQuery: async () => ({ rows: [{ ready: true }] }),
    } as any)

    expect(ready).toEqual({
      feature_enabled: true,
      worker_enabled: true,
      schema_ready: true,
      ready: true,
      unavailable_reason: null,
      probe_status: 'determined',
      probe_error: null,
    })
    expect(missingSchema).toMatchObject({ schema_ready: false, ready: false })
    expect(disabled).toMatchObject({
      feature_enabled: false,
      worker_enabled: true,
      schema_ready: true,
      ready: false,
    })
  })
})

describe('durable Public Web readiness scope', () => {
  const publicWebProbe = {
    capability: 'public_web_search_provider_readiness' as const,
    label: 'Public Web Search' as const,
    probe_status: 'undetermined' as const,
    decision: 'available_unverified' as const,
  }

  it.each([
    ['task', { tool_capabilities: { publicWebSearchReadiness: publicWebProbe } }],
    ['chat', { chat_capabilities: { capabilityProbeReports: [publicWebProbe] } }],
  ] as const)(
    'persists the exact %s context probe through createRunRecord',
    async (source, extra) => {
      const insertedRows: Array<Record<string, any>> = []
      const db = {
        insertInto: () => ({
          values: (value: Record<string, any>) => {
            insertedRows.push(value)
            return {
              returningAll: () => ({
                executeTakeFirstOrThrow: async () => value,
              }),
            }
          },
        }),
      } as any
      const sourceAdapter = {
        sourceType: source,
        getToolDefinitions: () => [],
        getWithheldTools: () => [],
      } as any

      await createRunRecord(
        db,
        {
          source,
          tenantId: 'tenant-public-web-scope',
          agentId: 'agent-public-web-scope',
          chatTurnId: 'turn-public-web-scope',
        } as any,
        { id: 'session-public-web-scope', decision_state: null } as any,
        {
          task: { id: 'task-public-web-scope' },
          policy: null,
          ...extra,
        } as any,
        'prompt',
        null,
        sourceAdapter
      )

      expect(insertedRows[0]?.tool_scope_snapshot_json).toMatchObject({
        source_type: source,
        capability_probes: [publicWebProbe],
      })
    }
  )
})

/**
 * Regression suite for plan item 6.19.
 *
 * The defect it pins: both Tool Broker readiness probes swallowed their exception and returned
 * `ready: false`, so any transient database failure silently deleted `connected_system_read`,
 * `connected_result_read`, and `source_summary_create` from the chat surface with no log line, no durable
 * record, and nothing said to the reader. A broker fault and a deliberate scope decision produced
 * byte-identical output.
 *
 * Measured consequence before the fix: on 2026-08-19, 23 `agent_session_run` rows between
 * 14:27:13.171Z and 15:33:42.343Z carried a 7-tool chat scope where every other run in recorded
 * history carried 10 — exactly these three tools missing, in the only such window ever recorded.
 */
describe('readiness probe determinacy (plan item 6.19)', () => {
  const originalEnabled = env.TOOL_BROKER_ENABLED
  const originalConnectorReads = env.TOOL_BROKER_CONNECTOR_READS_ENABLED
  const originalIntentResolver = env.CHAT_TOOL_INTENT_RESOLVER_ENABLED
  const originalSessions = env.TOOL_BROKER_SESSIONS_ENABLED
  const originalContextBuilder = env.CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED
  const originalWorkPlanner = env.WORKPLANNER_RESEARCH_ENABLED

  function enableHarnessFeature() {
    env.TOOL_BROKER_ENABLED = true
    env.TOOL_BROKER_CONNECTOR_READS_ENABLED = true
    env.CHAT_TOOL_INTENT_RESOLVER_ENABLED = true
    env.TOOL_BROKER_SESSIONS_ENABLED = true
    env.CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED = true
    env.WORKPLANNER_RESEARCH_ENABLED = true
  }

  const PROBE_FAILURE = 'canceling statement due to statement timeout'

  function throwingDb() {
    return {
      executeQuery: async () => {
        throw new Error(PROBE_FAILURE)
      },
      selectFrom: () => {
        throw new Error(PROBE_FAILURE)
      },
    } as any
  }

  function readyDb() {
    return {
      executeQuery: async () => ({
        rows: [{ ready: true, broker_ready: true, workplanner_ready: true }],
      }),
      selectFrom: () => ({
        select: () => ({ where: () => ({ executeTakeFirst: async () => undefined }) }),
      }),
    } as any
  }

  afterEach(() => {
    env.TOOL_BROKER_ENABLED = originalEnabled
    env.TOOL_BROKER_CONNECTOR_READS_ENABLED = originalConnectorReads
    env.CHAT_TOOL_INTENT_RESOLVER_ENABLED = originalIntentResolver
    env.TOOL_BROKER_SESSIONS_ENABLED = originalSessions
    env.CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED = originalContextBuilder
    env.WORKPLANNER_RESEARCH_ENABLED = originalWorkPlanner
  })

  it('separates a determined answer from a probe that could not answer', async () => {
    enableHarnessFeature()
    const answered = await getToolBrokerHarnessReadiness(readyDb())
    const absentSchema = await getToolBrokerHarnessReadiness({
      executeQuery: async () => ({ rows: [{ ready: false }] }),
    } as any)
    const threw = await getToolBrokerHarnessReadiness(throwingDb())

    expect(answered.probe_status).toBe('determined')
    expect(answered.probe_error).toBeNull()
    /* A schema that is genuinely absent is an answer, not an unknown. */
    expect(absentSchema.probe_status).toBe('determined')
    expect(absentSchema.ready).toBe(false)
    expect(threw.probe_status).toBe('undetermined')
    expect(threw.probe_error).toContain(PROBE_FAILURE)
  })

  it('keeps an enabled capability available when the probe could not answer', async () => {
    enableHarnessFeature()
    const harness = await getToolBrokerHarnessReadiness(throwingDb())
    const brief = await getToolBrokerBriefReadiness(throwingDb())

    /*
     * Fail open, because the enforcement point is elsewhere: every Tool Broker tool re-checks
     * readiness at execution and fails typed, so an advertised-but-broken tool yields an explicit
     * error the model can report. A withheld tool yields an assistant improvising around a sense
     * she does not know she lost.
     */
    expect(harness.ready).toBe(true)
    expect(brief.ready).toBe(true)
    /* Availability under uncertainty is not a claim that the schema was seen. */
    expect(harness.schema_ready).toBe(false)
    expect(brief.schema_ready).toBe(false)
  })

  it('still withholds when the feature is deliberately disabled and the probe throws', async () => {
    enableHarnessFeature()
    env.TOOL_BROKER_ENABLED = false
    const harness = await getToolBrokerHarnessReadiness(throwingDb())
    const brief = await getToolBrokerBriefReadiness(throwingDb())

    /* Env gates cannot throw, so this half stays a determined deployment decision. */
    expect(harness.feature_enabled).toBe(false)
    expect(harness.ready).toBe(false)
    expect(brief.ready).toBe(false)
    /* ...and the unknown is still reported rather than hidden behind the disabled flag. */
    expect(harness.probe_status).toBe('undetermined')
  })

  it('stops overwriting the brief feature flag it still knows', async () => {
    enableHarnessFeature()
    const brief = await getToolBrokerBriefReadiness(throwingDb())

    /*
     * The old catch returned `feature_enabled: false`, destroying the one fact the probe still had
     * and making an infrastructure fault read as "the operator turned briefs off".
     */
    expect(brief.feature_enabled).toBe(true)
    expect(brief.unavailable_reason).toBeNull()
  })

  it('keeps the three chat tools in scope when the probe throws', async () => {
    enableHarnessFeature()
    const harness = await getToolBrokerHarnessReadiness(throwingDb())
    const brief = await getToolBrokerBriefReadiness(throwingDb())
    const names = getCanonicalAgentChatToolDefinitions({
      toolBrokerHarnessReady: harness.ready,
      toolBrokerBriefReady: brief.ready,
    }).map((tool) => tool.name)

    for (const tool of ['connected_system_read', 'connected_result_read', 'source_summary_create']) {
      expect(names, `${tool} was deleted by a probe that never answered`).toContain(tool)
    }
  })

  it('records the withheld half of the scope decision when a capability is genuinely off', () => {
    const resolution = getCanonicalAgentChatToolSurface({
      toolBrokerHarnessReady: false,
      toolBrokerBriefReady: false,
    })
    const record = buildWithheldToolScopeRecord(resolution.gatedTools, [
      { capability: 'tool_broker_harness', probe_status: 'determined', decision: 'withheld' },
    ])
    const withheldNames = record.withheld_tools.map((tool) => tool.name)

    for (const tool of ['connected_system_read', 'connected_result_read', 'source_summary_create']) {
      expect(withheldNames).toContain(tool)
    }
    /* Every withheld tool carries a reason; the scope snapshot is what a reader later reads. */
    for (const tool of record.withheld_tools) {
      expect(tool.status).toBe('withheld')
      expect(tool.reason.length).toBeGreaterThan(0)
      expect(tool.message.length).toBeGreaterThan(0)
    }
    expect(record.capability_probes).toHaveLength(1)
    /*
     * Deliberately a sibling key, never merged into `tools`:
     * `AgentSessionService.getToolRegistry` derives `snapshotToolKeys` from `tools` and uses it to
     * suppress a real diagnostic.
     */
    expect(Object.keys(record).sort()).toEqual(['capability_probes', 'withheld_tools'])
  })

  it('says nothing when nothing was withheld', () => {
    const resolution = getCanonicalAgentChatToolSurface({
      toolBrokerHarnessReady: true,
      toolBrokerBriefReady: true,
    })
    const record = buildWithheldToolScopeRecord(resolution.gatedTools)
    const gatedNames = record.withheld_tools.map((tool) => tool.name)

    for (const tool of ['connected_system_read', 'connected_result_read', 'source_summary_create']) {
      expect(gatedNames).not.toContain(tool)
    }
  })
})
