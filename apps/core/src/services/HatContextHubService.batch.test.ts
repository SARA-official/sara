import { beforeEach, describe, expect, it, vi } from 'vitest'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const HAT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const HAT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

interface MandateRow {
  hat_id: string
  tenant_id: string
  key: string
  value_json: Record<string, unknown>
  source: 'human' | 'ai'
  created_at: Date
}

const state = vi.hoisted(() => ({
  rows: [] as MandateRow[],
  executed: [] as Array<{
    table: string
    where: Array<{ column: string; operator: string; value: unknown }>
  }>,
}))

function createFakeDatabase() {
  const selectFrom = (table: string) => {
    const predicates: Array<{ column: string; operator: string; value: unknown }> = []
    const chain: any = {
      select: () => chain,
      selectAll: () => chain,
      where: (column: string, operator: string, value: unknown) => {
        predicates.push({ column, operator, value })
        return chain
      },
      orderBy: () => chain,
      execute: async () => {
        state.executed.push({ table, where: [...predicates] })
        if (table !== 'hat_meta') return []
        return state.rows
          .filter((row) =>
            predicates.every(({ column, operator, value }) => {
              const rowValue = row[column as keyof MandateRow]
              if (operator === '=') return rowValue === value
              if (operator === 'in' && Array.isArray(value)) return value.includes(rowValue)
              return true
            })
          )
          .sort((left, right) => right.created_at.getTime() - left.created_at.getTime())
      },
      executeTakeFirst: async () => {
        state.executed.push({ table, where: [...predicates] })
        if (table !== 'hats') return undefined
        const id = predicates.find(({ column }) => column === 'id')?.value
        const tenantId = predicates.find(({ column }) => column === 'tenant_id')?.value
        return id && tenantId === TENANT_ID ? { id, tenant_id: tenantId } : undefined
      },
    }
    return chain
  }
  return { selectFrom }
}

vi.mock('../config/database', () => ({ getDatabase: () => createFakeDatabase() }))

import { HatContextHubService } from './HatContextHubService'

function row(
  hatId: string,
  key: string,
  value: Record<string, unknown>,
  createdAt: string,
  tenantId = TENANT_ID
): MandateRow {
  return {
    hat_id: hatId,
    tenant_id: tenantId,
    key,
    value_json: value,
    source: 'human',
    created_at: new Date(createdAt),
  }
}

describe('HatContextHubService mandate summary batching', () => {
  beforeEach(() => {
    state.executed = []
    state.rows = [
      row(HAT_A, 'mandate.identity', { user_first_name: 'Sara' }, '2026-08-23T08:00:00Z'),
      row(
        HAT_A,
        'mandate.goals',
        { period_goals: [{ period_type: 'year', end_date: null, goals: [{ goal: 'Grow' }] }] },
        '2026-08-23T08:01:00Z'
      ),
      row(
        HAT_A,
        'mandate.constraints',
        { constraints: ['No external writes'], do_not_touch: [] },
        '2026-08-23T08:02:00Z'
      ),
      row(
        HAT_A,
        'mandate.operating_model',
        { stakeholders: [{ name: 'Owner' }], workflows: { intake: 'Inbox' } },
        '2026-08-23T08:03:00Z'
      ),
      row(HAT_A, 'mandate.sources', { urls: ['https://example.test'] }, '2026-08-23T08:04:00Z'),
      row(HAT_B, 'mandate.identity', { user_first_name: 'Northstar' }, '2026-08-23T08:05:00Z'),
      row(
        HAT_B,
        'mandate.goals',
        { period_goals: [{ goals: [{ goal: 'obsolete' }] }] },
        '2026-08-23T07:00:00Z'
      ),
      row(HAT_B, 'mandate.goals', {}, '2026-08-23T09:00:00Z'),
      row(
        HAT_A,
        'mandate.sources',
        { urls: ['https://other.test'] },
        '2026-08-23T10:00:00Z',
        OTHER_TENANT_ID
      ),
    ]
  })

  it('matches canonical single-profile scoring with one tenant-scoped statement', async () => {
    const service = new HatContextHubService()
    const batched = await service.getMandateProfileSummaries(TENANT_ID, [HAT_A, HAT_B])

    expect(state.executed).toHaveLength(1)
    expect(state.executed[0]).toMatchObject({ table: 'hat_meta' })
    expect(state.executed[0].where).toEqual(
      expect.arrayContaining([
        { column: 'tenant_id', operator: '=', value: TENANT_ID },
        { column: 'hat_id', operator: 'in', value: [HAT_A, HAT_B] },
      ])
    )

    state.executed = []
    const [singleA, singleB] = await Promise.all([
      service.getMandateProfile(TENANT_ID, HAT_A),
      service.getMandateProfile(TENANT_ID, HAT_B),
    ])

    expect(batched.get(HAT_A)).toEqual({
      completeness: singleA.completeness,
      autonomy_level: singleA.autonomy_level,
    })
    expect(batched.get(HAT_B)).toEqual({
      completeness: singleB.completeness,
      autonomy_level: singleB.autonomy_level,
    })
    expect(batched.get(HAT_A)).toEqual({ completeness: 100, autonomy_level: 'auto' })
    expect(batched.get(HAT_B)).toEqual({ completeness: 20, autonomy_level: 'manual' })
    expect(state.executed).toHaveLength(4)
  })

  it('returns defaults without querying for an empty authorized read set', async () => {
    const service = new HatContextHubService()
    await expect(service.getMandateProfileSummaries(TENANT_ID, [])).resolves.toEqual(new Map())
    expect(state.executed).toHaveLength(0)
  })
})
