import { describe, expect, it } from 'vitest'

import type {
  InitiativeDetailInput,
  InitiativeDetailResult,
  InitiativeOverviewInput,
  InitiativeOverviewResult,
  InitiativeReadStageTimings,
} from '../retrieval/InitiativeReadGatewayService'
import { ANSWER_CONTRACTS, type AnswerContract } from './answerability'
import {
  InitiativeReadAdapter,
  selectInitiativeReadShape,
  type InitiativeCanonicalReadGateway,
  type InitiativeWorkspaceReadInput,
} from './InitiativeReadAdapter'
import { ReadAdapterRequestError } from './ReadAdapter'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '10000000-0000-4000-8000-000000000001'
const RELAUNCH = '44444444-4444-4444-8444-444444444444'

const TIMINGS: InitiativeReadStageTimings = {
  pool_wait_ms: 1,
  book_scan_ms: 3,
  rollup_ms: 2,
}

function initiativePreview(index: number) {
  return {
    ref: `initiative:0000000${index}-1111-4111-8111-111111111111`,
    name: `Initiative Nummer ${index}`,
    code: `IN-${index}`,
    status: 'active',
    type: 'campaign',
    priority: index,
    start_date: '2026-01-01',
    end_date: null,
    target_date: '2026-12-31',
    mission_title: 'Mission',
    owner: 'Nora Sonntag',
    lead_agent: 'SARA',
  }
}

function overviewResult(input: {
  initiatives?: ReturnType<typeof initiativePreview>[]
  hasMore?: boolean
  exhausted?: boolean
  statuses?: readonly string[]
}): InitiativeOverviewResult {
  const initiatives = input.initiatives ?? [initiativePreview(1)]
  const exhausted = input.exhausted ?? true
  return {
    schema: 'sara.read-gateway.initiative.overview.v1',
    executed_shape: 'initiative.overview',
    status: 'success',
    retrieval: { statuses: input.statuses ?? ['active', 'paused'], scan_ceiling: 50 },
    initiatives,
    coverage: {
      returned_count: initiatives.length,
      requested_count: 10,
      has_more: input.hasMore ?? false,
      predicate_exhausted: exhausted,
      negative_claims_allowed: exhausted,
      examined_count: 7,
    },
    limitations: [],
    stage_timings: TIMINGS,
  }
}

function detailResult(found: boolean): InitiativeDetailResult {
  return found
    ? {
        schema: 'sara.read-gateway.initiative.detail.v1',
        executed_shape: 'initiative.detail',
        status: 'success',
        retrieval: { initiative_ref: `initiative:${RELAUNCH}`, include_archived: false },
        initiatives: [
          {
            ...initiativePreview(1),
            ref: `initiative:${RELAUNCH}`,
            definition: 'Relaunch der Website.',
            hat_id: 'b61532d1-4128-4f31-8b32-1fc19386c6af',
            definition_truncated: false,
            mission_statement: 'Sichtbarkeit erhoehen.',
            mission_statement_truncated: false,
            mission_support_mode: 'coaching',
            mission_energy_profile: 'steady',
            risk_level: 'medium',
            estimated_weeks: 12,
            budget_planned: '50000.00',
            budget_external: '20000.00',
            budget_internal: '30000.00',
            kpi_recorded: true,
            task_rollup: {
              open_by_status: { backlog: 2, todo: 3, in_progress: 1, review: 0 },
              open_total: 6,
              overdue_count: 2,
            },
            archived_at: null,
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-08-01T00:00:00.000Z',
          },
        ],
        coverage: {
          returned_count: 1,
          requested_count: 1,
          has_more: false,
          predicate_exhausted: true,
          negative_claims_allowed: true,
          examined_count: 1,
        },
        limitations: [],
        stage_timings: TIMINGS,
      }
    : {
        schema: 'sara.read-gateway.initiative.detail.v1',
        executed_shape: 'initiative.detail',
        status: 'not_found',
        retrieval: { initiative_ref: `initiative:${RELAUNCH}`, include_archived: false },
        initiatives: [],
        coverage: {
          returned_count: 0,
          requested_count: 1,
          has_more: false,
          predicate_exhausted: true,
          negative_claims_allowed: true,
          examined_count: 0,
        },
        limitations: [
          `No initiative initiative:${RELAUNCH} is readable in this workspace. It does not exist, or it is archived and this read did not ask for archived initiatives.`,
        ],
        stage_timings: TIMINGS,
      }
}

/**
 * A stub gateway whose overrides may answer synchronously.
 *
 * Spelled out rather than reusing `Partial<InitiativeCanonicalReadGateway>`: the port returns
 * promises, every override here returns a plain fixture, and `Partial<…>` would demand a promise
 * from each of them. The awaiting is done below, so the type says so.
 */
function gateway(
  overrides: {
    overview?: (
      input: InitiativeOverviewInput
    ) => InitiativeOverviewResult | Promise<InitiativeOverviewResult>
    detail?: (
      input: InitiativeDetailInput
    ) => InitiativeDetailResult | Promise<InitiativeDetailResult>
    onOverview?: (input: InitiativeOverviewInput) => void
    onDetail?: (input: InitiativeDetailInput) => void
  } = {}
): InitiativeCanonicalReadGateway {
  return {
    overview: async (input) => {
      overrides.onOverview?.(input)
      return overrides.overview ? overrides.overview(input) : overviewResult({})
    },
    detail: async (input) => {
      overrides.onDetail?.(input)
      return overrides.detail ? overrides.detail(input) : detailResult(true)
    },
  }
}

function request(
  overrides: Partial<InitiativeWorkspaceReadInput> = {}
): InitiativeWorkspaceReadInput {
  return {
    domain: 'initiative',
    tenantId: TENANT,
    userId: USER,
    answerContract: 'list',
    readMode: 'overview',
    count: 10,
    ...overrides,
  }
}

describe('selectInitiativeReadShape', () => {
  it('maps each read mode to its own shape', () => {
    expect(selectInitiativeReadShape({ answerContract: 'list', readMode: 'overview' })).toBe(
      'initiative.overview'
    )
    expect(selectInitiativeReadShape({ answerContract: 'fact', readMode: 'detail' })).toBe(
      'initiative.detail'
    )
  })

  it('routes every interpretive contract to the disclosing shape rather than to the nearest one', () => {
    // Doc 48's unserved list — KPI time series, budget arithmetic, cross-initiative comparison —
    // arrives as exactly these three contracts. Answering any of them from a status word is the
    // failure this facade exists to stop.
    for (const contract of ['relationship', 'explain', 'research'] as AnswerContract[]) {
      expect(selectInitiativeReadShape({ answerContract: contract, readMode: 'overview' })).toBe(
        'initiative.interpretive_unavailable'
      )
    }
  })

  it('leaves every other contract on a real shape', () => {
    const served = ANSWER_CONTRACTS.filter(
      (contract) => !['relationship', 'explain', 'research'].includes(contract)
    )
    for (const contract of served) {
      expect(selectInitiativeReadShape({ answerContract: contract, readMode: 'overview' })).toBe(
        'initiative.overview'
      )
    }
  })
})

describe('InitiativeReadAdapter request validation', () => {
  it('refuses a record_ref on the overview instead of ignoring it', async () => {
    const adapter = new InitiativeReadAdapter(gateway())
    await expect(adapter.read(request({ recordRef: `initiative:${RELAUNCH}` }))).rejects.toThrow(
      ReadAdapterRequestError
    )
  })

  it('refuses a detail read without a record_ref', async () => {
    const adapter = new InitiativeReadAdapter(gateway())
    await expect(adapter.read(request({ readMode: 'detail' }))).rejects.toThrow(
      /requires record_ref/
    )
  })

  it('refuses overview-only selectors on a detail read', async () => {
    const adapter = new InitiativeReadAdapter(gateway())
    await expect(
      adapter.read(
        request({ readMode: 'detail', recordRef: `initiative:${RELAUNCH}`, type: 'campaign' })
      )
    ).rejects.toThrow(/not applied to it/)
  })

  it('refuses a record_ref that is not an initiative reference', async () => {
    const adapter = new InitiativeReadAdapter(gateway())
    await expect(
      adapter.read(request({ readMode: 'detail', recordRef: 'person:not-a-uuid' }))
    ).rejects.toThrow(/record_ref must be initiative/)
  })

  it('accepts the project spelling of an initiative reference', async () => {
    // The owner says Projects. Doc 48 measured that the `project` table has zero task links, so a
    // project ref in this product resolves to an initiative rather than to nothing.
    let seen: InitiativeDetailInput | null = null
    const adapter = new InitiativeReadAdapter(gateway({ onDetail: (input) => (seen = input) }))

    await adapter.read(request({ readMode: 'detail', recordRef: `project:${RELAUNCH}` }))

    expect(seen).toMatchObject({ initiativeId: RELAUNCH })
  })

  it('reports an unusable status selector as a request defect, not as a failed read', async () => {
    const adapter = new InitiativeReadAdapter(
      gateway({
        overview: () => {
          throw new Error('initiative status must be one of: active, paused, completed, archived.')
        },
      })
    )
    await expect(adapter.read(request({ status: ['erledigt'] }))).rejects.toThrow(
      ReadAdapterRequestError
    )
  })
})

describe('InitiativeReadAdapter envelope', () => {
  it('answers the overview authoritatively when the book was read whole', async () => {
    const adapter = new InitiativeReadAdapter(gateway())

    const result = await adapter.read(request({}))

    expect(result.meta.answerability.executed_shape).toBe('initiative.overview')
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.coverage.predicate_exhausted).toBe(true)
    expect(result.meta.source_refs).toEqual([initiativePreview(1).ref])
    expect(result.meta.stage_timings).toEqual(TIMINGS)
  })

  it('carries the task rollup on the detail record', async () => {
    const adapter = new InitiativeReadAdapter(gateway())

    const result = await adapter.read(
      request({ readMode: 'detail', answerContract: 'fact', recordRef: `initiative:${RELAUNCH}` })
    )

    expect(result.meta.answerability.executed_shape).toBe('initiative.detail')
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.records[0]?.task_rollup).toEqual({
      open_by_status: { backlog: 2, todo: 3, in_progress: 1, review: 0 },
      open_total: 6,
      overdue_count: 2,
    })
  })

  it('passes the archived ask through to the lookup rather than filtering afterwards', async () => {
    let seen: InitiativeDetailInput | null = null
    const adapter = new InitiativeReadAdapter(gateway({ onDetail: (input) => (seen = input) }))

    await adapter.read(
      request({
        readMode: 'detail',
        recordRef: `initiative:${RELAUNCH}`,
        status: ['archived'],
      })
    )

    expect(seen).toMatchObject({ includeArchived: true })
  })

  it('turns a reference that resolves to nothing into a named refusal', async () => {
    // The unified rule: never an empty authoritative envelope. An envelope IS a result, and a
    // result invites the reader to describe what it found.
    const adapter = new InitiativeReadAdapter(gateway({ detail: () => detailResult(false) }))

    await expect(
      adapter.read(request({ readMode: 'detail', recordRef: `initiative:${RELAUNCH}` }))
    ).rejects.toMatchObject({ name: 'ReadAdapterRequestError', code: 'not_found' })
  })

  it('runs nothing for a contract no reviewed shape serves, and says so first', async () => {
    let ran = false
    const adapter = new InitiativeReadAdapter(
      gateway({ onOverview: () => (ran = true), onDetail: () => (ran = true) })
    )

    const result = await adapter.read(request({ answerContract: 'explain' }))

    expect(ran).toBe(false)
    expect(result.records).toEqual([])
    expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
    expect(result.meta.answerability.reason_code).toBe('no_shape_serves_contract')
    expect(result.meta.limitations[0]).toContain('ran no query at all')
    // A shape that ran nothing reports no stages. Zeros would say it ran and was fast.
    expect(result.meta.stage_timings).toBeUndefined()
  })

  it('refuses to state a number when the contract asked for one', async () => {
    // The overview is an enumeration, not a counting shape. The shared rule is what decides this;
    // pinning it here keeps the domain honest if a counting shape is ever added without review.
    const adapter = new InitiativeReadAdapter(gateway())

    const result = await adapter.read(request({ answerContract: 'aggregate' }))

    expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
    expect(result.meta.answerability.reason_code).toBe('aggregate_without_count_shape')
  })

  it('reports a truncated scan as incomplete rather than as a complete book', async () => {
    const adapter = new InitiativeReadAdapter(
      gateway({
        overview: () =>
          overviewResult({
            initiatives: [initiativePreview(1), initiativePreview(2)],
            hasMore: true,
            exhausted: false,
          }),
      })
    )

    const result = await adapter.read(request({}))

    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(result.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
  })
})
