import { expect, it } from 'vitest'
import { runDiagnostics, runtimeRun, runtimeStep } from './run-diagnostics'

it('retains operational fields without nested text, source keys, node checkpoints or error messages', () => {
  const privateText = 'marked-private-text'
  const metrics = { count: 4, duration_ms: 43, detail: privateText, [privateText]: 3 }
  const error = { code: 'TOOL_FAILED', message: privateText }
  const result = runDiagnostics({
    metrics, coverage: { completed: metrics },
    nodes: [{ metrics, error, ...{ checkpoint: { privateText } } }],
    events: [{ category: 'terminal', status: 'failed', detail: { privateText } }],
  }, error)
  expect(JSON.stringify(result)).not.toContain(privateText)
  expect(result).toMatchObject({ error: { code: 'TOOL_FAILED' }, metrics: { count: 4, duration_ms: 43 },
    coverage: { completed: { count: 4 } }, nodes: [{ error: { code: 'TOOL_FAILED' } }],
    events: [{ status: 'failed' }] })
})

it('keeps the requester’s own steps in a mixed session and masks the other run', () => {
  const access = { wholeSession: false, readableRuns: new Set(['mine']) }
  const run = { id: 'mine', tool_scope_snapshot_json: { text: 'private' }, model_id: 'test-model' }
  const step = { run_id: 'mine', input_json: 'private', result_json: 'private', latency_ms: 41,
    error_json: { message: 'private', error_code: 'TEST_ERROR' } }
  expect(runtimeRun(run, access)).toBe(run)
  expect(runtimeStep(step, access)).toBe(step)
  const other = runtimeRun({ ...run, id: 'other' }, access)
  expect(other).toMatchObject({ model_id: 'test-model', content_restricted: true })
  expect(JSON.stringify(other)).not.toContain('private')
  const projected = runtimeStep({ ...step, run_id: 'other' }, access)
  expect(projected).toMatchObject({ latency_ms: 41, error_json: { code: 'TEST_ERROR' } })
  expect(JSON.stringify(projected)).not.toContain('private')
})
