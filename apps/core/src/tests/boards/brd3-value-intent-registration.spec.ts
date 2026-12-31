import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('../../config/env', async (importOriginal) => {
  const originalDatabaseUrl = process.env.DATABASE_URL
  process.env.DATABASE_URL = 'postgresql://unit:unit@127.0.0.1:1/unused'
  let actual: typeof import('../../config/env')
  try {
    actual = await importOriginal<typeof import('../../config/env')>()
  } finally {
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl
    }
  }
  return { ...actual }
})
import { coreIntentSchema } from '../../coreengine/intents/schemas'
import { buildPlanFromIntent } from '../../coreengine/planner/buildPlan'
import { actionPlanSchema } from '../../coreengine/planner/actionSchemas'
import { computePolicyDecision } from '../../coreengine/policy/policyEngine'
import { DEFAULT_POLICY_MATRIX } from '../../coreengine/policy/policyMatrix'
import { executePlan } from '../../coreengine/executor/executePlan'
import type { ResolvedCoreContext } from '../../coreengine/types'
import {
  entityValueService,
  type EntityRecordResult,
  type EntityRelationResult,
  type EntityValueResult,
} from '../../services/EntityValueService'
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
const recordId = '77777777-7777-4777-8777-777777777777'
const objectRefId = '88888888-8888-4888-8888-888888888888'
const targetRefId = '99999999-9999-4999-8999-999999999999'
const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const membershipId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

/**
 * The BRD3 record, value and relation intent set, frozen in
 * `docs/plans/boards/BRD3-entity-and-field-contract.md`.
 *
 * These are six of the thirteen; the other seven are the schema intents slice 5 landed, and their
 * registration is proved by `brd3-schema-intent-registration.spec.ts` with the same detector.
 */
const BRD3_VALUE_INTENTS = [
  'boards.records.create',
  'boards.records.update',
  'boards.records.archive',
  'boards.values.set',
  'boards.membership_values.set',
  'boards.relations.set',
] as const

type Brd3ValueIntent = (typeof BRD3_VALUE_INTENTS)[number]

const BRD3_SCHEMA_INTENTS = [
  'boards.entity_types.create',
  'boards.entity_types.update',
  'boards.entity_types.archive',
  'boards.fields.create',
  'boards.fields.update',
  'boards.fields.archive',
  'boards.field_options.replace',
] as const

const SAMPLE_PAYLOADS: Record<Brd3ValueIntent, Record<string, unknown>> = {
  'boards.records.create': { entity_type_id: entityTypeId, title: 'Invoice 0001' },
  'boards.records.update': {
    board_id: boardId,
    record_id: recordId,
    expected_record_version: '1',
    title: 'Invoice 0002',
  },
  'boards.records.archive': {
    board_id: boardId,
    record_id: recordId,
    expected_record_version: '1',
  },
  'boards.values.set': { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'ACME' } },
  'boards.membership_values.set': {
    board_id: boardId,
    board_membership_id: membershipId,
    field_id: fieldId,
    value: { text: 'ACME' },
  },
  'boards.relations.set': {
    source_object_ref_id: objectRefId,
    field_id: fieldId,
    target_object_ref_ids: [targetRefId],
    expected_target_object_ref_ids: [],
    allowed_target_object_types: ['task', 'contact', 'company'],
  },
}

function measuredSites(executorRouted: ReadonlySet<string>): RegistrationSites {
  return measureRegistrationSites(BRD3_VALUE_INTENTS, SAMPLE_PAYLOADS, executorRouted)
}

const context: ResolvedCoreContext = {
  tenant_id: tenantId,
  hat_id: hatId,
  actor: { type: 'user', id: userId },
  principal: { type: 'human', id: userId },
}

function recordResult(): EntityRecordResult {
  return {
    record: {
      id: recordId,
      entity_type_id: entityTypeId,
      title: 'Invoice 0001',
      canonical_key: null,
      created_by_type: 'user',
      created_by_id: userId,
      record_version: '1',
      archived_at: null,
    },
    object_ref_present: true,
    object_ref_id: objectRefId,
    storage_present: true,
    mode: 'schema',
  }
}

function valueResult(scope: 'object' | 'board_membership'): EntityValueResult {
  return {
    scope,
    field_id: fieldId,
    field_key: 'account_name',
    field_type: 'text',
    value_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    outcome: 'set',
    option_keys: [],
    storage_present: true,
    mode: 'schema',
  }
}

function relationResult(): EntityRelationResult {
  return {
    field_id: fieldId,
    field_key: 'primary_contact',
    source_object_ref_id: objectRefId,
    cardinality: 'multi',
    target_object_ref_ids: [targetRefId],
    added: 1,
    retained: 0,
    removed: 0,
    storage_present: true,
    mode: 'schema',
  }
}

const SERVICE_METHOD: Record<Brd3ValueIntent, keyof typeof entityValueService> = {
  'boards.records.create': 'createRecord',
  'boards.records.update': 'updateRecord',
  'boards.records.archive': 'archiveRecord',
  'boards.values.set': 'setObjectValue',
  'boards.membership_values.set': 'setMembershipValue',
  'boards.relations.set': 'setRelation',
}

const SERVICE_RESULT: Record<Brd3ValueIntent, () => unknown> = {
  'boards.records.create': recordResult,
  'boards.records.update': recordResult,
  'boards.records.archive': recordResult,
  'boards.values.set': () => valueResult('object'),
  'boards.membership_values.set': () => valueResult('board_membership'),
  'boards.relations.set': relationResult,
}

function stubEveryValueMethod() {
  const spies = {} as Record<Brd3ValueIntent, ReturnType<typeof vi.spyOn>>
  for (const intent of BRD3_VALUE_INTENTS) {
    spies[intent] = vi
      .spyOn(entityValueService, SERVICE_METHOD[intent] as never)
      .mockResolvedValue(SERVICE_RESULT[intent]() as never) as never
  }
  return spies
}

async function routeThroughExecutor(
  intent: Brd3ValueIntent,
  overrides: {
    source?: string
    actorType?: 'user' | 'agent'
    gate?: 'instant' | 'confirm' | 'proposal_required'
    payload?: Record<string, unknown>
  } = {}
) {
  const parsed = coreIntentSchema.parse({
    intent,
    payload: overrides.payload ?? SAMPLE_PAYLOADS[intent],
  })
  const plan = actionPlanSchema.parse(buildPlanFromIntent(parsed))
  return executePlan({
    context: {
      ...context,
      actor: {
        type: overrides.actorType ?? 'user',
        id: overrides.actorType === 'agent' ? agentId : userId,
      },
    },
    plan,
    gate: overrides.gate ?? 'instant',
    traceId: `brd3-${intent}`,
    source: overrides.source ?? 'ui',
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('BRD3 value intents are registered in all four sites', () => {
  it('routes all six through the executor and calls exactly its own service method', async () => {
    const spies = stubEveryValueMethod()
    for (const intent of BRD3_VALUE_INTENTS) {
      const result = await routeThroughExecutor(intent)
      expect(result.execution, intent).toEqual({ status: 'executed', mutation_count: 1 })
      expect(
        result.data.some((item) => (item as { type?: string }).type === `${intent}.result`),
        intent
      ).toBe(true)
      expect(spies[intent], intent).toHaveBeenCalledTimes(1)
      for (const other of BRD3_VALUE_INTENTS) {
        if (other !== intent)
          expect(spies[other], `${intent} must not call ${other}`).not.toHaveBeenCalled()
      }
      vi.restoreAllMocks()
      Object.assign(spies, stubEveryValueMethod())
    }
  })

  it('carries every one of the six in every one of the five registration points', async () => {
    stubEveryValueMethod()
    const routed = new Set<string>()
    for (const intent of BRD3_VALUE_INTENTS) {
      try {
        await routeThroughExecutor(intent)
        routed.add(intent)
      } catch {
        // An unregistered action reaches the executor's `default` branch and throws
        // `Unhandled core action type`, so the intent simply never enters the set.
      }
    }
    expect(missingRegistrations([...BRD3_VALUE_INTENTS], measuredSites(routed))).toEqual({})
  })

  /**
   * The opposite pole.
   *
   * The assertion above passes for a detector that always returns `{}`, so the same detector is run
   * against a site map with one intent deliberately removed from one site at a time. Thirty
   * removals (five registration points x six intents), thirty reports naming exactly the removed
   * pair: the detector fires.
   */
  it('reports the exact site when one registration is removed', async () => {
    stubEveryValueMethod()
    const real = measuredSites(new Set<string>(BRD3_VALUE_INTENTS))

    let variants = 0
    for (const site of REGISTRATION_SITE_NAMES) {
      for (const intent of BRD3_VALUE_INTENTS) {
        const broken = withRegistrationRemoved(real, site, intent)
        expect(
          missingRegistrations([...BRD3_VALUE_INTENTS], broken),
          `removing ${intent} from ${site}`
        ).toEqual({ [intent]: [site] })
        variants += 1
      }
    }
    expect(variants).toBe(30)
  })
})

describe('BRD3 value intents carry the instant policy tier', () => {
  it('gives every one of the six the instant tier, and computes it', () => {
    for (const intent of BRD3_VALUE_INTENTS) {
      expect(DEFAULT_POLICY_MATRIX[intent], intent).toBe('instant')
      const decision = computePolicyDecision(
        coreIntentSchema.parse({ intent, payload: SAMPLE_PAYLOADS[intent] })
      )
      expect(decision, intent).toEqual({ gate: 'instant', reason: `default:${intent}` })
    }
  })

  /**
   * The opposite pole for the tier assertion: the seven schema intents are still `confirm`, so the
   * test above is measuring the value tier rather than a matrix in which everything is `instant`.
   */
  it('leaves the seven BRD3 schema intents on a non-instant tier', () => {
    for (const intent of BRD3_SCHEMA_INTENTS) {
      expect(DEFAULT_POLICY_MATRIX[intent], intent).toBe('confirm')
    }
  })

  /**
   * Why the tier is the whole story for slice 6.
   *
   * `executePlan` returns immediately with `mutation_count: 0` for any gate that is not `instant`,
   * which is why the seven schema intents are inert today. These six are `instant`, so they really
   * run — and this pair of assertions is what distinguishes "the fence held" from "nothing
   * executed at all", which look identical from the outside.
   */
  it.each(BRD3_VALUE_INTENTS)(
    'no-ops %s under a non-instant gate and runs under instant',
    async (intent) => {
      const spies = stubEveryValueMethod()
      const gated = await routeThroughExecutor(intent, { gate: 'confirm' })
      expect(gated.execution).toEqual({ status: 'noop', mutation_count: 0 })
      expect(spies[intent]).not.toHaveBeenCalled()

      const executed = await routeThroughExecutor(intent, { gate: 'instant' })
      expect(executed.execution).toEqual({ status: 'executed', mutation_count: 1 })
      expect(spies[intent]).toHaveBeenCalledTimes(1)
    }
  )
})

describe('BRD3 value intents admit an agent, unlike the schema intents', () => {
  /**
   * The frozen contract, exactly: *"An agent may read the schema and set values through a governed
   * intent; it may not create or alter an entity type, a field definition, or an option set."*
   *
   * So this is an assertion that the executor does **not** fence these, and it is only meaningful
   * next to its opposite pole below — otherwise "agents are admitted" and "no fence exists
   * anywhere" would be the same green.
   */
  it.each(BRD3_VALUE_INTENTS)(
    'admits %s from an agent source and an agent actor',
    async (intent) => {
      const spies = stubEveryValueMethod()
      await expect(
        routeThroughExecutor(intent, { source: 'agent', actorType: 'agent' })
      ).resolves.toMatchObject({ execution: { status: 'executed', mutation_count: 1 } })
      const call = spies[intent].mock.calls[0] ?? []
      expect(call[0], intent).toBe(tenantId)
      expect(call[call.length - 1], intent).toEqual({ type: 'agent', id: agentId })
    }
  )

  it('still refuses the same agent source on a schema intent', async () => {
    await expect(
      executePlan({
        context: { ...context, actor: { type: 'agent', id: agentId } },
        plan: actionPlanSchema.parse(
          buildPlanFromIntent(
            coreIntentSchema.parse({
              intent: 'boards.entity_types.archive',
              payload: { entity_type_id: entityTypeId, confirmed: true },
            })
          )
        ),
        gate: 'instant',
        traceId: 'brd3-schema-fence',
        source: 'agent',
      })
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION', statusCode: 403 })
  })
})

describe('BRD3 value intent payloads are closed', () => {
  it('carries the atomic Board create payload through intent, plan, and executor', async () => {
    const payload = {
      entity_type_id: entityTypeId,
      title: 'Invoice 0001',
      board_id: boardId,
      expected_schema_version: 3,
      initial_values: [
        { field: { scope: 'board_membership', field_id: fieldId }, value: { text: 'Ready' } },
      ],
      initial_relations: [
        { field: { scope: 'object', field_id: fieldId }, target_object_ref_ids: [targetRefId] },
      ],
    }
    expect(coreIntentSchema.safeParse({ intent: 'boards.records.create', payload }).success).toBe(
      true
    )
    expect(
      actionPlanSchema.safeParse({ actions: [{ type: 'boards.records.create', payload }] }).success
    ).toBe(true)
    const spy = vi
      .spyOn(entityValueService, 'createRecord')
      .mockResolvedValue(recordResult() as never)
    try {
      await routeThroughExecutor('boards.records.create', { payload })
      expect(spy).toHaveBeenCalledWith(tenantId, payload, expect.any(Object))
    } finally {
      spy.mockRestore()
    }
  })

  it('rejects unknown payload properties on every value intent', () => {
    for (const intent of BRD3_VALUE_INTENTS) {
      expect(
        coreIntentSchema.safeParse({
          intent,
          payload: { ...SAMPLE_PAYLOADS[intent], tenant_id: tenantId },
        }).success,
        intent
      ).toBe(false)
    }
  })

  it('rejects a runtime UUID where the contract requires a stable key', () => {
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.records.create',
        payload: { entity_type_id: entityTypeId, title: 'X', canonical_key: recordId },
      }).success
    ).toBe(false)
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.values.set',
        payload: { object_ref_id: objectRefId, field_id: fieldId, value: { option_key: fieldId } },
      }).success
    ).toBe(false)
    // The opposite pole: the identical payloads with a real stable key parse.
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.records.create',
        payload: { entity_type_id: entityTypeId, title: 'X', canonical_key: 'invoice-0001' },
      }).success
    ).toBe(true)
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.values.set',
        payload: { object_ref_id: objectRefId, field_id: fieldId, value: { option_key: 'open' } },
      }).success
    ).toBe(true)
  })

  it('rejects a value member the wire envelope does not declare', () => {
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.values.set',
        payload: { object_ref_id: objectRefId, field_id: fieldId, value: { value_text: 'ACME' } },
      }).success
    ).toBe(false)
    // `value_json` is the image of no input member in v1, so it cannot be addressed on the wire.
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.values.set',
        payload: { object_ref_id: objectRefId, field_id: fieldId, value: { json: {} } },
      }).success
    ).toBe(false)
  })

  it('accepts null as the clear and rejects a missing value member', () => {
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.values.set',
        payload: { object_ref_id: objectRefId, field_id: fieldId, value: null },
      }).success
    ).toBe(true)
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.values.set',
        payload: { object_ref_id: objectRefId, field_id: fieldId },
      }).success
    ).toBe(false)
  })

  it('requires the complete target set on a relation write', () => {
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.relations.set',
        payload: { source_object_ref_id: objectRefId, field_id: fieldId },
      }).success
    ).toBe(false)
    expect(
      coreIntentSchema.safeParse({
        intent: 'boards.relations.set',
        payload: {
          source_object_ref_id: objectRefId,
          field_id: fieldId,
          target_object_ref_ids: [],
        },
      }).success
    ).toBe(true)
  })
})

describe('BRD3 value intents count mutations honestly', () => {
  /**
   * A clear of a field that held nothing writes nothing, so it counts nothing — and `executePlan`
   * reports a zero-mutation instant plan as `noop`, the behaviour `13611372f` characterised.
   *
   * That makes the outward shape identical to a non-instant gate, which is why the assertion also
   * checks the service *was* reached: `noop` because nothing changed and `noop` because nothing ran
   * are two different sentences, and only one of them means the write path works.
   */
  it('does not count a clear that changed nothing', async () => {
    const spy = vi.spyOn(entityValueService, 'setObjectValue').mockResolvedValue({
      ...valueResult('object'),
      value_id: null,
      outcome: 'unchanged',
    })
    const result = await routeThroughExecutor('boards.values.set', {
      payload: { object_ref_id: objectRefId, field_id: fieldId, value: null },
    })
    expect(result.execution).toEqual({ status: 'noop', mutation_count: 0 })
    expect(result.system_actions).toEqual([])
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('counts a clear that removed a value', async () => {
    vi.spyOn(entityValueService, 'setObjectValue').mockResolvedValue({
      ...valueResult('object'),
      value_id: null,
      outcome: 'cleared',
    })
    const result = await routeThroughExecutor('boards.values.set', {
      payload: { object_ref_id: objectRefId, field_id: fieldId, value: null },
    })
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(result.system_actions[0]).toMatchObject({ type: 'board.entity_value_cleared' })
  })

  it('does not count a relation write that changed no edge', async () => {
    const spy = vi.spyOn(entityValueService, 'setRelation').mockResolvedValue({
      ...relationResult(),
      added: 0,
      retained: 1,
      removed: 0,
    })
    const result = await routeThroughExecutor('boards.relations.set')
    expect(result.execution).toEqual({ status: 'noop', mutation_count: 0 })
    expect(result.system_actions).toEqual([])
    expect(spy).toHaveBeenCalledWith(
      tenantId,
      expect.objectContaining({ expected_target_object_ref_ids: [] }),
      expect.anything()
    )
  })

  it('counts a relation write that removed an edge', async () => {
    vi.spyOn(entityValueService, 'setRelation').mockResolvedValue({
      ...relationResult(),
      added: 0,
      retained: 0,
      removed: 1,
      target_object_ref_ids: [],
    })
    const result = await routeThroughExecutor('boards.relations.set', {
      payload: {
        source_object_ref_id: objectRefId,
        field_id: fieldId,
        target_object_ref_ids: [],
      },
    })
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(result.system_actions[0]).toMatchObject({ type: 'board.entity_relation_set' })
  })
})

describe('M08 record-versioned CoreEngine intents', () => {
  it('requires expected version and allows boardless scope for edit, archive and restore', () => {
    for (const intent of [
      'boards.records.update',
      'boards.records.archive',
      'boards.records.restore',
    ] as const) {
      const payload = {
        board_id: boardId,
        record_id: recordId,
        expected_record_version: '1',
        ...(intent === 'boards.records.update' ? { title: 'Edited' } : {}),
      }
      expect(coreIntentSchema.safeParse({ intent, payload }).success).toBe(true)
      expect(actionPlanSchema.safeParse({ actions: [{ type: intent, payload }] }).success).toBe(
        true
      )
      expect(
        coreIntentSchema.safeParse({
          intent,
          payload: { ...payload, expected_record_version: undefined },
        }).success
      ).toBe(false)
      // Boards custom objects S1: records are edited without a Board; the record id and its
      // expected version stay the authority.
      expect(
        coreIntentSchema.safeParse({ intent, payload: { ...payload, board_id: undefined } }).success
      ).toBe(true)
      expect(DEFAULT_POLICY_MATRIX[intent]).toBe('instant')
    }
  })

  it('executes restore through the existing EntityValueService and emits the audit action', async () => {
    const spy = vi.spyOn(entityValueService, 'restoreRecord').mockResolvedValue(recordResult())
    const parsed = coreIntentSchema.parse({
      intent: 'boards.records.restore',
      payload: { board_id: boardId, record_id: recordId, expected_record_version: '3' },
    })
    const plan = actionPlanSchema.parse(buildPlanFromIntent(parsed))
    const result = await executePlan({
      context,
      plan,
      gate: 'instant',
      traceId: 'm08-restore-intent',
      source: 'ui',
    })
    expect(spy).toHaveBeenCalledWith(
      tenantId,
      { board_id: boardId, record_id: recordId, expected_record_version: '3' },
      expect.objectContaining({ type: 'user', id: userId })
    )
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(result.system_actions).toEqual([
      expect.objectContaining({ type: 'board.entity_record_restored', entity_id: recordId }),
    ])
  })
})
