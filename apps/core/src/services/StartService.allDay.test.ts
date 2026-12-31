import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { CompiledQuery, DatabaseConnection, Driver, QueryResult } from 'kysely'
import { describe, expect, it } from 'vitest'

import type { Database } from '../config/database'
import { StartService, type StartCalendarItem } from './StartService'

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const USER_ID = '20000000-0000-4000-8000-000000000002'

function occurrence(start: string, exclusiveEnd: string) {
  return {
    id: `${start}-${exclusiveEnd}`,
    title: 'All-day occurrence',
    description: null,
    location: null,
    start_time: new Date(`${start}T00:00:00.000Z`),
    end_time: new Date(`${exclusiveEnd}T00:00:00.000Z`),
    start_date: null,
    end_date: null,
    all_day: false,
    raw: { type: 'occurrence' },
    series_master_is_all_day: true,
    status: 'confirmed',
    provider_id: 'microsoft',
    provider_event_id: 'occurrence-1',
    source_account_id: 'account-1',
  }
}

async function todayItems(
  localDay: string,
  source: ReturnType<typeof occurrence> | Record<string, unknown>
): Promise<{ items: StartCalendarItem[]; calendarSql: string }> {
  let calendarSql = ''
  const driver: Driver = {
    async init() {},
    async destroy() {},
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async acquireConnection(): Promise<DatabaseConnection> {
      return {
        executeQuery: async <R>(query: CompiledQuery): Promise<QueryResult<R>> => {
          if (query.sql.includes('"user_preferences"')) {
            return {
              rows: [{ additional_preferences: { locale: { time_zone: 'Europe/Vienna' } } }] as R[],
            }
          }
          calendarSql = query.sql
          return { rows: [{ ...source, local_day: localDay }] as R[] }
        },
        // eslint-disable-next-line require-yield
        async *streamQuery() {
          throw new Error('streaming is not used by Today')
        },
      }
    },
  }
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  try {
    const service = new StartService(db) as unknown as {
      loadUpcomingCalendarSection(input: {
        tenantId: string
        userId: string
      }): Promise<{ items: StartCalendarItem[] }>
    }
    const result = await service.loadUpcomingCalendarSection({
      tenantId: TENANT_ID,
      userId: USER_ID,
    })
    return { items: result.items, calendarSql }
  } finally {
    await db.destroy()
  }
}

describe('Today all-day date spans', () => {
  it('inherits UTC-midnight occurrences and shows only inclusive local dates', async () => {
    const single = occurrence('2026-10-03', '2026-10-04')
    const onStart = await todayItems('2026-10-03', single)
    expect(onStart.items).toMatchObject([
      {
        is_all_day: true,
        start_date: '2026-10-03',
        end_date: '2026-10-03',
        start_at: '2026-10-03T00:00:00.000Z',
        end_at: '2026-10-03T00:00:00.000Z',
      },
    ])
    expect((await todayItems('2026-10-04', single)).items).toEqual([])

    const multi = occurrence('2026-10-06', '2026-10-09')
    for (const day of ['2026-10-06', '2026-10-07', '2026-10-08']) {
      expect((await todayItems(day, multi)).items).toMatchObject([
        { is_all_day: true, start_date: '2026-10-06', end_date: '2026-10-08' },
      ])
    }
    expect((await todayItems('2026-10-09', multi)).items).toEqual([])

    // Calendar's same-account master lookup and the unchanged scoped candidate query run first.
    expect(onStart.calendarSql).toContain('master.tenant_id = ce.tenant_id')
    expect(onStart.calendarSql).toContain('master.user_id = ce.user_id')
    expect(onStart.calendarSql).toContain('master.source_account_id = ce.source_account_id')
    expect(onStart.calendarSql).toContain('ce.tenant_id')
    expect(onStart.calendarSql).toContain('ce.user_id')
    expect(onStart.calendarSql).toContain('COALESCE(ce.is_all_day, false) = false')
  })

  it('keeps explicit timed occurrences timed and prefers stored dates on all-day rows', async () => {
    const timed = {
      ...occurrence('2026-10-03', '2026-10-04'),
      raw: { isAllDay: false },
    }
    expect((await todayItems('2026-10-04', timed)).items).toMatchObject([
      { is_all_day: false, start_date: null, end_date: null },
    ])

    const stored = {
      ...occurrence('2026-10-03', '2026-10-04'),
      all_day: true,
      start_date: '2026-10-03',
      end_date: '2026-10-03',
    }
    expect((await todayItems('2026-10-03', stored)).items).toMatchObject([
      { is_all_day: true, start_date: '2026-10-03', end_date: '2026-10-03' },
    ])
    expect((await todayItems('2026-10-04', stored)).items).toEqual([])
  })
})
