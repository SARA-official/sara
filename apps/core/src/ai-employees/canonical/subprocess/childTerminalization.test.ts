import { randomUUID } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../../config/database'
import type { Kysely } from 'kysely'
import type { CanonicalAgentSubprocessDispatchRow } from '../sources/research/context'
import {
  SubprocessResultConflictError,
  SubprocessResultPersistenceService,
} from './resultPersistence'
import {
  commitResearchChildTerminalResult,
  parseResearchChildStructuredCompletion,
  researchChildRuntimeDeadline,
  researchChildTerminalResultId,
  validateResearchChildExpectedOutput,
  validateResearchChildStructuredCompletion,
} from './childTerminalization'

const tenantId = randomUUID()
const sessionId = randomUUID()
const dispatchId = randomUUID()
const dispatch = {
  id: dispatchId,
  tenant_id: tenantId,
  child_session_id: sessionId,
  deadline_at: new Date('2026-09-30T06:30:00.000Z'),
} as CanonicalAgentSubprocessDispatchRow

function resultReader(rows: Array<{ id: string; terminal_status: string } | undefined>) {
  const executeTakeFirst = vi.fn(async () => rows.shift())
  const chain: Record<string, unknown> = { executeTakeFirst }
  chain.select = vi.fn(() => chain)
  chain.where = vi.fn(() => chain)
  return {
    db: { selectFrom: vi.fn(() => chain) } as unknown as Kysely<Database>,
    executeTakeFirst,
  }
}

afterEach(() => vi.restoreAllMocks())

describe('research child terminalization', () => {
  it('accepts only an exact bounded structured completion with explicit ref lists', () => {
    const completion = {
      result_json: { finding: 'The source says X' },
      evidence_refs: [{ evidence_ref: 'web:https://example.test/fact', version_ref: 'sha256:abc' }],
      artifact_refs: [],
      created_refs: [],
      unresolved: [],
      next_actions: [],
    }
    expect(parseResearchChildStructuredCompletion(JSON.stringify(completion))).toEqual(completion)
    expect(parseResearchChildStructuredCompletion('The source says X')).toBeNull()
    expect(
      parseResearchChildStructuredCompletion(
        JSON.stringify({ ...completion, result_json: undefined })
      )
    ).toBeNull()
    expect(
      parseResearchChildStructuredCompletion(
        JSON.stringify({ ...completion, evidence_refs: undefined })
      )
    ).toBeNull()
    expect(
      parseResearchChildStructuredCompletion(
        JSON.stringify({ ...completion, recipient_id: randomUUID() })
      )
    ).toBeNull()
    expect(validateResearchChildStructuredCompletion(completion)).toMatchObject({
      success: true,
      data: completion,
    })
    expect(
      validateResearchChildStructuredCompletion({ ...completion, extra_field: 'not allowed' })
    ).toMatchObject({ success: false })
  })

  it('extracts exactly one bounded JSON envelope after a short prose preface', () => {
    const completion = {
      result_json: { finding: 'The source says X' },
      evidence_refs: [{ evidence_ref: 'web:https://example.test/fact', version_ref: 'sha256:abc' }],
      artifact_refs: [],
      created_refs: [],
      unresolved: [],
      next_actions: [],
    }
    const envelope = JSON.stringify(completion)
    const preface = 'I have three independent corroborating sources on postgresql.org.\n\n'

    expect(preface.length).toBe(67)
    expect(parseResearchChildStructuredCompletion(`${preface}${envelope}`)).toEqual(completion)
    expect(parseResearchChildStructuredCompletion(`${'x'.repeat(257)}${envelope}`)).toBeNull()
    expect(parseResearchChildStructuredCompletion(`true\n${envelope}`)).toBeNull()
    expect(
      parseResearchChildStructuredCompletion('Here is the result: {not valid JSON}')
    ).toBeNull()
    expect(parseResearchChildStructuredCompletion(`${preface}only prose`)).toBeNull()
    expect(parseResearchChildStructuredCompletion(`${envelope}\n${envelope}`)).toBeNull()
    expect(parseResearchChildStructuredCompletion(`${envelope}\nextra trailing prose`)).toBeNull()
    expect(
      parseResearchChildStructuredCompletion(
        `${preface}${JSON.stringify({ ...completion, unresolved: undefined })}`
      )
    ).toBeNull()
  })

  it('accepts one fenced JSON object but keeps malformed refs and extra content fail-closed', () => {
    const completion = {
      result_json: { finding: 'The source says X' },
      evidence_refs: [{ evidence_ref: 'https://example.test/fact' }],
      artifact_refs: [],
      created_refs: [],
      unresolved: [{ unresolved_ref: 'release notes', reason_code: 'not_reachable' }],
      next_actions: [],
    }
    const envelope = JSON.stringify(completion)
    const fenced = `Both official sources agree.\n\n\`\`\`json\n${envelope}\n\`\`\``
    expect(parseResearchChildStructuredCompletion(fenced)).toEqual(completion)
    expect(parseResearchChildStructuredCompletion(`\`\`\`json\n${envelope}\n\`\`\``)).toEqual(
      completion
    )
    expect(parseResearchChildStructuredCompletion(`${fenced}\nextra answer`)).toBeNull()
    expect(
      parseResearchChildStructuredCompletion(`true\n\`\`\`json\n${envelope}\n\`\`\``)
    ).toBeNull()
    expect(
      parseResearchChildStructuredCompletion(`${'x'.repeat(257)}\`\`\`json\n${envelope}\n\`\`\``)
    ).toBeNull()
    expect(
      parseResearchChildStructuredCompletion(
        `\`\`\`json\n${JSON.stringify({ ...completion, evidence_refs: [{ evidence_ref: 'https://example.test/fact', version_ref: '' }] })}\n\`\`\``
      )
    ).toBeNull()
    expect(
      parseResearchChildStructuredCompletion(
        `\`\`\`json\n${JSON.stringify({ ...completion, unresolved: ['release notes unavailable'] })}\n\`\`\``
      )
    ).toBeNull()
  })

  it('validates the dispatch output schema, including required fields, and fails closed on unsupported constraints', () => {
    const expectedOutputSchema = {
      type: 'object',
      required: ['finding'],
      properties: { finding: { type: 'string' } },
    }
    expect(
      validateResearchChildExpectedOutput({ expectedOutputSchema, output: { finding: 'X' } }).valid
    ).toBe(true)
    expect(validateResearchChildExpectedOutput({ expectedOutputSchema, output: {} }).valid).toBe(
      false
    )
    expect(
      validateResearchChildExpectedOutput({
        expectedOutputSchema: { type: 'object', invented_constraint: true },
        output: { finding: 'X' },
      }).valid
    ).toBe(false)
  })

  it('uses one stable UUID for the dispatch result', () => {
    expect(researchChildTerminalResultId(dispatchId)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/
    )
    expect(researchChildTerminalResultId(dispatchId)).toBe(
      researchChildTerminalResultId(dispatchId)
    )
    expect(researchChildTerminalResultId(randomUUID())).not.toBe(
      researchChildTerminalResultId(dispatchId)
    )
  })

  it('keeps tenant/session binding without inheriting a dispatch admission deadline', () => {
    expect(researchChildRuntimeDeadline({ tenantId, sessionId, dispatch })).toBeNull()
    expect(() =>
      researchChildRuntimeDeadline({ tenantId: randomUUID(), sessionId, dispatch })
    ).toThrow(SubprocessResultConflictError)
    expect(() =>
      researchChildRuntimeDeadline({ tenantId, sessionId: randomUUID(), dispatch })
    ).toThrow(SubprocessResultConflictError)
  })

  it('refuses a foreign tenant or child before reading or writing', async () => {
    const { db } = resultReader([])
    const commit = vi.spyOn(SubprocessResultPersistenceService.prototype, 'commitTerminalResult')
    await expect(
      commitResearchChildTerminalResult({
        db,
        tenantId: randomUUID(),
        sessionId,
        dispatch,
        terminalStatus: 'deadline_exceeded',
        resultJson: {},
      })
    ).rejects.toBeInstanceOf(SubprocessResultConflictError)
    await expect(
      commitResearchChildTerminalResult({
        db,
        tenantId,
        sessionId: randomUUID(),
        dispatch,
        terminalStatus: 'failed',
        resultJson: {},
      })
    ).rejects.toBeInstanceOf(SubprocessResultConflictError)
    expect(db.selectFrom).not.toHaveBeenCalled()
    expect(commit).not.toHaveBeenCalled()
  })

  it('commits an expired child as a pending canonical result for the existing delivery sweep', async () => {
    const { db } = resultReader([undefined])
    const resultId = researchChildTerminalResultId(dispatchId)
    const commit = vi
      .spyOn(SubprocessResultPersistenceService.prototype, 'commitTerminalResult')
      .mockResolvedValue({
        status: 'committed',
        delivery: { result: { id: resultId, terminalStatus: 'deadline_exceeded' } },
      } as never)
    const outcome = await commitResearchChildTerminalResult({
      db,
      tenantId,
      sessionId,
      dispatch,
      terminalStatus: 'deadline_exceeded',
      resultJson: { reason_code: 'dispatch_deadline_exceeded' },
    })
    expect(outcome).toEqual({ terminalStatus: 'deadline_exceeded', resultId })
    expect(commit).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        subprocessId: dispatchId,
        candidate: expect.objectContaining({
          id: resultId,
          terminal_status: 'deadline_exceeded',
          result_json: { reason_code: 'dispatch_deadline_exceeded' },
        }),
      })
    )
  })

  it('commits a completed child with sourced findings through the same result owner', async () => {
    const { db } = resultReader([undefined])
    const resultId = researchChildTerminalResultId(dispatchId)
    const commit = vi
      .spyOn(SubprocessResultPersistenceService.prototype, 'commitTerminalResult')
      .mockResolvedValue({
        status: 'committed',
        delivery: { result: { id: resultId, terminalStatus: 'completed' } },
      } as never)
    const outcome = await commitResearchChildTerminalResult({
      db,
      tenantId,
      sessionId,
      dispatch,
      terminalStatus: 'completed',
      resultJson: { finding: 'Sourced fact' },
      evidenceRefs: [{ evidence_ref: 'web:https://example.test/fact' }],
    })
    expect(outcome).toEqual({ terminalStatus: 'completed', resultId })
    expect(commit).toHaveBeenCalledWith({
      tenantId,
      subprocessId: dispatchId,
      candidate: expect.objectContaining({
        id: resultId,
        tenant_id: tenantId,
        subprocess_id: dispatchId,
        terminal_status: 'completed',
        result_json: { finding: 'Sourced fact' },
        evidence_refs: [{ evidence_ref: 'web:https://example.test/fact' }],
      }),
    })
  })

  it('does not overwrite an existing cancellation or completed winner', async () => {
    const resultId = randomUUID()
    const { db } = resultReader([{ id: resultId, terminal_status: 'cancelled' }])
    const commit = vi.spyOn(SubprocessResultPersistenceService.prototype, 'commitTerminalResult')
    const outcome = await commitResearchChildTerminalResult({
      db,
      tenantId,
      sessionId,
      dispatch,
      terminalStatus: 'failed',
      resultJson: {},
    })
    expect(outcome).toEqual({ terminalStatus: 'cancelled', resultId })
    expect(commit).not.toHaveBeenCalled()
  })

  it('accepts the unique-row winner of a concurrent terminal race', async () => {
    const resultId = randomUUID()
    const { db } = resultReader([undefined, { id: resultId, terminal_status: 'completed' }])
    vi.spyOn(
      SubprocessResultPersistenceService.prototype,
      'commitTerminalResult'
    ).mockRejectedValue(new SubprocessResultConflictError('terminal winner exists'))
    const outcome = await commitResearchChildTerminalResult({
      db,
      tenantId,
      sessionId,
      dispatch,
      terminalStatus: 'failed',
      resultJson: {},
    })
    expect(outcome).toEqual({ terminalStatus: 'completed', resultId })
  })
})
