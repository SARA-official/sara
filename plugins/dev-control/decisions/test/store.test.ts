import { describe, expect, it } from 'vitest'

import type {
  StorageStatement,
  StorageStatementResult,
  WorkItemStoragePort,
} from '../../work-items/src/store.js'
import {
  DecisionConflictError,
  DecisionTransitionError,
  answerStoredDecision,
  listStoredDecisions,
  parseDecisionInput,
  upsertStoredDecision,
  type DecisionRecord,
} from '../src/store.js'

/**
 * D3: the decision store without a database -- what it parses, the transition rule taken from the
 * decision contract, and what it writes. The database half is
 * `apps/core/src/plugins/runner-host/dev-control-decisions.integration.test.ts`.
 */
const TENANT = '11111111-1111-4111-8111-111111111111'
const T0 = Date.parse('2026-09-29T10:00:00.000Z')

const result = (rows: Record<string, unknown>[] = [], rowCount = rows.length) =>
  ({ rows, row_count: rowCount, truncated: false }) satisfies StorageStatementResult

const fakeStorage = (
  queryRows: Record<string, unknown>[][],
  transactionResults: StorageStatementResult[][] = []
) => {
  const queries: StorageStatement[] = []
  const transactions: StorageStatement[][] = []
  const port: WorkItemStoragePort = {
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
  return { port, queries, transactions }
}

const context = { tenantId: TENANT, newId: () => 'd-1', nowMs: () => T0 }

const decided: DecisionRecord = {
  id: 'd-1',
  title: 'Plugin UI host',
  question: 'Who builds it?',
  status: 'decided',
  decision: 'The web lane builds it.',
  decidedAtMs: T0,
  workItemId: null,
  options: [],
  recipients: [],
  answer: null,
  createdAtMs: T0,
  updatedAtMs: T0,
}
const storedRow = (record: DecisionRecord, revision = 1) => ({
  decision_id: record.id,
  revision,
  record,
})

describe('decision store over the storage capability', () => {
  it('records a new decision bound to the tenant, stamping decidedAt when decided', async () => {
    const storage = fakeStorage([])
    const input = parseDecisionInput({
      title: ' Plugin UI host ',
      question: 'Who builds it?',
      status: 'decided',
      decision: 'The web lane builds it.',
    })
    const outcome = await upsertStoredDecision(storage.port, context, input!)
    expect(outcome).toMatchObject({ created: true, changed: true, revision: 1 })
    expect(outcome.decision).toEqual(decided)
    expect(storage.queries).toEqual([])
    expect(storage.transactions[0]?.[0]?.parameters?.slice(0, 3)).toEqual([
      TENANT,
      'd-1',
      'decided',
    ])
  })

  it('refuses malformed input, and a decided status without decision text', () => {
    expect(parseDecisionInput({ title: 'x', status: 'maybe' })).toBeNull()
    expect(parseDecisionInput({ title: '   ', status: 'proposed' })).toBeNull()
    expect(parseDecisionInput({ title: 'x', status: 'decided', decision: ' ' })).toBeNull()
    expect(parseDecisionInput({ title: 'x', status: 'proposed' })).toMatchObject({
      question: '',
      decision: '',
      workItemId: null,
    })
  })

  it('never overwrites a decided text: changing it is refused, superseding is allowed', async () => {
    const change = parseDecisionInput({
      id: 'd-1',
      title: decided.title,
      status: 'decided',
      decision: 'Another lane builds it.',
    })!
    await expect(
      upsertStoredDecision(fakeStorage([[storedRow(decided)]]).port, context, change)
    ).rejects.toBeInstanceOf(DecisionTransitionError)

    const same = { ...change, decision: decided.decision }
    const unchanged = await upsertStoredDecision(
      fakeStorage([[storedRow(decided)]]).port,
      context,
      same
    )
    expect(unchanged).toMatchObject({ changed: false, created: false })

    const storage = fakeStorage([[storedRow(decided, 3)]], [[result([{ revision: 4 }])]])
    const superseded = await upsertStoredDecision(storage.port, context, {
      ...same,
      status: 'superseded',
    })
    expect(superseded).toMatchObject({ changed: true, revision: 4 })
    expect(superseded.decision.status).toBe('superseded')
    expect(superseded.decision.decision).toBe(decided.decision)
    expect(storage.transactions[0]?.[0]?.parameters?.slice(0, 3)).toEqual(['d-1', 3, 'superseded'])
  })

  it('a superseded decision is final', async () => {
    const input = parseDecisionInput({ id: 'd-1', title: 'x', status: 'proposed' })!
    await expect(
      upsertStoredDecision(
        fakeStorage([[storedRow({ ...decided, status: 'superseded' })]]).port,
        context,
        input
      )
    ).rejects.toBeInstanceOf(DecisionTransitionError)
  })

  it('refuses a write whose revision moved underneath it', async () => {
    const proposed = { ...decided, status: 'proposed' as const, decision: '', decidedAtMs: null }
    const input = parseDecisionInput({
      id: 'd-1',
      title: 'x',
      status: 'decided',
      decision: 'y',
    })!
    await expect(
      upsertStoredDecision(
        fakeStorage([[storedRow(proposed)]], [[result([], 0)]]).port,
        context,
        input
      )
    ).rejects.toBeInstanceOf(DecisionConflictError)
  })

  it('lists stored records with a row bound', async () => {
    const storage = fakeStorage([[storedRow(decided)]])
    const listed = await listStoredDecisions(storage.port)
    expect(listed).toEqual({ decisions: [decided], truncated: false })
    expect(storage.queries[0]?.max_rows).toBe(1_000)
  })

  it('reads a 0.4.0 record as one without options, recipients or answer', async () => {
    const legacy: Record<string, unknown> = { ...decided }
    for (const key of ['options', 'recipients', 'answer']) delete legacy[key]
    const listed = await listStoredDecisions(
      fakeStorage([[{ decision_id: 'd-1', revision: 1, record: legacy }]]).port
    )
    expect(listed.decisions).toEqual([decided])
  })
})

describe('asked decisions: options, recipients and the answer (0.5.0)', () => {
  const T1 = T0 + 60_000
  const asked = {
    title: 'Plugin UI host',
    question: 'Who builds the plugin UI host?',
    status: 'proposed',
    options: [
      { label: 'Web lane', consequence: 'Plugins wait for the web lane.' },
      { label: 'Plugins lane', consequence: 'Web review is needed later.' },
    ],
    recipients: [{ kind: 'lane', id: 'owner', label: 'Owner' }],
  }
  const open: DecisionRecord = {
    ...decided,
    question: asked.question,
    status: 'proposed',
    decision: '',
    decidedAtMs: null,
    options: [
      { id: 'o1', label: 'Web lane', consequence: 'Plugins wait for the web lane.' },
      { id: 'o2', label: 'Plugins lane', consequence: 'Web review is needed later.' },
    ],
    recipients: [{ kind: 'lane', id: 'owner', label: 'Owner' }],
  }
  const answering = { nowMs: () => T1, answeredBy: 'user-1' }

  it('records options (ids by position) and recipients, and writes them as columns', async () => {
    const storage = fakeStorage([])
    const outcome = await upsertStoredDecision(storage.port, context, parseDecisionInput(asked)!)
    expect(outcome.decision).toEqual(open)
    expect(storage.transactions[0]?.[0]?.parameters?.slice(4)).toEqual([
      JSON.stringify(open.options),
      JSON.stringify(open.recipients),
      null,
      null,
      null,
    ])
  })

  it('applies the contract: two options, a recipient, and no decided text', async () => {
    const record = (input: Record<string, unknown>) =>
      upsertStoredDecision(fakeStorage([]).port, context, parseDecisionInput(input)!)
    await expect(record({ ...asked, options: [asked.options[0]] })).rejects.toThrow(
      /at least two options/
    )
    await expect(record({ ...asked, recipients: [] })).rejects.toThrow(/at least one target/)
    await expect(record({ ...asked, status: 'decided', decision: 'Web lane' })).rejects.toThrow(
      /decided by answering/
    )
    expect(
      parseDecisionInput({
        ...asked,
        options: [...asked.options, ...asked.options, { label: 'x' }],
      })
    ).toBeNull()
    expect(
      parseDecisionInput({ ...asked, recipients: [{ kind: 'person', id: 'x', label: 'x' }] })
    ).toBeNull()
  })

  it('answers an open decision: decided, the chosen label as its text, who and when', async () => {
    const storage = fakeStorage([[storedRow(open, 2)]], [[result([{ revision: 3 }])]])
    const outcome = await answerStoredDecision(storage.port, answering, {
      id: 'd-1',
      optionId: 'o2',
    })
    const answer = { requestId: 'd-1', optionId: 'o2', answeredBy: 'user-1', answeredAtMs: T1 }
    expect(outcome).toEqual({
      outcome: 'accepted',
      revision: 3,
      decision: {
        ...open,
        status: 'decided',
        decision: 'Plugins lane',
        decidedAtMs: T1,
        answer,
        updatedAtMs: T1,
      },
    })
    expect(storage.transactions[0]?.[0]?.parameters?.slice(0, 3)).toEqual(['d-1', 2, 'decided'])
    expect(storage.transactions[0]?.[0]?.parameters?.slice(6)).toEqual(['o2', 'user-1', T1])
  })

  it('refuses an unknown option and writes nothing', async () => {
    const storage = fakeStorage([[storedRow(open)]])
    expect(
      await answerStoredDecision(storage.port, answering, { id: 'd-1', optionId: 'o9' })
    ).toEqual({ outcome: 'refused', reason: 'UNKNOWN_OPTION' })
    expect(storage.transactions).toEqual([])
  })

  it('a second answer: the same option is unchanged, another is ALREADY_ANSWERED', async () => {
    const answered: DecisionRecord = {
      ...open,
      status: 'decided',
      decision: 'Web lane',
      decidedAtMs: T0,
      answer: { requestId: 'd-1', optionId: 'o1', answeredBy: 'user-0', answeredAtMs: T0 },
    }
    const same = fakeStorage([[storedRow(answered)]])
    expect(await answerStoredDecision(same.port, answering, { id: 'd-1', optionId: 'o1' })).toEqual(
      { outcome: 'unchanged', decision: answered, revision: 1 }
    )
    const other = fakeStorage([[storedRow(answered)]])
    expect(
      await answerStoredDecision(other.port, answering, { id: 'd-1', optionId: 'o2' })
    ).toEqual({ outcome: 'refused', reason: 'ALREADY_ANSWERED' })
    expect([...same.transactions, ...other.transactions]).toEqual([])
  })

  it('refuses a superseded or missing decision', async () => {
    const superseded = fakeStorage([[storedRow({ ...open, status: 'superseded' })]])
    expect(
      await answerStoredDecision(superseded.port, answering, { id: 'd-1', optionId: 'o1' })
    ).toEqual({ outcome: 'refused', reason: 'SUPERSEDED' })
    expect(
      await answerStoredDecision(fakeStorage([[]]).port, answering, { id: 'd-9', optionId: 'o1' })
    ).toEqual({ outcome: 'refused', reason: 'NOT_FOUND' })
  })
})
