import { describe, expect, it } from 'vitest'
import { buildStoppedChatEvidence, type StoppedChatStep } from './StoppedChatEvidence'

const id = (value: number) => `${String(value).padStart(8, '0')}-1111-4111-8111-111111111111`
const runId = id(99)
const estimate = (value: unknown) => Math.ceil(JSON.stringify(value).length / 3)
function step(index: number, overrides: Partial<StoppedChatStep> = {}): StoppedChatStep {
  return { id: id(index), tool_call_id: `call-${index}`, step_index: index, tool_key: 'workspace_read',
    status: 'completed', result_status: 'success', input_json: { record_ref: `asset:${id(index)}` },
    result_json: { tool_result: JSON.stringify({ records: [`TEST full source ${index} `.repeat(1000)] }) }, ...overrides }
}
const body = (row: { messages?: { content: string }[] }) => row.messages?.map(message => JSON.parse(message.content))

describe('bounded last-run recovery evidence', () => {
  it('shows every read whole while there is room, and preserves the exact stored rows', () => {
    const steps = [step(1), step(2)]
    const before = JSON.stringify(steps)
    const result = buildStoppedChatEvidence({ runId, steps, maxTokens: 30_000 })
    expect(result.budgetUnavailable).toBe(false)
    expect(result.snapshot).toMatchObject({ source_step_count: 2, body_step_count: 2,
      complete_conversation_history: false, scope: 'last_run_only', originals_location: 'run_details' })
    const [older, latest] = result.snapshot!.steps
    expect(body(older!)![1].result).toBe((steps[0]!.result_json as any).tool_result)
    expect(body(older!)![1]).not.toHaveProperty('payload') // exact echo cut A
    expect(body(latest!)![1].result).toBe((steps[1]!.result_json as any).tool_result)
    expect(JSON.stringify(steps)).toBe(before)
    expect(buildStoppedChatEvidence({ runId, steps, maxTokens: 30_000 })).toEqual(result)
    expect(result.accounting.sharedCutStepCount).toBe(2)
    expect(result.accounting.source).toBe('estimate')
  })

  it('turns only as many of the oldest reads into references as the budget needs, before it withdraws one', () => {
    const steps = [step(1), step(2), step(3), step(4, { result_json: { tool_result: 'ok' } }), step(5)]
    const all = buildStoppedChatEvidence({ runId, steps, maxTokens: 100_000 })
    const kinds = (maxTokens: number) => {
      const { snapshot } = buildStoppedChatEvidence({ runId, steps, maxTokens })
      expect(estimate(snapshot)).toBeLessThanOrEqual(maxTokens)
      return snapshot!.steps.map(row => row.delivery === 'pointer_only' ? 'withdrawn' : typeof body(row)![1].result === 'string' ? 'whole' : 'reference')
    }
    const full = estimate(all.snapshot)
    expect(kinds(full)).toEqual(['whole', 'whole', 'whole', 'whole', 'whole'])
    expect(kinds(full - 1)).toEqual(['reference', 'whole', 'whole', 'whole', 'whole'])
    expect(kinds(full - estimate(all.snapshot!.steps[0]))).toEqual(['reference', 'reference', 'whole', 'whole', 'whole'])
    // Exactly the room that a third reference in place of the third body leaves.
    const two = buildStoppedChatEvidence({ runId, steps, maxTokens: full - estimate(all.snapshot!.steps[0]) }).snapshot!
    expect(kinds(estimate(two) - estimate(two.steps[2]) + estimate(two.steps[1]) + 5)).toEqual(['reference', 'reference', 'reference', 'whole', 'whole'])
  })

  it('never shows the receipt of a withdrawal whole once something came after it', () => {
    const steps = [step(1, { tool_key: 'knowledge_retract', result_json: { tool_result: JSON.stringify({ entries: [{ action: 'withdrawn', value: 'TEST withdrawn words' }] }) } }),
      step(2, { result_json: { tool_result: 'TEST last result' } })]
    const text = JSON.stringify(buildStoppedChatEvidence({ runId, steps, maxTokens: 30_000 }).snapshot)
    expect(text).not.toContain('TEST withdrawn words')
    expect(text).toContain('TEST last result')
  })

  it('projects superseded failed writes and successful old arguments to authoritative created-object pointers', () => {
    const steps = [
      step(1, { tool_key: 'artifact_create', result_status: 'error', input_json: { blocks: ['TEST old failed draft'.repeat(2000)] },
        result_json: { tool_result: JSON.stringify({ error_code: 'SCHEMA_VALIDATION_FAILED' }) } }),
      step(2, { tool_key: 'artifact_create', input_json: { blocks: ['TEST saved draft'.repeat(2000)] },
        result_json: { tool_result: JSON.stringify({ schema: 'sara.artifact-receipt.v1', receipt: { artifact_ref: 'art_test123' } }) } }),
      step(3, { result_json: { tool_result: 'TEST last result' } }),
    ]
    const result = buildStoppedChatEvidence({ runId, steps, maxTokens: 4000 })
    expect(result.snapshot).not.toBeNull()
    expect(body(result.snapshot!.steps[0]!)![0].payload).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED', superseded: true, step_ref: `agent_session_step:${id(1)}`,
    })
    expect(body(result.snapshot!.steps[1]!)![0].payload).toMatchObject({ object_ref: 'art_test123' })
    expect(JSON.stringify(result.snapshot)).not.toContain('TEST saved draft')
    expect(JSON.stringify(result.snapshot)).not.toContain('TEST old failed draft')
    expect(body(result.snapshot!.steps[2]!)![1].result).toBe('TEST last result')
    expect(estimate(result.snapshot)).toBeLessThanOrEqual(4000)
  })

  it('removes complete old source bodies under budget, with named step pointers and counts', () => {
    const steps = [step(1), step(2)]
    const full = buildStoppedChatEvidence({ runId, steps, maxTokens: 30_000 })
    const latestBodyTokens = estimate(full.snapshot!.steps[1])
    const result = buildStoppedChatEvidence({ runId, steps, maxTokens: latestBodyTokens + 300 })
    expect(result.snapshot).not.toBeNull()
    expect(result.snapshot!.steps[0]).toMatchObject({ delivery: 'pointer_only', step_ref: `agent_session_step:${id(1)}` })
    expect(result.snapshot!.steps[0]).not.toHaveProperty('messages')
    expect(result.snapshot!.steps[1]!.delivery).toBe('projected')
    expect(result.snapshot!.pointer_only_step_count).toBe(1)
    expect(result.snapshot!.body_step_count).toBe(1)
    expect(estimate(result.snapshot)).toBeLessThanOrEqual(latestBodyTokens + 300)
  })

  it('withdraws an oversized latest body as a whole and explicitly retains its original lookup', () => {
    const steps = [step(1, { result_json: { tool_result: 'TEST too large '.repeat(20_000) } })]
    const result = buildStoppedChatEvidence({ runId, steps, maxTokens: 350 })
    expect(result.snapshot).toMatchObject({ source_step_count: 1, body_step_count: 0, pointer_only_step_count: 1,
      catalog_omitted_step_count: 0, run_ref: `agent_session_run:${runId}` })
    expect(result.snapshot!.steps[0]).toMatchObject({ delivery: 'pointer_only', step_ref: `agent_session_step:${id(1)}` })
    expect(JSON.stringify(result.snapshot)).not.toContain('TEST too large')
    expect(estimate(result.snapshot)).toBeLessThanOrEqual(350)
  })

  it('collapses an oversized pointer catalog to the exact original ordinal range, and refuses an impossible budget', () => {
    const steps = Array.from({ length: 100 }, (_, index) => step(index + 1))
    const result = buildStoppedChatEvidence({ runId, steps, maxTokens: 250 })
    expect(result.snapshot).toMatchObject({ source_step_count: 100, catalog_omitted_step_count: 100, steps: [],
      omitted_step_range: { from_ordinal: 1, to_ordinal: 100, originals_ref: `agent_session_run:${runId}` } })
    expect(estimate(result.snapshot)).toBeLessThanOrEqual(250)
    for (const maxTokens of [0, 1, -1, NaN]) {
      expect(buildStoppedChatEvidence({ runId, steps, maxTokens })).toMatchObject({ snapshot: null, budgetUnavailable: true })
    }
  })

  it('keeps malformed and identity-less rows as recorded data, without inventing a tool pair or result status', () => {
    const steps = [step(1, { id: null, tool_call_id: null, input_json: 'not an argument object',
      result_json: ['raw', 'result'], result_status: null }), step(2, { result_json: undefined })]
    const result = buildStoppedChatEvidence({ runId, steps, maxTokens: 3000 })
    const first = result.snapshot!.steps[0]!
    expect(first).toMatchObject({ ordinal: 1, result_status: null, recorded: {
      input: 'not an argument object', result: ['raw', 'result'], result_available: true,
    } })
    expect(first).not.toHaveProperty('step_ref')
    expect(first).not.toHaveProperty('messages')
    expect(result.snapshot!.steps[1]).toMatchObject({ recorded: { result: null, result_available: false } })
  })

  it('does not repeat auxiliary result copies and identifies them at the persisted step', () => {
    const steps = [step(1, { result_json: { tool_result: 'TEST sole result',
      read_evidence: 'TEST auxiliary repeated payload'.repeat(10_000), policy_proof: { version: 1 } } })]
    const result = buildStoppedChatEvidence({ runId, steps, maxTokens: 1500 })
    expect(body(result.snapshot!.steps[0]!)![1].result).toBe('TEST sole result')
    expect(result.snapshot!.steps[0]).toMatchObject({ auxiliary_fields_at_step: ['read_evidence', 'policy_proof'],
      step_ref: `agent_session_step:${id(1)}` })
    expect(JSON.stringify(result.snapshot)).not.toContain('TEST auxiliary')
    expect(result.accounting.originalTokens).toBeGreaterThan(result.accounting.snapshotTokens * 20)
  })
})


it('bounds the caller serialized provider-envelope cost rather than the inner JSON alone', () => {
  const steps = [step(1, { result_json: { tool_result: 'old result' } }), step(2, { result_json: { tool_result: JSON.stringify({ text: String.fromCharCode(92, 34).repeat(2500) }) } })]
  const measureTokens = (snapshot: unknown) => estimate({ messages: [{ role: 'user', content: JSON.stringify({ evidence: snapshot }) }] })
  const full = buildStoppedChatEvidence({ runId, steps, maxTokens: 1_000_000 })
  const maxTokens = estimate(full.snapshot)
  const inner = buildStoppedChatEvidence({ runId, steps, maxTokens })
  expect(inner.snapshot).not.toBeNull()
  expect(inner.snapshot!.body_step_count).toBe(2)
  const result = buildStoppedChatEvidence({ runId, steps, maxTokens, measureTokens })
  expect(result.snapshot).not.toBeNull()
  expect(measureTokens(result.snapshot)).toBeLessThanOrEqual(maxTokens)
  expect(result.snapshot!.body_step_count).toBeLessThan(inner.snapshot!.body_step_count)
  expect(result.accounting.snapshotTokens).toBe(measureTokens(result.snapshot))
  expect(result.accounting.originalTokens).toBe(estimate(steps))
  expect(result.snapshot?.source_bodies_may_be_replaced_by_pointers).toBe(true)
})
