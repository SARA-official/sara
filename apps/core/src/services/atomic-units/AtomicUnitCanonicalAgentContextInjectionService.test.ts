import { describe, expect, it, vi } from 'vitest'

import {
  AtomicUnitCanonicalAgentContextInjectionService,
  type AtomicUnitCanonicalAgentContextInput,
} from './AtomicUnitCanonicalAgentContextInjectionService'
import { canonicalAgentInjectionCoverage } from './AtomicUnitCanonicalAgentInjectionDisclosure'
import type { AtomicUnitConsumerRouteDecision } from './AtomicUnitConsumerRoutingService'
import { ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA } from './AtomicUnitRolloutService'
import { CanonicalAgentContextBuilder } from '../../toolbroker/harness/CanonicalAgentContextBuilder'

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
    cohort: 'control',
    primary_read: primaryRead,
    shadow_read_enabled: false,
    fallback_allowed: false,
    rollout: {
      schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
      tenant_id: 'tenant-1',
      capability_id: 'atomic-units.canonical-agent-context',
      capability_version: '1.0.0',
      stage: enabled ? 'default' : 'disabled',
      enabled,
      shadow_evaluation_enabled: false,
      fixture_evaluation_enabled: false,
      materialization_enabled: enabled,
      consumer_read_enabled: enabled,
      fallback_allowed: false,
      emergency_disabled: false,
      decision_id: enabled ? 'decision-1' : null,
      decision_revision: enabled ? '1' : null,
      scorecard_id: enabled ? 'scorecard-1' : null,
      scorecard_input_hash: enabled ? 'scorecard-hash-1' : null,
      state: enabled ? 'decision_applied' : 'decision_missing',
      reason: 'test route',
    },
  }
}

const context: AtomicUnitCanonicalAgentContextInput = {
  schema: 'sara.atomic-context-result.v1',
  units: [
    {
      unit_id: 'unit-1',
      label_key: 'decision.current',
      rendered_value: 'Use option A.',
      trust: 'user_context',
      source_refs: ['message:1'],
    },
    {
      unit_id: 'unit-without-lineage',
      label_key: 'decision.current',
      rendered_value: 'Unsupported.',
      trust: 'system_derived',
      source_refs: [],
    },
  ],
  contradictions: [
    {
      contradiction_group_id: 'conflict-1',
      rendered_values: ['Option A', 'Option B'],
      source_refs: ['message:1', 'message:2'],
    },
  ],
  coverage: { status: 'partial', limitations: ['SOURCE_POLICY_FILTERED'] },
  omissions: { total_count: 3 },
  continuation_ref: 'next-1',
}

describe('AtomicUnitCanonicalAgentContextInjectionService', () => {
  it('is empty when the exact C11 route is not Atomic-primary', async () => {
    const service = new AtomicUnitCanonicalAgentContextInjectionService({
      resolve: vi.fn().mockResolvedValue(route('legacy')),
    })

    const result = await service.build({
      tenant_id: 'tenant-1',
      cohort: 'control',
      prompt_budget_chars: 48_000,
      context,
    })

    expect(result).toMatchObject({ enabled: false, items: [], omitted_unit_count: 2 })
  })

  it('does no context read while the exact C11 route is disabled', async () => {
    const readContext = vi.fn()
    const service = new AtomicUnitCanonicalAgentContextInjectionService({
      resolve: vi.fn().mockResolvedValue(route('legacy')),
    })

    const result = await service.buildFromReader({
      tenant_id: 'tenant-1',
      cohort: 'control',
      prompt_budget_chars: 48_000,
      read_context: readContext,
    })

    expect(result).toMatchObject({ enabled: false, items: [] })
    expect(readContext).not.toHaveBeenCalled()
  })

  it('preserves trust, source lineage, contradictions, coverage, and omissions within 25 percent', async () => {
    const service = new AtomicUnitCanonicalAgentContextInjectionService({
      resolve: vi.fn().mockResolvedValue(route('atomic')),
    })

    const result = await service.build({
      tenant_id: 'tenant-1',
      cohort: 'canary',
      prompt_budget_chars: 48_000,
      context,
    })

    expect(result.enabled).toBe(true)
    expect(result.included_unit_count).toBe(1)
    expect(result.omitted_unit_count).toBe(1)
    expect(result.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'verified_fact',
          trust: 'user_context',
          refs: ['atomic_unit:unit-1', 'message:1'],
        }),
        expect.objectContaining({
          kind: 'warning',
          content: expect.stringContaining('conflict-1'),
        }),
        expect.objectContaining({
          kind: 'coverage',
          content: expect.stringContaining('SOURCE_POLICY_FILTERED'),
        }),
        expect.objectContaining({ kind: 'reference', content: expect.stringContaining('3') }),
      ])
    )
    const rendered = new CanonicalAgentContextBuilder().build({
      baseSystemPrompt: '',
      verifiedFacts: [],
      contextItems: result.items,
    })
    expect(rendered.estimated_char_count).toBeLessThanOrEqual(12_000)
    expect(result).toMatchObject({
      prompt_budget_cap_chars: 12_000,
      rollout_cell_id: 'au5.c11.canonical-agent-context.v1',
      fallback_reason: null,
    })
    /* AU5 C13-a G8: what is persisted is the cap that was APPLIED, not a constant restated. */
    expect(canonicalAgentInjectionCoverage(result).prompt_budget_cap_chars).toBe(
      Math.min(12_000, Math.trunc(48_000 * 0.25))
    )
  })

  /*
   * AU5 C13-a G8 -- cost.
   *
   * Two claims, both about money. The injection never calls a provider: it is prompt composition
   * over context the caller already holds, so the only collaborator it has is the route resolver.
   * And the bundle can never take more than a quarter of the prompt, capped at 12k characters --
   * `min(12_000, prompt_budget_chars * 0.25)` -- with the applied cap persisted verbatim so an
   * operator reading the run row sees the number that actually bound the turn.
   */
  describe('the cost of one injection', () => {
    it('adds no provider call', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
      const resolve = vi.fn().mockResolvedValue(route('atomic'))
      const service = new AtomicUnitCanonicalAgentContextInjectionService({ resolve })

      const result = await service.build({
        tenant_id: 'tenant-1',
        cohort: 'canary',
        prompt_budget_chars: 48_000,
        context,
      })

      expect(result.enabled).toBe(true)
      expect(fetchSpy).not.toHaveBeenCalled()
      /* The route resolver is the ONLY collaborator the service is given, and it is read once. */
      expect(resolve).toHaveBeenCalledTimes(1)
      fetchSpy.mockRestore()
    })

    it.each([
      [20_000, 5_000],
      [48_000, 12_000],
      [400_000, 12_000],
      [0, 0],
    ])(
      'holds a %i-character prompt budget to a %i-character bundle, and persists that cap',
      async (promptBudgetChars, expectedCap) => {
        const service = new AtomicUnitCanonicalAgentContextInjectionService({
          resolve: vi.fn().mockResolvedValue(route('atomic')),
        })

        const result = await service.build({
          tenant_id: 'tenant-1',
          cohort: 'canary',
          prompt_budget_chars: promptBudgetChars,
          context,
        })

        expect(expectedCap).toBe(Math.min(12_000, Math.trunc(promptBudgetChars * 0.25)))
        expect(result.prompt_budget_cap_chars).toBe(expectedCap)
        expect(canonicalAgentInjectionCoverage(result).prompt_budget_cap_chars).toBe(expectedCap)

        /* A zero cap admits nothing at all; above it the whole bundle stays inside the cap. */
        expect(result.items.length > 0).toBe(expectedCap > 0)
        if (expectedCap > 0) {
          const rendered = new CanonicalAgentContextBuilder().build({
            baseSystemPrompt: '',
            verifiedFacts: [],
            contextItems: result.items,
          })
          expect(rendered.estimated_char_count).toBeLessThanOrEqual(expectedCap)
        }
      }
    )
  })

  it('discards loaded context when the rollout fence changes before injection', async () => {
    const routing = {
      resolve: vi
        .fn()
        .mockResolvedValueOnce(route('atomic'))
        .mockResolvedValueOnce(route('legacy')),
    }
    const service = new AtomicUnitCanonicalAgentContextInjectionService(routing)

    const result = await service.buildFromReader({
      tenant_id: 'tenant-1',
      cohort: 'control',
      prompt_budget_chars: 48_000,
      read_context: vi.fn().mockResolvedValue(context),
    })

    expect(result).toMatchObject({
      enabled: false,
      items: [],
      fallback_reason: 'ATOMIC_ROLLOUT_STALE',
      rollout_stage: 'disabled',
    })
  })

  it('retains contradiction and coverage metadata ahead of ordinary units under pressure', async () => {
    const service = new AtomicUnitCanonicalAgentContextInjectionService({
      resolve: vi.fn().mockResolvedValue(route('atomic')),
    })
    const crowded: AtomicUnitCanonicalAgentContextInput = {
      ...context,
      units: Array.from({ length: 20 }, (_, index) => ({
        unit_id: `unit-${index}`,
        label_key: 'decision.current',
        rendered_value: 'x'.repeat(1_500),
        trust: 'system_derived' as const,
        source_refs: [`message:${index}:${'r'.repeat(1_000)}`],
      })),
    }

    const result = await service.build({
      tenant_id: 'tenant-1',
      cohort: 'control',
      prompt_budget_chars: 8_000,
      context: crowded,
    })

    expect(result.items.some((item) => item.kind === 'warning')).toBe(true)
    expect(result.items.some((item) => item.kind === 'coverage')).toBe(true)
    const rendered = new CanonicalAgentContextBuilder().build({
      baseSystemPrompt: '',
      verifiedFacts: [],
      contextItems: result.items,
    })
    expect(rendered.estimated_char_count).toBeLessThanOrEqual(2_000)
  })

  it('injects historical events with explicit event lineage', async () => {
    const service = new AtomicUnitCanonicalAgentContextInjectionService({
      resolve: vi.fn().mockResolvedValue(route('atomic')),
    })
    const result = await service.build({
      tenant_id: 'tenant-1',
      cohort: 'canary',
      prompt_budget_chars: 48_000,
      context: {
        ...context,
        schema: 'sara.atomic-context-result.v2',
        events: [
          {
            event_id: 'event-1',
            observed_at: '2026-07-12T10:00:00.000Z',
            label_key: 'chat.user_correction',
            rendered_value: 'Use the corrected value.',
            trust: 'user_context',
            source_refs: ['message:corrected'],
          },
        ],
      },
    })

    expect(result.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'verified_fact',
          content: expect.stringContaining('historical_event'),
          refs: ['atomic_event:event-1', 'message:corrected'],
        }),
      ])
    )
  })

  it('keeps complete long current, historical, and contradiction content when the whole bundle fits', async () => {
    const service = new AtomicUnitCanonicalAgentContextInjectionService({
      resolve: vi.fn().mockResolvedValue(route('atomic')),
    })
    const current = `current-start ${'c'.repeat(2_400)} current-complete-tail`
    const historical = `history-start ${'h'.repeat(2_400)} history-complete-tail`
    const left = `left-start ${'l'.repeat(1_200)} left-complete-tail`
    const right = `right-start ${'r'.repeat(1_200)} right-complete-tail`
    const result = await service.build({
      tenant_id: 'tenant-1',
      cohort: 'control',
      prompt_budget_chars: 48_000,
      context: {
        ...context,
        omissions: { total_count: 0 },
        continuation_ref: null,
        units: [
          {
            unit_id: 'long-current',
            label_key: 'decision.current',
            rendered_value: current,
            trust: 'user_context',
            source_refs: ['message:current'],
          },
        ],
        events: [
          {
            event_id: 'long-history',
            observed_at: null,
            label_key: 'chat.user_correction',
            rendered_value: historical,
            trust: 'user_context',
            source_refs: ['message:history'],
          },
        ],
        contradictions: [
          {
            contradiction_group_id: 'long-conflict',
            rendered_values: [left, right],
            source_refs: ['message:left', 'message:right'],
          },
        ],
      },
    })

    expect(result.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          refs: ['atomic_unit:long-current', 'message:current'],
          content: `[decision.current] ${current}`,
        }),
        expect.objectContaining({
          refs: ['atomic_event:long-history', 'message:history'],
          content: `[historical_event] [chat.user_correction] ${historical}`,
        }),
        expect.objectContaining({
          kind: 'warning',
          content: `Unresolved contradiction long-conflict: ${left} | ${right}`,
        }),
      ])
    )
    expect(result).toMatchObject({
      included_unit_count: 1,
      omitted_item_count: 0,
      omitted_unit_count: 0,
    })
  })

  it('omits an oversized current fact whole and reports its omission', async () => {
    const service = new AtomicUnitCanonicalAgentContextInjectionService({
      resolve: vi.fn().mockResolvedValue(route('atomic')),
    })
    const oversized = `oversized-start ${'x'.repeat(13_000)} oversized-complete-tail`
    const survivor = `survivor-start ${'y'.repeat(2_400)} survivor-complete-tail`
    const result = await service.build({
      tenant_id: 'tenant-1',
      cohort: 'control',
      prompt_budget_chars: 48_000,
      context: {
        ...context,
        omissions: { total_count: 0 },
        continuation_ref: null,
        units: [
          {
            unit_id: 'too-large',
            label_key: 'decision.current',
            rendered_value: oversized,
            trust: 'user_context',
            source_refs: ['message:too-large'],
          },
          {
            unit_id: 'survivor',
            label_key: 'decision.other',
            rendered_value: survivor,
            trust: 'user_context',
            source_refs: ['message:survivor'],
          },
        ],
        events: [],
        contradictions: [],
      },
    })

    expect(result.items).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ content: expect.stringContaining('oversized-start') }),
      ])
    )
    expect(result.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          refs: ['atomic_unit:survivor', 'message:survivor'],
          content: `[decision.other] ${survivor}`,
        }),
      ])
    )
    expect(result).toMatchObject({
      included_unit_count: 1,
      omitted_item_count: 1,
      omitted_unit_count: 1,
      continuation_ref: null,
      prompt_budget_cap_chars: 12_000,
    })
    expect(canonicalAgentInjectionCoverage(result)).toMatchObject({
      omitted_item_count: 1,
      omitted_unit_count: 1,
      continuation_ref: null,
    })
    const prompt = new CanonicalAgentContextBuilder().build({
      baseSystemPrompt: '',
      verifiedFacts: [],
      contextItems: result.items,
    }).system_prompt
    expect(prompt).toContain('survivor-complete-tail')
    expect(prompt).toContain('"status":"partial"')
    expect(prompt).toContain('"prompt_budget_omissions":{"item_count":1,"current_fact_count":1')
    expect(prompt).not.toContain('oversized-start')
  })
})
