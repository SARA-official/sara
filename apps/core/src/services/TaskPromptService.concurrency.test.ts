import { describe, expect, it } from 'vitest'
import { TaskPromptService } from './TaskPromptService'

type RevisionRow = Record<string, any>

class FakeSelectQuery {
  private filters: Array<{ column: string; value: unknown }> = []
  private sort: { column: string; direction: 'asc' | 'desc' } | null = null

  constructor(private rows: RevisionRow[]) {}

  selectAll() {
    return this
  }

  where(column: string, _operator: string, value: unknown) {
    this.filters.push({ column, value })
    return this
  }

  orderBy(column: string, direction: 'asc' | 'desc') {
    this.sort = { column, direction }
    return this
  }

  async executeTakeFirst() {
    const rows = this.rows.filter((row) =>
      this.filters.every(({ column, value }) => row[column] === value)
    )
    if (this.sort) {
      const { column, direction } = this.sort
      rows.sort((left, right) => {
        if (left[column] === right[column]) return 0
        const result = left[column] > right[column] ? 1 : -1
        return direction === 'desc' ? -result : result
      })
    }
    return rows[0]
  }
}

class FakeInsertQuery {
  private row: RevisionRow | null = null

  constructor(private db: ConcurrentTaskPromptDb) {}

  values(row: RevisionRow) {
    this.row = row
    return this
  }

  onConflict(
    configure: (conflict: { columns: (columns: string[]) => { doNothing: () => void } }) => unknown
  ) {
    configure({
      columns: (columns) => {
        this.db.conflictColumns.push(columns)
        return { doNothing: () => undefined }
      },
    })
    return this
  }

  returningAll() {
    return this
  }

  async executeTakeFirst() {
    if (!this.row) throw new Error('Missing insert row')
    return this.db.insertRevision(this.row)
  }
}

class ConcurrentTaskPromptDb {
  readonly rows: RevisionRow[] = []
  readonly conflictColumns: string[][] = []
  insertAttempts = 0

  private releaseConcurrentInserts: (() => void) | null = null
  private readonly concurrentInserts = new Promise<void>((resolve) => {
    this.releaseConcurrentInserts = resolve
  })

  selectFrom(table: string) {
    if (table !== 'task_prompt_revision') throw new Error(`Unexpected table: ${table}`)
    return new FakeSelectQuery(this.rows)
  }

  insertInto(table: string) {
    if (table !== 'task_prompt_revision') throw new Error(`Unexpected table: ${table}`)
    return new FakeInsertQuery(this)
  }

  async insertRevision(row: RevisionRow) {
    this.insertAttempts += 1
    if (this.insertAttempts === 2) this.releaseConcurrentInserts?.()
    await this.concurrentInserts

    const existing = this.rows.find(
      (candidate) =>
        candidate.tenant_id === row.tenant_id && candidate.revision_number === row.revision_number
    )
    if (existing) return undefined

    this.rows.push(row)
    return row
  }
}

const TENANT_ID = '00000000-0000-4000-8000-000000000001'

describe('TaskPromptService concurrent initialization', () => {
  it('returns the single winning draft when two first reads race', async () => {
    const db = new ConcurrentTaskPromptDb()
    const service = new TaskPromptService(db as any)

    const [first, second] = await Promise.all([
      service.getActiveRevision(TENANT_ID),
      service.getActiveRevision(TENANT_ID),
    ])

    expect(first.id).toBe(second.id)
    expect(first.revision_number).toBe(1)
    expect(first.status).toBe('draft')
    expect(db.rows).toHaveLength(1)
    expect(db.insertAttempts).toBe(2)
    expect(db.conflictColumns).toEqual([
      ['tenant_id', 'revision_number'],
      ['tenant_id', 'revision_number'],
    ])
  })
})


describe('TaskPromptService speculative reads', () => {
  it('never initializes a missing configuration for speculative audit preparation', async () => {
    const db = new ConcurrentTaskPromptDb()
    const service = new TaskPromptService(db as any)
    await expect(service.getActiveRevision(TENANT_ID, { createIfMissing: false }))
      .rejects.toThrow('unavailable for preparation')
    expect(db.insertAttempts).toBe(0)
    expect(db.rows).toHaveLength(0)
  })

  it('returns the same existing revision without changing normal lazy initialization', async () => {
    const db = new ConcurrentTaskPromptDb()
    const service = new TaskPromptService(db as any)
    const [created] = await Promise.all([service.getActiveRevision(TENANT_ID), service.getActiveRevision(TENANT_ID)])
    const existing = await service.getActiveRevision(TENANT_ID, { createIfMissing: false })
    expect(existing).toEqual(created)
    expect(db.insertAttempts).toBe(2)
    expect(db.rows).toHaveLength(1)
  })
})
