import { describe, expect, it } from 'vitest'

import type { WorkItem, WorkItemObservation } from '../src/index.js'
import {
  DEV_CONTROL_STATUS_VOCABULARY,
  WorkItemConflictError,
  mergeStoredWorkItems,
  parseWorkItemObservation,
  upsertStoredObservation,
  type StorageStatement,
  type StorageStatementResult,
  type WorkItemStoragePort,
} from '../src/store.js'

/**
 * DEV-603 durable slice, the store's half without a database: what it reads, what it hands the
 * domain, and what it writes. The database half (RLS, tenant CHECK, the ref primary key, the
 * runner path) is `apps/core/src/plugins/runner-host/dev-control-storage.integration.test.ts`.
 */
const TENANT = '11111111-1111-4111-8111-111111111111'
const T0 = Date.parse('2026-09-28T10:00:00.000Z')

const result = (
  rows: Record<string, unknown>[] = [],
  rowCount = rows.length
): StorageStatementResult => ({ rows, row_count: rowCount, truncated: false })

interface Recorded {
  readonly queries: StorageStatement[]
  readonly transactions: StorageStatement[][]
}

const fakeStorage = (
  queryRows: Record<string, unknown>[][],
  transactionResults: StorageStatementResult[][] = []
): WorkItemStoragePort & Recorded => {
  const queries: StorageStatement[] = []
  const transactions: StorageStatement[][] = []
  return {
    queries,
    transactions,
    query: async (statement) => {
      queries.push(statement)
      return result(queryRows.shift() ?? [])
    },
    transaction: async (statements) => {
      transactions.push([...statements])
      return {
        statements: transactionResults.shift() ?? statements.map(() => result([{ revision: 1 }])),
      }
    },
  }
}

const observation = (
  source: WorkItemObservation['ref']['source'],
  externalId: string,
  title: string,
  rawStatus: string,
  observedAtMs: number
): WorkItemObservation => ({ ref: { source, externalId }, title, rawStatus, observedAtMs })

let counter = 0
const context = {
  tenantId: TENANT,
  vocabulary: DEV_CONTROL_STATUS_VOCABULARY,
  newId: () => `item-${++counter}`,
}

describe('work-item store over the storage capability', () => {
  it('creates an unseen reference as a new item with one ref row, bound to the tenant', async () => {
    counter = 0
    const storage = fakeStorage([[]])
    const outcome = await upsertStoredObservation(
      storage,
      context,
      observation('github', '42', 'Fix login', 'triage', T0)
    )
    expect(outcome.created).toBe(true)
    expect(storage.queries[0]?.parameters).toEqual(['github', '42'])
    // Unknown stays unknown, with the raw string kept.
    expect(outcome.item.status.value).toBe('unknown')
    expect(outcome.item.rawStatus).toBe('triage')
    const [insertItem, insertRef] = storage.transactions[0]!
    expect(insertItem?.parameters?.slice(0, 2)).toEqual([TENANT, 'item-1'])
    expect(JSON.parse(insertItem?.parameters?.[2] as string)).toEqual(outcome.item)
    expect(insertRef?.parameters).toEqual([TENANT, 'github', '42', 'item-1'])
  })

  it('updates the stored item at its revision and keeps a manual title against a newer sync', async () => {
    counter = 0
    const stored: WorkItem = {
      id: 'item-7',
      refs: [
        { source: 'manual', externalId: 'local-1' },
        { source: 'github', externalId: '42' },
      ],
      title: { value: 'Corrected title', source: 'manual', observedAtMs: T0 },
      status: { value: 'open', source: 'github', observedAtMs: T0 },
      rawStatus: 'open',
    }
    const storage = fakeStorage(
      [[{ item_id: 'item-7', revision: 3, item: stored }]],
      [[result([{ revision: 4 }], 1)]]
    )
    const outcome = await upsertStoredObservation(
      storage,
      context,
      observation('github', '42', 'Sync title', 'closed', T0 + 60_000)
    )
    expect(outcome).toMatchObject({ created: false, revision: 4 })
    expect(outcome.item.title).toEqual(stored.title)
    expect(outcome.item.status.value).toBe('done')
    const [update] = storage.transactions[0]!
    expect(update?.parameters?.slice(0, 2)).toEqual(['item-7', 3])
  })

  it('refuses to report success when the row moved on (revision conflict)', async () => {
    const stored: WorkItem = {
      id: 'item-9',
      refs: [{ source: 'github', externalId: '9' }],
      title: { value: 'x', source: 'github', observedAtMs: T0 },
      status: { value: 'open', source: 'github', observedAtMs: T0 },
      rawStatus: 'open',
    }
    const storage = fakeStorage(
      [[{ item_id: 'item-9', revision: 2, item: stored }]],
      [[result([], 0)]]
    )
    await expect(
      upsertStoredObservation(storage, context, observation('github', '9', 'y', 'open', T0 + 1))
    ).rejects.toBeInstanceOf(WorkItemConflictError)
  })

  it('refuses a stored row whose shape is not a work item', async () => {
    const storage = fakeStorage([[{ item_id: 'item-1', revision: 1, item: { id: 'other' } }]])
    await expect(
      upsertStoredObservation(storage, context, observation('github', '1', 't', 'open', T0))
    ).rejects.toThrow(/expected shape/u)
    expect(storage.transactions).toEqual([])
  })

  it('merges deliberately and never writes on a domain refusal', async () => {
    const storage = fakeStorage([[]])
    expect(await mergeStoredWorkItems(storage, 'item-1', 'item-1')).toEqual({
      merged: false,
      refusal: 'SAME_ITEM',
    })
    expect(storage.transactions).toEqual([])
  })

  it('parses only well-formed observations', () => {
    expect(
      parseWorkItemObservation({
        ref: { source: 'github', externalId: '1' },
        title: 't',
        rawStatus: 'open',
        observedAtMs: T0,
      })
    ).not.toBeNull()
    for (const bad of [
      null,
      { ref: { source: 'jira', externalId: '1' }, title: 't', rawStatus: 'o', observedAtMs: T0 },
      { ref: { source: 'github', externalId: '' }, title: 't', rawStatus: 'o', observedAtMs: T0 },
      { ref: { source: 'github', externalId: '1' }, title: 't', rawStatus: 'o', observedAtMs: 1.5 },
      {
        ref: { source: 'github', externalId: '1' },
        title: 't',
        rawStatus: 'o',
        observedAtMs: T0,
        links: [{ url: 'u' }],
      },
    ]) {
      expect(parseWorkItemObservation(bad)).toBeNull()
    }
  })
})
