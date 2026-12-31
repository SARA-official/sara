import { describe, expect, it } from 'vitest'
import {
  contentHash,
  readContentProof,
  recordContentProof,
  withContentProof,
} from './agentContentProof'

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const SUBTASK = '50000000-0000-4000-8000-000000000001'
const RESULT = '60000000-0000-4000-8000-000000000001'

const db = {} as any

const input = (toolName: string, payload: Record<string, unknown> = {}) =>
  ({ tenantId: TENANT_ID, agentId: 'agent', toolName, payload }) as any

describe('agent content proofs', () => {
  it('records the content before and after an update', async () => {
    const writerInput = input('task_subtask_update', { subtask_id: SUBTASK })
    const before = contentHash('task_subtask', { title: 'Call', blocked_reason: null })
    const after = contentHash('task_subtask', { title: 'Call back', blocked_reason: 'waiting' })
    const result = await withContentProof(writerInput, db, async () => {
      recordContentProof(writerInput, { table: 'task_subtask', id: SUBTASK, before, after })
      return `OK: updated subtask ${SUBTASK}`
    })
    expect(result!.startsWith(`OK: updated subtask ${SUBTASK}\n`)).toBe(true)
    expect(readContentProof(result)).toEqual({
      table: 'task_subtask',
      id: SUBTASK,
      before,
      after,
    })
  })

  it('records a creation from the id in the writer result, starting from nothing', async () => {
    const writerInput = input('task_result_create')
    const after = contentHash('task_result', { title: 'R', content: 'x', content_json: null })
    const result = await withContentProof(writerInput, db, async () => {
      recordContentProof(writerInput, { table: 'task_result', id: RESULT, before: null, after })
      return `OK: created workspace artifact ${RESULT}`
    })
    expect(readContentProof(result)).toMatchObject({
      table: 'task_result',
      id: RESULT,
      before: null,
    })
  })

  it('keeps a JSON result JSON, with the proof as a field', async () => {
    const writerInput = input('evidence_report_create')
    const after = contentHash('task_result', { title: 'Report', content: '# x', content_json: {} })
    const result = await withContentProof(writerInput, db, async () => {
      recordContentProof(writerInput, { table: 'task_result', id: RESULT, before: null, after })
      return JSON.stringify({ report: { task_result_id: RESULT } })
    })
    expect(JSON.parse(result!)).toMatchObject({
      report: { task_result_id: RESULT },
      _content_proof: { table: 'task_result', id: RESULT, before: null },
    })
    expect(readContentProof(result)?.id).toBe(RESULT)
  })

  it('records no proof for an error or when the writer supplies no transactional proof', async () => {
    const error = JSON.stringify({ error_code: 'OCC_ERROR', message: 'stale' })
    const writerInput = input('task_subtask_update', { subtask_id: SUBTASK })
    expect(await withContentProof(writerInput, db, async () => error)).toBe(error)
    const unreadable = await withContentProof(
      input('task_subtask_update', { subtask_id: SUBTASK }),
      db,
      async () => `OK: updated subtask ${SUBTASK}`
    )
    expect(readContentProof(unreadable)).toBeNull()
  })

  it('does not replace the transactional after hash with a later concurrent human edit', async () => {
    const writerInput = input('task_subtask_update', { subtask_id: SUBTASK })
    const agentAfter = contentHash('task_subtask', {
      title: 'Agent edit',
      blocked_reason: null,
    })
    let liveRow = { title: 'Before', blocked_reason: null }
    const result = await withContentProof(writerInput, db, async () => {
      const before = contentHash('task_subtask', liveRow)
      liveRow = { title: 'Agent edit', blocked_reason: null }
      recordContentProof(writerInput, {
        table: 'task_subtask',
        id: SUBTASK,
        before,
        after: contentHash('task_subtask', liveRow),
      })
      // Simulates a human PATCH immediately after commit but before the tool result is persisted.
      liveRow = { title: 'Human edit', blocked_reason: null }
      return `OK: updated subtask ${SUBTASK}`
    })

    expect(readContentProof(result)?.after).toBe(agentAfter)
    expect(readContentProof(result)?.after).not.toBe(contentHash('task_subtask', liveRow))
  })

  it('leaves other tools untouched and ignores a proof-looking line a model could echo', async () => {
    expect(await withContentProof(input('web_search'), db, async () => 'x')).toBe('x')
    expect(
      readContentProof('note body [content_proof {"table":"task_result"}] trailing')
    ).toBeNull()
  })

  it('hashes content, not status, and is stable under key order', () => {
    expect(
      contentHash('task_result', { title: 'R', content: 'x', content_json: { a: 1, b: 2 } })
    ).toBe(contentHash('task_result', { content_json: { b: 2, a: 1 }, content: 'x', title: 'R' }))
    expect(
      contentHash('task_subtask', { title: 'Call', blocked_reason: null, status: 'done' })
    ).toBe(contentHash('task_subtask', { title: 'Call', blocked_reason: null, status: 'todo' }))
  })
})
