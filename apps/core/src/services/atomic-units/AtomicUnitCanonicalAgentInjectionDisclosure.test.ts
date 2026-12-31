import { describe, expect, it, vi } from 'vitest'

import { AtomicUnitCanonicalAgentContextHost } from './AtomicUnitCanonicalAgentContextHost'
import { AtomicUnitCanonicalAgentContextInjectionService } from './AtomicUnitCanonicalAgentContextInjectionService'
import type { AtomicUnitCanonicalAgentContextInjection } from './AtomicUnitCanonicalAgentContextInjectionService'
import {
  ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_COVERAGE_SCHEMA,
  canonicalAgentInjectionBrokerStatus,
  canonicalAgentInjectionCoverage,
  canonicalAgentInjectionIntent,
} from './AtomicUnitCanonicalAgentInjectionDisclosure'
import { ToolBrokerAtomicUnitChatContextRunRecorder } from './AtomicUnitChatContextBrokerRunRecorder'
import { AtomicUnitChatContextSemanticSource } from './AtomicUnitChatContextSemanticSource'
import type {
  AtomicUnitCanonicalAgentInjectionBrokerRunInput,
  AtomicUnitChatContextBrokerRunRecorder,
} from './AtomicUnitChatContextSemanticSource'
import type { AtomicUnitConsumerRouteDecision } from './AtomicUnitConsumerRoutingService'
import { ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA } from './AtomicUnitRolloutService'

function route(primaryRead: 'legacy' | 'atomic'): AtomicUnitConsumerRouteDecision {
  const enabled = primaryRead === 'atomic'
  return {
    schema: 'sara.atomic-unit-consumer-route.v1',
    tenant_id: 'tenant-1',
    cell: {
      cell_id: 'au5.c11.canonical-agent-context.v1',
      consumer_key: 'canonical-agent.context-builder',
      object_family: 'chat-context-subject',
      profile_key: 'canonical-agent.atomic-context.v1',
      label_key: 'atomic-unit.canonical-agent-context',
      source_class: 'current-policy-visible-lineage',
      capability_id: 'atomic-units.canonical-agent-context',
      capability_version: '1.0.0',
    },
    cohort: 'canary',
    primary_read: primaryRead,
    shadow_read_enabled: false,
    fallback_allowed: false,
    rollout: {
      schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
      tenant_id: 'tenant-1',
      capability_id: 'atomic-units.canonical-agent-context',
      capability_version: '1.0.0',
      stage: enabled ? 'canary_read' : 'disabled',
      enabled,
      shadow_evaluation_enabled: false,
      fixture_evaluation_enabled: false,
      materialization_enabled: enabled,
      consumer_read_enabled: enabled,
      fallback_allowed: false,
      emergency_disabled: false,
      decision_id: enabled ? 'decision-1' : null,
      decision_revision: enabled ? 'rev-7' : null,
      scorecard_id: null,
      scorecard_input_hash: null,
      state: enabled ? 'decision_applied' : 'decision_missing',
      reason: 'test route',
    },
  }
}

function injection(
  overrides: Partial<AtomicUnitCanonicalAgentContextInjection> = {}
): AtomicUnitCanonicalAgentContextInjection {
  return {
    schema: 'sara.atomic-unit-canonical-agent-context.v1',
    enabled: true,
    items: [
      {
        kind: 'verified_fact',
        trust: 'user_context',
        content: '[contact.role] Nora Sonntag is the head of operations.',
        refs: ['atomic_unit:unit-1'],
      },
    ],
    included_unit_count: 1,
    omitted_item_count: 2,
    omitted_unit_count: 3,
    continuation_ref: 'continuation-cursor-abcdef',
    prompt_budget_cap_chars: 12_000,
    rollout_cell_id: 'au5.c11.canonical-agent-context.v1',
    fallback_reason: null,
    rollout_cell: null,
    rollout_stage: 'canary_read',
    rollout_decision_revision: 'rev-7',
    ...overrides,
  }
}

describe('the canonical-agent injection coverage', () => {
  it('carries the nine disclosure fields the runtime loop used to discard', () => {
    expect(canonicalAgentInjectionCoverage(injection())).toEqual({
      schema: ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_COVERAGE_SCHEMA,
      scope: 'atomic_canonical_agent_injection',
      enabled: true,
      rollout_cell_id: 'au5.c11.canonical-agent-context.v1',
      rollout_stage: 'canary_read',
      rollout_decision_revision: 'rev-7',
      fallback_reason: null,
      included_unit_count: 1,
      omitted_item_count: 2,
      omitted_unit_count: 3,
      continuation_ref: 'continuation-cursor-abcdef',
      prompt_budget_cap_chars: 12_000,
    })
  })

  /*
   * G3. The coverage is content-free BY CONSTRUCTION rather than by scrubbing: nothing that is
   * derived from an item ever enters it. The item content below is deliberately distinctive so the
   * assertion fails loudly if a future field starts copying from `items`.
   */
  it('never carries item text, prompt text, or anything derived from them', () => {
    const serialized = JSON.stringify(canonicalAgentInjectionCoverage(injection()))

    expect(serialized).not.toContain('Nora Sonntag')
    expect(serialized).not.toContain('head of operations')
    expect(serialized).not.toContain('contact.role')
    expect(serialized).not.toContain('atomic_unit:unit-1')
    expect(Object.keys(JSON.parse(serialized)).sort()).toEqual([
      'continuation_ref',
      'enabled',
      'fallback_reason',
      'included_unit_count',
      'omitted_item_count',
      'omitted_unit_count',
      'prompt_budget_cap_chars',
      'rollout_cell_id',
      'rollout_decision_revision',
      'rollout_stage',
      'schema',
      'scope',
    ])
  })

  it('bounds the continuation cursor rather than storing whatever it was handed', () => {
    const coverage = canonicalAgentInjectionCoverage(
      injection({ continuation_ref: 'x'.repeat(5_000) })
    )

    expect(coverage.continuation_ref).toHaveLength(300)
  })

  it('reports a governed disabled decision as an outcome, never as a failure', () => {
    const coverage = canonicalAgentInjectionCoverage(
      injection({
        enabled: false,
        items: [],
        included_unit_count: 0,
        omitted_item_count: 0,
        omitted_unit_count: 0,
        continuation_ref: null,
        prompt_budget_cap_chars: 0,
        fallback_reason: null,
        rollout_stage: 'disabled',
        rollout_decision_revision: null,
      })
    )

    expect(coverage.enabled).toBe(false)
    expect(canonicalAgentInjectionBrokerStatus(coverage)).toBe('completed')
  })

  it('reports a named fallback as a failed run', () => {
    const coverage = canonicalAgentInjectionCoverage(
      injection({ enabled: false, fallback_reason: 'ATOMIC_ROUTE_UNAVAILABLE' })
    )

    expect(canonicalAgentInjectionBrokerStatus(coverage)).toBe('failed')
  })

  it('reports an injection that left something behind as partial', () => {
    expect(canonicalAgentInjectionBrokerStatus(canonicalAgentInjectionCoverage(injection()))).toBe(
      'partial'
    )
  })

  it('keeps the intent content-free as well', () => {
    const intent = canonicalAgentInjectionIntent({
      cohort: 'canary',
      prompt_budget_chars: 48_000,
      coverage: canonicalAgentInjectionCoverage(injection()),
    })

    expect(JSON.stringify(intent)).not.toContain('Nora Sonntag')
    expect(intent).toMatchObject({
      operation: 'atomic_canonical_agent_injection',
      cohort: 'canary',
      prompt_budget_chars: 48_000,
      prompt_budget_cap_chars: 12_000,
    })
  })
})

function fakeDb(subject: { id: string } | undefined) {
  const chain: Record<string, any> = {}
  chain.select = vi.fn(() => chain)
  for (const method of ['where', 'orderBy', 'limit']) chain[method] = vi.fn(() => chain)
  chain.executeTakeFirst = vi.fn(async () => subject)
  chain.execute = vi.fn(async () => (subject ? [subject] : []))
  return { selectFrom: vi.fn(() => chain) } as any
}

function recorderSpy() {
  const injectionRuns: AtomicUnitCanonicalAgentInjectionBrokerRunInput[] = []
  const recorder: AtomicUnitChatContextBrokerRunRecorder = {
    record: vi.fn(async () => 'semantic-run-1'),
    recordCanonicalAgentInjection: vi.fn(async (input) => {
      injectionRuns.push(input as AtomicUnitCanonicalAgentInjectionBrokerRunInput)
      return 'injection-run-1'
    }),
    attachAgentSessionRun: vi.fn(async () => {}),
  }
  return { recorder, injectionRuns }
}

describe('the production recorder reports its own failure to a real sink', () => {
  /*
   * The report existed; the receiver did not. `forDatabase(db)` handed the constructor `undefined`,
   * which fell through to `silentTelemetry`, so a failed Broker run was dropped without a line
   * anywhere -- and a Broker run that was never written is exactly the record nobody can go
   * looking for afterwards. The factory now defaults to the console sink.
   */
  it('writes a structured warning when the injection run cannot be recorded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    /* An empty db makes ToolBrokerRunService.create throw on its first call, which is the shape of
       every real failure here: the run row never came into existence. */
    const recorder = ToolBrokerAtomicUnitChatContextRunRecorder.forDatabase({} as never)

    const runId = await recorder.recordCanonicalAgentInjection({
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      agent_session_id: null,
      agent_session_run_id: null,
      capability_id: 'atomic-units.canonical-agent-context',
      capability_version: '1.0.0',
      status: 'completed',
      status_message: 'atomic canonical-agent injection disabled at disabled',
      intent: { operation: 'atomic_canonical_agent_injection' },
      coverage: canonicalAgentInjectionCoverage(injection()),
    })

    expect(runId).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    const [message, fields] = warn.mock.calls[0] as [string, Record<string, unknown>]
    expect(message).toBe('atomic canonical-agent injection Broker run could not be recorded')
    expect(fields).toMatchObject({
      tenant_id: 'tenant-1',
      capability_id: 'atomic-units.canonical-agent-context',
    })
    /* Content-free: an error NAME and the driver CODE, never a message, and nothing from the
       items. `stage` says which of the two calls failed -- `create` here, so there is no run id to
       carry: the row never came into existence. */
    expect(JSON.stringify(fields)).not.toContain('Nora Sonntag')
    expect(Object.keys(fields).sort()).toEqual([
      'adapter_key',
      'capability_id',
      'error_code',
      'error_name',
      'stage',
      'tenant_id',
    ])
    expect(fields.stage).toBe('create')
    warn.mockRestore()
  })

  it('still routes a chat-context run failure to the same sink', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const recorder = ToolBrokerAtomicUnitChatContextRunRecorder.forDatabase({} as never)

    await recorder.record({
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      agent_session_id: null,
      agent_session_run_id: null,
      capability_id: 'atomic-units.chat-context-tier3',
      capability_version: '1.0.0',
      status: 'completed',
      intent: {},
      coverage: {
        schema: 'sara.atomic-unit-chat-context-coverage.v1',
        scope: 'atomic_semantic',
        status: 'complete',
        consumer_key: 'chat-context',
        returned_count: 1,
        examined_count: 1,
        omitted_count: 0,
        has_more: false,
        limitations: [],
        selectors: {},
        fallback_reason: null,
        trace_ref: null,
      },
    })

    expect(warn).toHaveBeenCalledWith(
      'atomic chat-context Broker run could not be recorded',
      expect.objectContaining({ capability_id: 'atomic-units.chat-context-tier3' })
    )
    warn.mockRestore()
  })
})

describe('the host records one injection run per turn', () => {
  /*
   * The path that has nothing else to say. `read_context` is never called when the route is not
   * Atomic-primary, so C11's semantic run does not exist here -- this run is the ONLY record that
   * the turn considered the cell at all.
   */
  it('records the envelope on the disabled path, where no read ever happens', async () => {
    const { recorder, injectionRuns } = recorderSpy()
    const semantic = new AtomicUnitChatContextSemanticSource({
      routing: { resolve: vi.fn().mockResolvedValue(route('legacy')) },
      facade: { resolve: vi.fn() },
      brokerRuns: recorder,
    })
    const host = new AtomicUnitCanonicalAgentContextHost(
      fakeDb({ id: 'object-ref-1' }),
      semantic,
      new AtomicUnitCanonicalAgentContextInjectionService({
        resolve: vi.fn().mockResolvedValue(route('legacy')),
      })
    )

    const loaded = await host.load({
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      chat_thread_id: 'thread-1',
      cohort: 'canary',
      prompt_budget_chars: 48_000,
    })

    expect(loaded.enabled).toBe(false)
    expect(loaded.broker_run_id).toBeNull()
    expect(loaded.injection_run_id).toBe('injection-run-1')
    expect(injectionRuns).toHaveLength(1)
    expect(injectionRuns[0]).toMatchObject({
      capability_id: 'atomic-units.canonical-agent-context',
      capability_version: '1.0.0',
      status: 'completed',
      coverage: {
        enabled: false,
        rollout_cell_id: 'au5.c11.canonical-agent-context.v1',
        rollout_stage: 'disabled',
      },
    })
  })

  /* A recorder outage is a lost disclosure, never a lost turn. */
  it('completes the turn when the recorder cannot write', async () => {
    const semantic = new AtomicUnitChatContextSemanticSource({
      routing: { resolve: vi.fn().mockResolvedValue(route('legacy')) },
      facade: { resolve: vi.fn() },
      brokerRuns: {
        record: vi.fn(async () => null),
        recordCanonicalAgentInjection: vi.fn(async () => null),
        attachAgentSessionRun: vi.fn(async () => {}),
      },
    })
    const host = new AtomicUnitCanonicalAgentContextHost(
      fakeDb({ id: 'object-ref-1' }),
      semantic,
      new AtomicUnitCanonicalAgentContextInjectionService({
        resolve: vi.fn().mockResolvedValue(route('legacy')),
      })
    )

    const loaded = await host.load({
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      chat_thread_id: 'thread-1',
      cohort: 'canary',
      prompt_budget_chars: 48_000,
    })

    expect(loaded.injection_run_id).toBeNull()
    expect(loaded.items).toEqual([])
  })

  /*
   * The failure path the `resolves null` case above does NOT cover.
   *
   * A rejecting recorder used to take its rejection out of `load()`, into the `.catch(() => null)`
   * that `loop.ts:388` wraps the host in, and the loop then composed the prompt from
   * `atomicInjection?.enabled ? [...items] : []` -- i.e. a Broker outage silently DELETED the
   * verified facts the injection had already built. The facts belong to the turn; only the
   * disclosure belongs to the recorder.
   */
  it('keeps the verified facts in the prompt when the recorder rejects', async () => {
    const recordCanonicalAgentInjection = vi.fn(async () => {
      throw new Error('tool_broker_run insert failed')
    })
    const semantic = {
      resolveSemantic: vi.fn(async () => ({
        outcome: null,
        fallback_reason: null,
        broker_run_id: null,
      })),
      attachAgentSessionRun: vi.fn(async () => {}),
      recordCanonicalAgentInjection,
    }
    const host = new AtomicUnitCanonicalAgentContextHost(
      fakeDb({ id: 'object-ref-1' }),
      semantic,
      new AtomicUnitCanonicalAgentContextInjectionService({
        resolve: vi.fn().mockResolvedValue(route('atomic')),
      })
    )

    const loaded = await host.load({
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      chat_thread_id: 'thread-1',
      cohort: 'canary',
      prompt_budget_chars: 48_000,
    })

    expect(recordCanonicalAgentInjection).toHaveBeenCalledTimes(1)
    /* What the loop composes the prompt from survives the rejection intact. */
    expect(loaded.enabled).toBe(true)
    expect(loaded.items.length).toBeGreaterThan(0)
    expect(loaded.prompt_budget_cap_chars).toBe(12_000)
    /* Only the disclosure is lost, and it is lost as a NAMED state, not as silence. */
    expect(loaded.injection_run_id).toBeNull()
  })

  /* A recorder that throws synchronously never produces a promise to attach a handler to. */
  it('keeps the verified facts in the prompt when the recorder throws synchronously', async () => {
    const semantic = {
      resolveSemantic: vi.fn(async () => ({
        outcome: null,
        fallback_reason: null,
        broker_run_id: null,
      })),
      attachAgentSessionRun: vi.fn(async () => {}),
      recordCanonicalAgentInjection: vi.fn(() => {
        throw new Error('recorder exploded before returning a promise')
      }) as unknown as AtomicUnitChatContextSemanticSource['recordCanonicalAgentInjection'],
    }
    const host = new AtomicUnitCanonicalAgentContextHost(
      fakeDb({ id: 'object-ref-1' }),
      semantic,
      new AtomicUnitCanonicalAgentContextInjectionService({
        resolve: vi.fn().mockResolvedValue(route('atomic')),
      })
    )

    const loaded = await host.load({
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      chat_thread_id: 'thread-1',
      cohort: 'canary',
      prompt_budget_chars: 48_000,
    })

    expect(loaded.enabled).toBe(true)
    expect(loaded.items.length).toBeGreaterThan(0)
    expect(loaded.injection_run_id).toBeNull()
  })

  /* A recorder written before C13-a simply records no injection run; nothing throws. */
  it('tolerates a recorder that does not implement the injection run at all', async () => {
    const semantic = new AtomicUnitChatContextSemanticSource({
      routing: { resolve: vi.fn().mockResolvedValue(route('legacy')) },
      facade: { resolve: vi.fn() },
      brokerRuns: {
        record: vi.fn(async () => null),
        attachAgentSessionRun: vi.fn(async () => {}),
      },
    })
    const host = new AtomicUnitCanonicalAgentContextHost(
      fakeDb({ id: 'object-ref-1' }),
      semantic,
      new AtomicUnitCanonicalAgentContextInjectionService({
        resolve: vi.fn().mockResolvedValue(route('legacy')),
      })
    )

    await expect(
      host.load({
        tenant_id: 'tenant-1',
        user_id: 'user-1',
        chat_thread_id: 'thread-1',
        cohort: 'canary',
        prompt_budget_chars: 48_000,
      })
    ).resolves.toMatchObject({ injection_run_id: null })
  })
})
