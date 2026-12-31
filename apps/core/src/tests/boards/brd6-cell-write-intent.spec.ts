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
  return {
    ...actual,
    env: {
      ...actual.env,
      SARA_BOARD_ENTITY_SCHEMA_MODE: 'schema',
      SARA_BOARD_MEMBERSHIP_MODE: 'membership',
    },
  }
})

import { coreIntentSchema } from '../../coreengine/intents/schemas'
import { buildPlanFromIntent } from '../../coreengine/planner/buildPlan'
import { actionPlanSchema } from '../../coreengine/planner/actionSchemas'
import { computePolicyDecision } from '../../coreengine/policy/policyEngine'
import { executePlan } from '../../coreengine/executor/executePlan'
import type { ResolvedCoreContext } from '../../coreengine/types'
import { type BoardCellWriteResult, entityValueService } from '../../services/EntityValueService'
import {
  measuredSites,
  missingRegistrations,
  REGISTRATION_SITE_NAMES,
  withRegistrationRemoved,
} from './brd3-intent-registration-probe'

/**
 * BRD6 inline edit, CoreEngine half: `boards.cells.write` is registered in every site the BRD3
 * detector measures, and it is human-only through the executor's existing agent/chat fence — the
 * same one the schema intents and Board positions go through, not a new one.
 */

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const agentId = '33333333-3333-4333-8333-333333333333'
const hatId = '44444444-4444-4444-8444-444444444444'
const fieldId = '66666666-6666-4666-8666-666666666666'
const objectRefId = '88888888-8888-4888-8888-888888888888'
const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const membershipId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const valueId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const INTENT = 'boards.cells.write'

const PAYLOAD = {
  board_id: boardId,
  board_membership_id: membershipId,
  field: { scope: 'object', field_id: fieldId },
  expected: { value_id: valueId, value_revision: '3' },
  value: { text: 'ACME' },
}
const RANGE_PAYLOAD = {
  board_id: boardId,
  board_membership_id: membershipId,
  changes: [
    {
      field: { scope: 'object', field_id: fieldId },
      expected: { value_id: valueId, value_revision: '3' },
      value: { date: '2026-03-09' },
    },
    {
      field: { scope: 'object', field_id: '77777777-7777-4777-8777-777777777777' },
      expected: { value_id: '99999999-9999-4999-8999-999999999999', value_revision: '5' },
      value: { date: '2026-03-13' },
    },
  ],
}

const context: ResolvedCoreContext = {
  tenant_id: tenantId,
  hat_id: hatId,
  actor: { type: 'user', id: userId },
  principal: { type: 'human', id: userId },
}

function cellResult(outcome: BoardCellWriteResult['outcome'] = 'set'): BoardCellWriteResult {
  return {
    board_id: boardId,
    board_membership_id: membershipId,
    object_ref_id: objectRefId,
    field: { scope: 'object', field_id: fieldId },
    field_key: 'account_name',
    field_type: 'text',
    outcome,
    cell:
      outcome === 'set'
        ? {
            token: { value_id: valueId, value_revision: '4' },
            value: { text: 'ACME' },
            option_keys: [],
            updated_at: '2026-09-25T08:00:00.000Z',
          }
        : null,
    mode: 'schema',
  }
}

async function route(
  overrides: { source?: string; actorType?: 'user' | 'agent'; payload?: unknown } = {}
) {
  const parsed = coreIntentSchema.parse({ intent: INTENT, payload: overrides.payload ?? PAYLOAD })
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
    gate: 'instant',
    lane: 'execution',
    traceId: 'brd6-cell-write',
    source: overrides.source ?? 'ui',
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('boards.cells.write registration', () => {
  it('is registered in all five sites', async () => {
    vi.spyOn(entityValueService, 'writeCellValue').mockResolvedValue(cellResult())
    const routed = new Set<string>()
    await route()
    routed.add(INTENT)
    expect(
      missingRegistrations([INTENT], measuredSites([INTENT], { [INTENT]: PAYLOAD }, routed))
    ).toEqual({})
  })

  it('the detector names the site when the registration is removed from one', () => {
    const real = measuredSites([INTENT], { [INTENT]: PAYLOAD }, new Set([INTENT]))
    for (const site of REGISTRATION_SITE_NAMES) {
      expect(missingRegistrations([INTENT], withRegistrationRemoved(real, site, INTENT))).toEqual({
        [INTENT]: [site],
      })
    }
  })

  it('is instant, like the value intents it shares a service with', () => {
    const parsed = coreIntentSchema.parse({ intent: INTENT, payload: PAYLOAD })
    expect(computePolicyDecision(parsed).gate).toBe('instant')
  })

  it('requires the expected token member: absent is not the same as null', () => {
    const withoutToken = Object.fromEntries(
      Object.entries(PAYLOAD).filter(([key]) => key !== 'expected')
    )
    expect(coreIntentSchema.safeParse({ intent: INTENT, payload: withoutToken }).success).toBe(
      false
    )
    expect(
      coreIntentSchema.safeParse({ intent: INTENT, payload: { ...PAYLOAD, expected: null } })
        .success
    ).toBe(true)
  })

  it('rejects a malformed revision', () => {
    for (const revision of ['0', '-1', '1.5', 'abc', '', '1234567890123456789']) {
      expect(
        coreIntentSchema.safeParse({
          intent: INTENT,
          payload: { ...PAYLOAD, expected: { value_id: valueId, value_revision: revision } },
        }).success,
        revision
      ).toBe(false)
    }
  })
})

describe('boards.cells.write authority', () => {
  it('routes a human Timeline range update through the atomic cell-value service batch', async () => {
    const second = {
      ...cellResult(),
      field: { scope: 'object' as const, field_id: RANGE_PAYLOAD.changes[1]!.field.field_id },
      field_key: 'ends_on',
      field_type: 'date' as const,
    }
    const spy = vi
      .spyOn(entityValueService, 'writeCellValues')
      .mockResolvedValue([cellResult(), second])
    const result = await route({ payload: RANGE_PAYLOAD })
    expect(spy).toHaveBeenCalledWith(tenantId, RANGE_PAYLOAD, { type: 'user', id: userId })
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 2 })
    expect(result.data).toContainEqual(
      expect.objectContaining({ type: 'boards.cells.write.result', cells: [cellResult(), second] })
    )
  })

  it('routes a human UI write to writeCellValue with the user as actor', async () => {
    const spy = vi.spyOn(entityValueService, 'writeCellValue').mockResolvedValue(cellResult())
    const result = await route()
    expect(spy).toHaveBeenCalledWith(tenantId, PAYLOAD, { type: 'user', id: userId })
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(result.data).toContainEqual(
      expect.objectContaining({ type: 'boards.cells.write.result', outcome: 'set' })
    )
  })

  it('counts an unchanged write as no mutation', async () => {
    vi.spyOn(entityValueService, 'writeCellValue').mockResolvedValue(cellResult('unchanged'))
    const result = await route({ payload: { ...PAYLOAD, expected: null, value: null } })
    expect(result.execution.mutation_count).toBe(0)
  })

  it.each([
    ['an agent actor', { actorType: 'agent' as const }],
    ['the agent source', { source: 'agent' }],
    ['the chat source', { source: 'chat' }],
  ])('refuses %s before the service is reached', async (_label, overrides) => {
    const spy = vi.spyOn(entityValueService, 'writeCellValue').mockResolvedValue(cellResult())
    const batchSpy = vi.spyOn(entityValueService, 'writeCellValues').mockResolvedValue([])
    await expect(route(overrides)).rejects.toMatchObject({
      code: 'POLICY_VIOLATION',
      statusCode: 403,
    })
    expect(spy).not.toHaveBeenCalled()
    expect(batchSpy).not.toHaveBeenCalled()
  })

  it('leaves boards.values.set open to agents: the fence is specific to the inline edit', async () => {
    const spy = vi.spyOn(entityValueService, 'setObjectValue').mockResolvedValue({
      scope: 'object',
      field_id: fieldId,
      field_key: 'account_name',
      field_type: 'text',
      value_id: valueId,
      outcome: 'set',
      option_keys: [],
      storage_present: true,
      mode: 'schema',
    })
    const parsed = coreIntentSchema.parse({
      intent: 'boards.values.set',
      payload: { object_ref_id: objectRefId, field_id: fieldId, value: { text: 'ACME' } },
    })
    await executePlan({
      context: { ...context, actor: { type: 'agent', id: agentId } },
      plan: actionPlanSchema.parse(buildPlanFromIntent(parsed)),
      gate: 'instant',
      traceId: 'brd6-agent-values-set',
      source: 'ui',
    })
    expect(spy).toHaveBeenCalledTimes(1)
  })
})
