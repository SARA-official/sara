import { afterEach, describe, expect, it, vi } from 'vitest'
import { coreIntentSchema } from '../../coreengine/intents/schemas'
import { buildPlanFromIntent } from '../../coreengine/planner/buildPlan'
import { actionPlanSchema } from '../../coreengine/planner/actionSchemas'
import { computePolicyDecision } from '../../coreengine/policy/policyEngine'
import { DEFAULT_POLICY_MATRIX } from '../../coreengine/policy/policyMatrix'
import { executePlan } from '../../coreengine/executor/executePlan'
import type { ResolvedCoreContext } from '../../coreengine/types'
import {
  entitySchemaService,
  type EntityTypeSchemaResult,
} from '../../services/EntitySchemaService'
import {
  measuredSites as measureRegistrationSites,
  missingRegistrations,
  REGISTRATION_SITE_NAMES,
  type RegistrationSites,
  withRegistrationRemoved,
} from './brd3-intent-registration-probe'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const agentId = '33333333-3333-4333-8333-333333333333'
const hatId = '44444444-4444-4444-8444-444444444444'
const entityTypeId = '55555555-5555-4555-8555-555555555555'
const fieldId = '66666666-6666-4666-8666-666666666666'

/**
 * The BRD3 schema intent set, frozen in `docs/plans/boards/BRD3-entity-and-field-contract.md`.
 *
 * These are seven of the thirteen; the six value and record intents belong to the later slices and
 * carry the `instant` tier the seven landed BRD2 Board intents use.
 */
const BRD3_SCHEMA_INTENTS = [
  'boards.entity_types.create',
  'boards.entity_types.update',
  'boards.entity_types.archive',
  'boards.fields.create',
  'boards.fields.update',
  'boards.fields.archive',
  'boards.field_options.replace',
] as const

type Brd3SchemaIntent = (typeof BRD3_SCHEMA_INTENTS)[number]

const SAMPLE_PAYLOADS: Record<Brd3SchemaIntent, Record<string, unknown>> = {
  'boards.entity_types.create': {
    key: 'invoice',
    name_singular: 'Invoice',
    name_plural: 'Invoices',
    confirmed: true,
    expected_schema_version: 0,
  },
  'boards.entity_types.update': {
    entity_type_id: entityTypeId,
    name_singular: 'Invoice',
    confirmed: true,
    expected_schema_version: 1,
  },
  'boards.entity_types.archive': {
    entity_type_id: entityTypeId,
    confirmed: true,
    expected_schema_version: 1,
  },
  'boards.fields.create': {
    entity_type_id: entityTypeId,
    key: 'amount',
    name: 'Amount',
    field_type: 'number',
    scope: 'object',
    confirmed: true,
    expected_schema_version: 1,
  },
  'boards.fields.update': {
    field_id: fieldId,
    name: 'Amount due',
    confirmed: true,
    expected_schema_version: 1,
  },
  'boards.fields.archive': { field_id: fieldId, confirmed: true, expected_schema_version: 1 },
  'boards.field_options.replace': {
    field_id: fieldId,
    options: [{ key: 'open', label: 'Open' }],
    confirmed: true,
    expected_schema_version: 1,
  },
}

/**
 * The four sites, measured by the shared detector in `brd3-intent-registration-probe.ts`.
 *
 * The detector was extracted there when the value half of the BRD3 intent set landed, so the seven
 * schema intents and the six value intents are judged by the same instrument. It derives each
 * site's set from what the runtime does — a rejected discriminator, a thrown planner, an absent
 * matrix key — rather than from a constant this file keeps.
 */
function measuredSites(executorRouted: ReadonlySet<string>): RegistrationSites {
  return measureRegistrationSites(BRD3_SCHEMA_INTENTS, SAMPLE_PAYLOADS, executorRouted)
}

const context: ResolvedCoreContext = {
  tenant_id: tenantId,
  hat_id: hatId,
  actor: { type: 'user', id: userId },
  principal: { type: 'human', id: userId },
}

function schemaResult(): EntityTypeSchemaResult {
  return {
    entity_type: {
      id: entityTypeId,
      key: 'invoice',
      name_singular: 'Invoice',
      name_plural: 'Invoices',
      description: null,
      icon: null,
      color: null,
      entity_kind: 'custom',
      backing_type: 'generic_record',
      backing_object_type: null,
      backing_table: null,
      title_field_id: null,
      schema_version: 2,
      status: 'active',
      archived_at: null,
    },
    fields: [],
    disclosure: {
      entity_type_key: 'invoice',
      resolved: true,
      adapter_table_present: null,
      retired_field_keys: [],
      unavailable_reason: null,
    },
    storage_present: true,
    mode: 'schema',
  }
}

const SERVICE_METHOD: Record<Brd3SchemaIntent, keyof typeof entitySchemaService> = {
  'boards.entity_types.create': 'createEntityType',
  'boards.entity_types.update': 'updateEntityType',
  'boards.entity_types.archive': 'archiveEntityType',
  'boards.fields.create': 'createField',
  'boards.fields.update': 'updateField',
  'boards.fields.archive': 'archiveField',
  'boards.field_options.replace': 'replaceFieldOptions',
}

function stubEverySchemaMethod() {
  const spies = {} as Record<Brd3SchemaIntent, ReturnType<typeof vi.spyOn>>
  for (const intent of BRD3_SCHEMA_INTENTS) {
    spies[intent] = vi
      .spyOn(entitySchemaService, SERVICE_METHOD[intent] as never)
      .mockResolvedValue(schemaResult() as never) as never
  }
  return spies
}

async function routeThroughExecutor(
  intent: Brd3SchemaIntent,
  overrides: {
    source?: string
    actorType?: 'user' | 'agent' | 'system'
    principalType?: 'human' | 'agent' | 'system'
    lane?: 'chat' | 'execution' | 'advisor'
    gate?: 'instant' | 'confirm'
  } = {}
) {
  const parsed = coreIntentSchema.parse({ intent, payload: SAMPLE_PAYLOADS[intent] })
  const plan = actionPlanSchema.parse(buildPlanFromIntent(parsed))
  return executePlan({
    context: {
      ...context,
      actor: {
        type: overrides.actorType ?? 'user',
        id: overrides.actorType === 'agent' ? agentId : userId,
      },
      principal: {
        type: overrides.principalType ?? 'human',
        id: overrides.principalType === 'agent' ? agentId : userId,
      },
    },
    plan,
    gate: overrides.gate ?? 'instant',
    traceId: `brd3-${intent}`,
    source: overrides.source ?? 'ui',
    lane: overrides.lane ?? 'execution',
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('BRD3 schema intents are registered in all four sites', () => {
  it('routes all seven through the executor and calls exactly its own service method', async () => {
    const spies = stubEverySchemaMethod()
    for (const intent of BRD3_SCHEMA_INTENTS) {
      const result = await routeThroughExecutor(intent)
      expect(result.execution, intent).toEqual({ status: 'executed', mutation_count: 1 })
      expect(
        result.data.some((item) => (item as { type?: string }).type === `${intent}.result`)
      ).toBe(true)
      expect(spies[intent], intent).toHaveBeenCalledTimes(1)
    }
  })

  it('carries every one of the seven in every one of the five registration points', async () => {
    stubEverySchemaMethod()
    const routed = new Set<string>()
    for (const intent of BRD3_SCHEMA_INTENTS) {
      try {
        await routeThroughExecutor(intent)
        routed.add(intent)
      } catch {
        // An unregistered action reaches the executor's `default` branch and throws
        // `Unhandled core action type`, so the intent simply never enters the set.
      }
    }
    expect(missingRegistrations([...BRD3_SCHEMA_INTENTS], measuredSites(routed))).toEqual({})
  })

  /**
   * The opposite pole.
   *
   * The assertion above passes for a detector that always returns `{}`, so the same detector is run
   * against a site map with one intent deliberately removed from one site at a time. Thirty-five
   * removals (five registration points x seven intents), thirty-five reports naming exactly the
   * removed pair: the detector fires.
   */
  it('reports the exact site when one registration is removed', async () => {
    stubEverySchemaMethod()
    const routed = new Set<string>(BRD3_SCHEMA_INTENTS)
    const real = measuredSites(routed)
    const siteNames = REGISTRATION_SITE_NAMES

    for (const site of siteNames) {
      for (const intent of BRD3_SCHEMA_INTENTS) {
        const broken = withRegistrationRemoved(real, site, intent)
        expect(
          missingRegistrations([...BRD3_SCHEMA_INTENTS], broken),
          `removing ${intent} from ${site}`
        ).toEqual({ [intent]: [site] })
      }
    }
  })

  it('gives every schema intent a non-instant policy tier, and every one of them confirm', () => {
    for (const intent of BRD3_SCHEMA_INTENTS) {
      expect(DEFAULT_POLICY_MATRIX[intent], intent).not.toBe('instant')
      expect(DEFAULT_POLICY_MATRIX[intent], intent).toBe('confirm')
      const decision = computePolicyDecision(
        coreIntentSchema.parse({ intent, payload: SAMPLE_PAYLOADS[intent] })
      )
      expect(decision, intent).toEqual({ gate: 'confirm', reason: `default:${intent}` })
    }
  })

  /**
   * The opposite pole for the tier assertion: the seven landed BRD2 Board intents are still
   * `instant`, so the test above is measuring the BRD3 tier rather than a matrix in which nothing
   * is `instant` any more.
   */
  it('leaves the seven landed BRD2 Board intents on the instant tier', () => {
    expect(DEFAULT_POLICY_MATRIX).toMatchObject({
      'boards.create': 'instant',
      'boards.update': 'instant',
      'boards.archive': 'instant',
      'boards.scopes.replace': 'instant',
      'boards.memberships.explicit.set': 'instant',
      'boards.memberships.explicit.clear': 'instant',
      'boards.views.positions.replace': 'instant',
    })
  })

  it('rejects unknown payload properties on every schema intent', () => {
    for (const intent of BRD3_SCHEMA_INTENTS) {
      const parsed = coreIntentSchema.safeParse({
        intent,
        payload: { ...SAMPLE_PAYLOADS[intent], tenant_id: tenantId },
      })
      expect(parsed.success, intent).toBe(false)
    }
  })

  it('rejects a runtime UUID where the contract requires a stable key', () => {
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.entity_types.create',
        payload: { key: entityTypeId, name_singular: 'X', name_plural: 'Xs' },
      }).success
    ).toBe(false)
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.fields.create',
        payload: {
          entity_type_id: entityTypeId,
          key: fieldId,
          name: 'X',
          field_type: 'text',
          scope: 'object',
        },
      }).success
    ).toBe(false)
  })

  it('rejects a field type outside the frozen eighteen-member enum', () => {
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.fields.create',
        payload: {
          entity_type_id: entityTypeId,
          key: 'amount',
          name: 'Amount',
          field_type: 'currency',
          scope: 'object',
        },
      }).success
    ).toBe(false)
  })
})

describe('BRD3 executor fences agent-originated schema writes', () => {
  it.each(BRD3_SCHEMA_INTENTS)('refuses %s from the agent source', async (intent) => {
    const spies = stubEverySchemaMethod()
    await expect(routeThroughExecutor(intent, { source: 'agent' })).rejects.toMatchObject({
      code: 'POLICY_VIOLATION',
      statusCode: 403,
    })
    expect(spies[intent]).not.toHaveBeenCalled()
  })

  it.each(BRD3_SCHEMA_INTENTS)('refuses %s from the chat source', async (intent) => {
    const spies = stubEverySchemaMethod()
    await expect(routeThroughExecutor(intent, { source: 'chat' })).rejects.toMatchObject({
      code: 'POLICY_VIOLATION',
    })
    expect(spies[intent]).not.toHaveBeenCalled()
  })

  it.each(BRD3_SCHEMA_INTENTS)('refuses %s when the actor itself is an agent', async (intent) => {
    const spies = stubEverySchemaMethod()
    await expect(routeThroughExecutor(intent, { actorType: 'agent' })).rejects.toMatchObject({
      code: 'POLICY_VIOLATION',
    })
    expect(spies[intent]).not.toHaveBeenCalled()
  })

  /**
   * The opposite pole: the identical plans from a UI source with a human actor reach the service.
   * Without this, "the executor refuses every schema action" and "the executor refuses agents"
   * would be the same green.
   */
  it.each(BRD3_SCHEMA_INTENTS)('admits %s from a UI source with a human actor', async (intent) => {
    const spies = stubEverySchemaMethod()
    await expect(routeThroughExecutor(intent)).resolves.toMatchObject({
      execution: { status: 'executed', mutation_count: 1 },
    })
    // Every schema method takes the tenant first. CAS-protected archive/options methods append
    // expected_schema_version after the actor, so check the actor at its actual service boundary.
    const call = spies[intent].mock.calls[0] ?? []
    expect(call[0], intent).toBe(tenantId)
    const hasTrailingExpectedSchemaVersion =
      intent === 'boards.entity_types.archive' ||
      intent === 'boards.fields.archive' ||
      intent === 'boards.field_options.replace'
    expect(call[call.length - (hasTrailingExpectedSchemaVersion ? 2 : 1)], intent).toEqual({
      type: 'user',
      id: userId,
    })
    if (hasTrailingExpectedSchemaVersion) expect(call[call.length - 1], intent).toBe(1)
  })
})

describe('confirmed custom entity type creation', () => {
  it('requires explicit confirmation at both intent and action boundaries', () => {
    const payload = SAMPLE_PAYLOADS['boards.entity_types.create']
    for (const invalid of [
      { ...payload, confirmed: false },
      { ...payload, confirmed: undefined },
    ]) {
      expect(
        coreIntentSchema.safeParse({ intent: 'boards.entity_types.create', payload: invalid })
          .success
      ).toBe(false)
      expect(
        actionPlanSchema.safeParse({
          actions: [{ type: 'boards.entity_types.create', payload: invalid }],
        }).success
      ).toBe(false)
    }
  })

  it('executes a confirmed human UI request through the canonical service', async () => {
    const spies = stubEverySchemaMethod()
    const result = await routeThroughExecutor('boards.entity_types.create', { gate: 'confirm' })
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(spies['boards.entity_types.create']).toHaveBeenCalledWith(
      tenantId,
      {
        key: 'invoice',
        name_singular: 'Invoice',
        name_plural: 'Invoices',
        expected_schema_version: 0,
      },
      { type: 'user', id: userId }
    )
  })

  it('refuses chat, agents, system principals and non-execution lanes', async () => {
    const spies = stubEverySchemaMethod()
    for (const overrides of [
      { source: 'chat' },
      { source: 'agent' },
      { actorType: 'agent' as const },
      { principalType: 'agent' as const },
      { actorType: 'system' as const, principalType: 'system' as const },
      { lane: 'advisor' as const },
    ]) {
      await expect(
        routeThroughExecutor('boards.entity_types.create', { gate: 'confirm', ...overrides })
      ).rejects.toMatchObject({
        code: 'POLICY_VIOLATION',
        statusCode: 403,
      })
    }
    expect(spies['boards.entity_types.create']).not.toHaveBeenCalled()
  })
})

describe('confirmed human board field authoring', () => {
  const fieldIntents = [
    'boards.fields.create',
    'boards.fields.update',
    'boards.fields.archive',
    'boards.field_options.replace',
  ] as const

  it.each(fieldIntents)('requires a literal confirmation in both schemas for %s', (intent) => {
    const payload = SAMPLE_PAYLOADS[intent]
    const { confirmed, ...unconfirmed } = payload
    expect(confirmed).toBe(true)
    expect(coreIntentSchema.safeParse({ intent, payload: unconfirmed }).success).toBe(false)
    expect(
      coreIntentSchema.safeParse({ intent, payload: { ...unconfirmed, confirmed: false } }).success
    ).toBe(false)
    expect(
      actionPlanSchema.safeParse({ actions: [{ type: intent, payload: unconfirmed }] }).success
    ).toBe(false)
    expect(
      actionPlanSchema.safeParse({
        actions: [{ type: intent, payload: { ...unconfirmed, confirmed: false } }],
      }).success
    ).toBe(false)
  })

  it.each(fieldIntents)('executes %s for a confirmed human UI execution', async (intent) => {
    const spies = stubEverySchemaMethod()
    const result = await routeThroughExecutor(intent, { gate: 'confirm' })
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(spies[intent]).toHaveBeenCalledTimes(1)
    const call = spies[intent].mock.calls[0] ?? []
    expect(call[0]).toBe(tenantId)
    const hasTrailingExpectedSchemaVersion =
      intent === 'boards.fields.archive' || intent === 'boards.field_options.replace'
    expect(call[call.length - (hasTrailingExpectedSchemaVersion ? 2 : 1)]).toEqual({
      type: 'user',
      id: userId,
    })
    if (hasTrailingExpectedSchemaVersion) expect(call[call.length - 1]).toBe(1)
    expect(
      call
        .slice(1, -1)
        .every(
          (argument) => !argument || typeof argument !== 'object' || !('confirmed' in argument)
        )
    ).toBe(true)
  })

  it.each(fieldIntents)('refuses %s from a non-human or non-UI execution', async (intent) => {
    const spies = stubEverySchemaMethod()
    for (const overrides of [
      { source: 'agent' },
      { source: 'chat' },
      { actorType: 'agent' as const },
      { principalType: 'agent' as const },
      { lane: 'chat' as const },
      { lane: 'advisor' as const },
    ]) {
      await expect(
        routeThroughExecutor(intent, { gate: 'confirm', ...overrides })
      ).rejects.toMatchObject({
        code: 'POLICY_VIOLATION',
        statusCode: 403,
      })
    }
    expect(spies[intent]).not.toHaveBeenCalled()
  })

  it.each(fieldIntents)(
    'holds the human fence for %s under an instant policy override',
    async (intent) => {
      const spies = stubEverySchemaMethod()
      for (const overrides of [
        { source: 'ui', actorType: 'system' as const, principalType: 'system' as const },
        { source: 'automation', actorType: 'system' as const, principalType: 'system' as const },
        { source: 'chat' },
        { source: 'agent' },
        { lane: 'advisor' as const },
      ]) {
        await expect(
          routeThroughExecutor(intent, { gate: 'instant', ...overrides })
        ).rejects.toMatchObject({
          code: 'POLICY_VIOLATION',
          statusCode: 403,
        })
      }
      expect(spies[intent]).not.toHaveBeenCalled()
    }
  )

  it.each(['boards.entity_types.update', 'boards.entity_types.archive'] as const)(
    'executes confirmed entity-type intent %s through its canonical service',
    async (intent) => {
      const spies = stubEverySchemaMethod()
      const result = await routeThroughExecutor(intent, { gate: 'confirm' })
      expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
      expect(spies[intent]).toHaveBeenCalledTimes(1)
    }
  )
})
