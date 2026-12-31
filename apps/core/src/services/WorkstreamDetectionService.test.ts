import { describe, expect, it } from 'vitest'
import { WorkstreamDetectionService } from './WorkstreamDetectionService'

const TENANT_ID = 'tenant-owner'
const OTHER_TENANT_ID = 'tenant-other'
const COHORT_ID = 'cohort-1'
const THREAD_ONE_ID = 'thread-1'
const THREAD_TWO_ID = 'thread-2'
const OTHER_THREAD_ID = 'thread-other'
const OLD_KEY = 'cohort-1:answers in mÃ¤rz'
const TARGET_KEY = 'cohort-1:answers in märz'

type Row = Record<string, unknown>

type Condition =
  | { kind: 'comparison'; column: string; operator: string; value: unknown }
  | { kind: 'or'; conditions: Condition[] }

interface FakeDatabaseState {
  emailThreads: Row[]
  participants: Row[]
  workstreams: Row[]
  workstreamLocks: number
}

function makeConditionBuilder() {
  const builder = ((column: string, operator: string, value: unknown) => ({
    kind: 'comparison' as const,
    column,
    operator,
    value,
  })) as ((column: string, operator: string, value: unknown) => Condition) & {
    or: (conditions: Condition[]) => Condition
  }
  builder.or = (conditions) => ({ kind: 'or', conditions })
  return builder
}

function matches(row: Row, condition: Condition): boolean {
  if (condition.kind === 'or') return condition.conditions.some((entry) => matches(row, entry))

  const actual = row[condition.column]
  switch (condition.operator) {
    case '=':
      return actual === condition.value
    case 'is not':
      return actual !== condition.value
    case 'in':
      return (condition.value as unknown[]).includes(actual)
    case '@>': {
      const expected = JSON.parse(String(condition.value)) as unknown[]
      return (
        Array.isArray(actual) &&
        expected.every((entry) => actual.map(String).includes(String(entry)))
      )
    }
    default:
      throw new Error(`Unsupported fake query operator: ${condition.operator}`)
  }
}

function databaseRow(values: Row): Row {
  return {
    ...values,
    ...(typeof values.thread_ids === 'string'
      ? { thread_ids: JSON.parse(values.thread_ids) as unknown[] }
      : {}),
    ...(typeof values.participant_ids === 'string'
      ? { participant_ids: JSON.parse(values.participant_ids) as unknown[] }
      : {}),
  }
}

function createFakeDatabase(state: FakeDatabaseState) {
  const tableRows = (table: string): Row[] => {
    if (table === 'email_thread') return state.emailThreads
    if (table === 'thread_participant') return state.participants
    if (table === 'communication_workstream') return state.workstreams
    throw new Error(`Unexpected table: ${table}`)
  }

  const trx = {
    selectFrom(table: string) {
      const conditions: Condition[] = []
      const query = {
        select: () => query,
        where(first: string | ((eb: unknown) => Condition), operator?: string, value?: unknown) {
          conditions.push(
            typeof first === 'function'
              ? first(makeConditionBuilder())
              : { kind: 'comparison', column: first, operator: operator || '=', value }
          )
          return query
        },
        orderBy: () => query,
        forUpdate: () => {
          if (table === 'communication_workstream') state.workstreamLocks += 1
          return query
        },
        async execute() {
          return tableRows(table).filter((row) =>
            conditions.every((clause) => matches(row, clause))
          )
        },
        async executeTakeFirst() {
          return (await query.execute())[0]
        },
      }
      return query
    },
    updateTable(table: string) {
      const conditions: Condition[] = []
      let updateValues: Row = {}
      const query = {
        set(values: Row) {
          updateValues = values
          return query
        },
        where(column: string, operator: string, value: unknown) {
          conditions.push({ kind: 'comparison', column, operator, value })
          return query
        },
        async executeTakeFirst() {
          const affectedRows = tableRows(table).filter((row) =>
            conditions.every((clause) => matches(row, clause))
          )
          for (const row of affectedRows) Object.assign(row, updateValues)
          return { numUpdatedRows: BigInt(affectedRows.length) }
        },
      }
      return query
    },
    insertInto(table: string) {
      let insertValues: Row = {}
      let conflictUpdateValues: Row = {}
      const query = {
        values(values: Row) {
          insertValues = values
          return query
        },
        onConflict(configure: (onConflict: unknown) => unknown) {
          configure({
            columns: () => ({
              doUpdateSet: (values: Row) => {
                conflictUpdateValues = values
              },
            }),
          })
          return query
        },
        async execute() {
          const rows = tableRows(table)
          const existing = rows.find(
            (row) =>
              row.tenant_id === insertValues.tenant_id &&
              row.workstream_key === insertValues.workstream_key
          )
          if (existing) Object.assign(existing, databaseRow(conflictUpdateValues))
          else rows.push(databaseRow(insertValues))
        },
      }
      return query
    },
  }

  return {
    transaction: () => ({
      execute: (run: (transaction: typeof trx) => Promise<unknown>) => run(trx),
    }),
  }
}

function serviceForState(state: FakeDatabaseState): WorkstreamDetectionService {
  const database = createFakeDatabase(state) as unknown as ConstructorParameters<
    typeof WorkstreamDetectionService
  >[0]
  return new WorkstreamDetectionService(database)
}

function thread(id: string, subject: string, messageCount: number): Row {
  const lastMessageAt = new Date('2026-10-01T12:00:00.000Z')
  return {
    id,
    tenant_id: TENANT_ID,
    subject_canonical: subject,
    ai_summary: null,
    first_message_at: new Date('2026-09-30T12:00:00.000Z'),
    last_message_at: lastMessageAt,
    message_count: messageCount,
    last_direction: 'inbound',
    waiting_on: 'none',
  }
}

function workstream(input: {
  id: string
  tenantId?: string
  key: string
  threadIds: string[]
  participantIds: string[]
  cohortId?: string | null
}): Row {
  return {
    id: input.id,
    tenant_id: input.tenantId || TENANT_ID,
    workstream_key: input.key,
    thread_ids: input.threadIds,
    participant_ids: input.participantIds,
    cohort_id: input.cohortId === undefined ? COHORT_ID : input.cohortId,
    thread_count: input.threadIds.length,
    message_count: 5,
  }
}

function participant(threadId: string, contactId: string): Row {
  return { thread_id: threadId, contact_id: contactId }
}

function createState(overrides: Partial<FakeDatabaseState> = {}): FakeDatabaseState {
  return {
    emailThreads: [
      thread(THREAD_ONE_ID, 'Answers in März', 3),
      thread(THREAD_TWO_ID, 'Answers in März', 2),
      thread(OTHER_THREAD_ID, 'Another subject', 4),
    ],
    participants: [
      participant(THREAD_ONE_ID, 'contact-1'),
      participant(THREAD_TWO_ID, 'contact-2'),
    ],
    workstreams: [],
    workstreamLocks: 0,
    ...overrides,
  }
}

describe('WorkstreamDetectionService refresh re-key', () => {
  it('re-keys a homogeneous multi-thread workstream in place and leaves no stale row', async () => {
    const state = createState({
      workstreams: [
        workstream({
          id: 'workstream-preserved',
          key: OLD_KEY,
          threadIds: [THREAD_ONE_ID, THREAD_TWO_ID],
          participantIds: ['contact-1', 'contact-2'],
        }),
        workstream({
          id: 'foreign-workstream',
          tenantId: OTHER_TENANT_ID,
          key: TARGET_KEY,
          threadIds: [THREAD_ONE_ID],
          participantIds: ['other-contact'],
        }),
      ],
    })
    const service = serviceForState(state)

    await service.refreshForThread({
      tenantId: TENANT_ID,
      threadId: THREAD_ONE_ID,
      cohortId: COHORT_ID,
    })
    await service.refreshForThread({
      tenantId: TENANT_ID,
      threadId: THREAD_TWO_ID,
      cohortId: COHORT_ID,
    })

    const tenantWorkstreams = state.workstreams.filter((row) => row.tenant_id === TENANT_ID)
    expect(tenantWorkstreams).toHaveLength(1)
    expect(tenantWorkstreams[0]).toMatchObject({
      id: 'workstream-preserved',
      workstream_key: TARGET_KEY,
      thread_ids: [THREAD_ONE_ID, THREAD_TWO_ID],
      participant_ids: ['contact-1', 'contact-2'],
      thread_count: 2,
      message_count: 5,
    })
    expect(state.workstreams.find((row) => row.id === 'foreign-workstream')).toMatchObject({
      tenant_id: OTHER_TENANT_ID,
      workstream_key: TARGET_KEY,
      thread_ids: [THREAD_ONE_ID],
    })
    expect(state.workstreamLocks).toBeGreaterThan(0)
  })

  it('keeps a mixed source group intact and preserves normal target upsert behavior', async () => {
    const state = createState({
      emailThreads: [
        thread(THREAD_ONE_ID, 'Answers in März', 3),
        thread(THREAD_TWO_ID, 'A separate topic', 2),
      ],
      workstreams: [
        workstream({
          id: 'mixed-source',
          key: OLD_KEY,
          threadIds: [THREAD_ONE_ID, THREAD_TWO_ID],
          participantIds: ['contact-1', 'contact-2'],
        }),
      ],
    })
    const service = serviceForState(state)

    await service.refreshForThread({
      tenantId: TENANT_ID,
      threadId: THREAD_ONE_ID,
      cohortId: COHORT_ID,
    })

    expect(state.workstreams).toHaveLength(2)
    expect(state.workstreams.find((row) => row.id === 'mixed-source')).toMatchObject({
      workstream_key: OLD_KEY,
      thread_ids: [THREAD_ONE_ID, THREAD_TWO_ID],
    })
    expect(state.workstreams.find((row) => row.workstream_key === TARGET_KEY)).toMatchObject({
      thread_ids: [THREAD_ONE_ID],
      thread_count: 1,
      message_count: 3,
    })
  })

  it('does not rename a source row when the target key already exists', async () => {
    const state = createState({
      workstreams: [
        workstream({
          id: 'colliding-source',
          key: OLD_KEY,
          threadIds: [THREAD_ONE_ID],
          participantIds: ['contact-1'],
        }),
        workstream({
          id: 'existing-target',
          key: TARGET_KEY,
          threadIds: [OTHER_THREAD_ID],
          participantIds: ['contact-other'],
        }),
      ],
    })
    const service = serviceForState(state)

    await service.refreshForThread({
      tenantId: TENANT_ID,
      threadId: THREAD_ONE_ID,
      cohortId: COHORT_ID,
    })

    expect(state.workstreams).toHaveLength(2)
    expect(state.workstreams.find((row) => row.id === 'colliding-source')).toMatchObject({
      workstream_key: OLD_KEY,
      thread_ids: [THREAD_ONE_ID],
    })
    expect(state.workstreams.find((row) => row.id === 'existing-target')).toMatchObject({
      workstream_key: TARGET_KEY,
      thread_ids: [OTHER_THREAD_ID, THREAD_ONE_ID],
      thread_count: 2,
      message_count: 7,
    })
  })
})
