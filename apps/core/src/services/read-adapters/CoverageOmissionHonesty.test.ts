import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { CanonicalTaskReadGateway } from './CanonicalTaskReadGateway'
import { COVERAGE_MATCH_COUNT_CEILING } from './ReadAdapter'
import { WorkspaceDocumentReadGateway } from './WorkspaceDocumentReadGateway'
import { WorkspaceNoteReadGateway } from './WorkspaceNoteReadGateway'

/**
 * The coverage contract, pinned where it was broken.
 *
 * Measured on the owner tenant 2026-08-30 (doc 51 §3): a task read returned 5 rows, reported
 * `examined_count: 6`, and therefore published `omitted_count: 1` — while 48 overdue open tasks
 * existed. Off by 42. The note read said the same about 17 notes, the document read about 909
 * assets. Calendar, contact and company reported the truth from the same envelope, so the model had
 * no way to tell an honest verdict from a fabricated one.
 *
 * The mechanism was always the same: `examined_count` carried the number of rows the PAGING
 * statement fetched, which is `count + 1` whenever anything remains, and the Broker publishes
 * `examined - returned` as `omitted_count`. The probe row is a yes/no answer to "is there more",
 * never a remainder.
 *
 * These tests script the driver rather than a database, so what they pin is the shape of the SQL
 * and the arithmetic over its results — which is exactly where the lie lived.
 */

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '84485db2-0c69-411a-bb35-39eeb31349f1'

interface ScriptedDb {
  db: Kysely<Database>
  queries: CompiledQuery[]
}

/** A Kysely whose driver answers each statement from `rowsFor`, and records every statement. */
function scriptedDb(rowsFor: (sql: string) => unknown[]): ScriptedDb {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return { rows: rowsFor(query.sql) }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used by these gateways')
      },
    }) as never

  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    queries,
  }
}

/** The bounded match count, recognised by the alias only it uses. */
function isMatchCount(sql: string): boolean {
  return sql.includes('AS matched')
}

function taskRow(id: string) {
  return {
    id,
    title: 'Angebot finalisieren',
    status: 'todo',
    priority: 'high',
    due_date: new Date('2026-05-08T23:59:59.000Z'),
    follow_up_at: null,
    updated_at: new Date('2026-08-27T09:12:00.000Z'),
    project_id: null,
    hat_id: null,
    company_id: null,
    assignee_user_profile_id: null,
    assigned_agent_id: null,
    person_id: null,
    assignee_display_name: null,
    blocked_reason: null,
    waiting_for_person_name: null,
    next_action: null,
    description: null,
    definition_of_done: null,
  }
}

function noteRow(id: string) {
  return {
    id,
    title: 'Projekt: Hotelfinanzierungen',
    preview_text: 'Kurzer Auszug',
    word_count: 120,
    status: 'active',
    pinned: true,
    note_folder_id: null,
    owner_id: USER,
    created_at: new Date('2026-08-20T10:00:00.000Z'),
    updated_at: new Date('2026-08-27T10:00:00.000Z'),
    current_asset_id: null,
    current_asset_version_id: null,
  }
}

function assetRow(id: string) {
  return {
    id,
    title: 'Vertrag 2026',
    description: null,
    original_filename: 'vertrag-2026.pdf',
    mime: 'application/pdf',
    size_bytes: 12_345,
    status: 'ready',
    owner_id: USER,
    created_at: new Date('2026-08-20T10:00:00.000Z'),
    updated_at: new Date('2026-08-20T10:00:00.000Z'),
  }
}

const IDS = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
  '55555555-5555-4555-8555-555555555555',
  '66666666-6666-4666-8666-666666666666',
]

describe('bounded workspace reads report a true remainder, not the probe row', () => {
  it('task due_scan: 48 matching, 5 returned, 43 omitted — not 1', async () => {
    // The audited read exactly: count=5, so the statement fetches 6 and the sixth is the probe.
    const page = IDS.map(taskRow)
    const { db, queries } = scriptedDb((sql) => {
      if (isMatchCount(sql)) return [{ matched: 48 }]
      if (sql.includes('AS undated')) return [{ undated: 73 }]
      if (sql.includes('FROM public.task t')) return page
      return []
    })
    const gateway = new CanonicalTaskReadGateway(db, () => new Date('2026-08-30T13:41:00.000Z'))

    try {
      const result = await gateway.dueScan({
        domain: 'task',
        tenantId: TENANT,
        userId: USER,
        answerContract: 'list',
        readMode: 'due_scan',
        dueRange: { direction: 'overdue' },
        count: 5,
      })

      expect(result.returned_count).toBe(5)
      expect(result.has_more).toBe(true)
      // The whole defect in one assertion: the population, not the page plus its probe.
      expect(result.examined_count).toBe(48)
      expect(result.examined_count - result.returned_count).toBe(43)
      // And never the number that made 48 tasks read as one.
      expect(result.examined_count - result.returned_count).not.toBe(1)
    } finally {
      await db.destroy()
    }

    const count = queries.find((query) => isMatchCount(query.sql))
    expect(count, 'the bounded match count must run').toBeDefined()
    // Bounded, so a pathological predicate cannot turn a five-row read into a full table scan.
    expect(count!.parameters).toContain(COVERAGE_MATCH_COUNT_CEILING)
    expect(count!.sql).toContain('count(*)')
  })

  it('task open_enumeration and recent_activity report the same true remainder', async () => {
    for (const readMode of ['open_enumeration', 'recent_activity'] as const) {
      const { db } = scriptedDb((sql) => {
        if (isMatchCount(sql)) return [{ matched: 121 }]
        if (sql.includes('FROM public.task t')) return IDS.slice(0, 4).map(taskRow)
        return []
      })
      const gateway = new CanonicalTaskReadGateway(db, () => new Date('2026-08-30T13:41:00.000Z'))

      try {
        const result = await gateway[
          readMode === 'open_enumeration' ? 'openEnumeration' : 'recentActivity'
        ]({
          domain: 'task',
          tenantId: TENANT,
          userId: USER,
          answerContract: 'list',
          readMode,
          count: 3,
        })

        expect(result.returned_count, readMode).toBe(3)
        expect(result.has_more, readMode).toBe(true)
        expect(result.examined_count, readMode).toBe(121)
      } finally {
        await db.destroy()
      }
    }
  })

  it('note recency: the 17-note book is not "1 omitted"', async () => {
    const { db, queries } = scriptedDb((sql) => {
      if (isMatchCount(sql)) return [{ matched: 17 }]
      if (sql.includes('FROM public.notes n')) return IDS.slice(0, 4).map(noteRow)
      return []
    })
    const gateway = new WorkspaceNoteReadGateway(db)

    try {
      const result = await gateway.recency({
        domain: 'note',
        tenantId: TENANT,
        userId: USER,
        answerContract: 'list',
        readMode: 'recency',
        count: 3,
      })

      expect(result.returned_count).toBe(3)
      expect(result.has_more).toBe(true)
      expect(result.examined_count).toBe(17)
      expect(result.examined_count - result.returned_count).toBe(14)
    } finally {
      await db.destroy()
    }

    const count = queries.find((query) => isMatchCount(query.sql))
    expect(count).toBeDefined()
    expect(count!.parameters).toContain(COVERAGE_MATCH_COUNT_CEILING)
  })

  it('document recency: 909 ready assets are not "1 omitted"', async () => {
    const { db, queries } = scriptedDb((sql) => {
      if (isMatchCount(sql)) return [{ matched: 909 }]
      if (sql.includes('AS non_ready')) return [{ non_ready: 311 }]
      if (sql.includes('FROM public.assets a')) return IDS.slice(0, 4).map(assetRow)
      return []
    })
    const gateway = new WorkspaceDocumentReadGateway(db)

    try {
      const result = await gateway.recency({
        domain: 'document',
        tenantId: TENANT,
        userId: USER,
        answerContract: 'list',
        readMode: 'recency',
        count: 3,
      })

      expect(result.returned_count).toBe(3)
      expect(result.has_more).toBe(true)
      expect(result.examined_count).toBe(909)
      expect(result.examined_count - result.returned_count).toBe(906)
    } finally {
      await db.destroy()
    }

    // Two counts now run over the assets table and they answer different questions: the status
    // disclosure counts what the filter EXCLUDED, this one counts what it MATCHED. Neither replaces
    // the other, so both must be present.
    expect(queries.filter((query) => isMatchCount(query.sql))).toHaveLength(1)
    expect(queries.filter((query) => query.sql.includes('AS non_ready'))).toHaveLength(1)
  })

  it('never reports a negative remainder when the count lags the page', async () => {
    // A count taken from a snapshot that has since lost rows must not produce examined < returned:
    // the Broker publishes the difference, and a negative omission is a coverage fact nobody can
    // act on. `Math.max` is the guard, and this is the case that exercises it.
    const { db } = scriptedDb((sql) => {
      if (isMatchCount(sql)) return [{ matched: 0 }]
      if (sql.includes('FROM public.notes n')) return IDS.slice(0, 2).map(noteRow)
      return []
    })
    const gateway = new WorkspaceNoteReadGateway(db)

    try {
      const result = await gateway.recency({
        domain: 'note',
        tenantId: TENANT,
        userId: USER,
        answerContract: 'list',
        readMode: 'recency',
        count: 3,
      })

      expect(result.returned_count).toBe(2)
      expect(result.has_more).toBe(false)
      expect(result.examined_count).toBe(2)
      expect(result.examined_count - result.returned_count).toBe(0)
    } finally {
      await db.destroy()
    }
  })

  it('discloses a saturated count as a floor instead of publishing the cap as a total', async () => {
    const { db } = scriptedDb((sql) => {
      if (isMatchCount(sql)) return [{ matched: COVERAGE_MATCH_COUNT_CEILING }]
      if (sql.includes('FROM public.notes n')) return IDS.slice(0, 4).map(noteRow)
      return []
    })
    const gateway = new WorkspaceNoteReadGateway(db)

    try {
      const result = await gateway.recency({
        domain: 'note',
        tenantId: TENANT,
        userId: USER,
        answerContract: 'list',
        readMode: 'recency',
        count: 3,
      })

      expect(result.examined_count).toBe(COVERAGE_MATCH_COUNT_CEILING)
      expect(result.limitations.join(' ')).toMatch(/floor, not a total/i)
    } finally {
      await db.destroy()
    }
  })
})
