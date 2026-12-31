import { describe, it, expect, vi } from 'vitest'
import { Kysely, PostgresDialect, type PostgresPoolClient } from 'kysely'
import type { Database } from '../../config/database'
vi.mock('./HintJudgmentService', () => ({ HintJudgmentService: class {} }))
import { CalendarIdentityService, readStoredSameEventGroups } from './CalendarIdentityService'
import { buildHints, allItems } from './hints'
import { collapseTests } from './semantics'
const scope = { tenantId: 'tenant', userId: 'user' }
const event = (ref: string, count: number) => ({
  ref,
  title: 'Jour Fix',
  ical_uid: ref,
  source_refs: [ref],
  source_account_id: 'same',
  provider_calendar_id: 'same-calendar',
  hint_meaning: 'appointment',
  is_all_day: false,
  start_at: '2026-10-26T08:15:00Z',
  end_at: '2026-10-26T09:00:00Z',
  days: ['2026-10-26'],
  participants: Array.from({ length: count }, (_, index) => ({
    email: `person-${index}@example.org`,
  })),
})

it('reads the stored calendar copy groups in one tenant- and user-scoped lookup', async () => {
  const saved = {
    items: [
      { source_refs: ['a', 'b', 'c'], same_event_group: 'b' },
      { source_refs: ['d'], same_event_group: 'd' },
      { source_refs: ['e', 'f'], same_event_group: null },
    ],
    from_day: '2026-10-26',
    through_day: '2026-11-02',
    time_zone: 'Europe/Vienna',
  }
  const query = vi.fn(async () => ({ command: 'SELECT', rowCount: 1, rows: [saved] }))
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: {
        connect: async () => ({ query: query as unknown as PostgresPoolClient['query'], release() {} }),
        end: async () => {},
      },
    }),
  })
  try {
    const result = await readStoredSameEventGroups(db, scope, ['a', 'b', 'c', 'd', 'f'])
    expect(result.groups).toEqual(new Map([['a', 'b'], ['b', 'b'], ['c', 'b'], ['f', 'e']]))
    expect(result.window).toEqual({ fromDay: '2026-10-26', throughDay: '2026-11-02', timeZone: 'Europe/Vienna' })
    expect(query).toHaveBeenCalledTimes(1)
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('from "lagebild_section" where "tenant_id" = $1 and "user_id" = $2 and "section" = $3'),
      [scope.tenantId, scope.userId, 'calendar']
    )
  } finally {
    await db.destroy()
  }
})

describe('governed occurrence identity before overlap counts', () => {
  it('merges the measured same-calendar 14/11 subset shape only with a positive stored Jev judgment', async () => {
    const judge = vi.fn(async () => ({ kind: 'same_event', same: true }))
    const result = await new CalendarIdentityService({ judge } as any).confirm(
      scope,
      [event('a', 14), event('b', 11)],
      Infinity
    )
    expect(judge).toHaveBeenCalledTimes(1)
    expect(judge).toHaveBeenCalledWith(
      scope,
      expect.objectContaining({
        kind: 'same_event',
        evidence: expect.objectContaining({
          a_participants: 14,
          b_participants: 11,
          shared_participants: 11,
          participant_subset: true,
        }),
        a: expect.objectContaining({ participants: expect.any(Array) }),
      })
    )
    expect(result).toHaveLength(1)
    expect(result[0].source_refs).toEqual(['a', 'b'])
    expect(result[0].ical_uids).toEqual(['a', 'b'])
    expect(allItems(buildHints(collapseTests(result), collapseTests([])))).toHaveLength(0)
  })
  it('retains distinct homonymous meetings when the contextual judgment says they differ', async () => {
    const result = await new CalendarIdentityService({
      judge: vi.fn(async () => ({ kind: 'same_event', same: false })),
    } as any).confirm(scope, [event('a', 14), event('b', 11)], Infinity)
    expect(result).toHaveLength(2)
    expect(result.every((row) => !row.identity_uncertain)).toBe(true)
  })
  it('does not claim a definite duplicate count/overlap when identity evidence is unavailable', async () => {
    const result = await new CalendarIdentityService({
      judge: vi.fn(async () => null),
    } as any).confirm(scope, [event('a', 14), event('b', 11)], Infinity)
    expect(result).toHaveLength(2)
    expect(result.every((row) => row.identity_uncertain)).toBe(true)
    expect(allItems(buildHints(collapseTests(result), collapseTests([])))).toHaveLength(0)
  })
  it('does not merge an inconsistent identity graph or turn it into a definite overlap', async () => {
    const judge = vi.fn(async (_scope: any, input: any) => ({
      kind: 'same_event',
      same: !(input.a.ref === 'a' && input.b.ref === 'c'),
    }))
    const result = await new CalendarIdentityService({ judge } as any).confirm(
      scope,
      [event('a', 14), event('b', 11), event('c', 9)],
      Infinity
    )
    expect(result.every((row) => row.identity_uncertain)).toBe(true)
    expect(allItems(buildHints(collapseTests(result), collapseTests([])))).toHaveLength(0)
  })
})
