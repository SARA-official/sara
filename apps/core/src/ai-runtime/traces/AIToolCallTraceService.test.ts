import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'

const settings = vi.hoisted(() => ({ AI_PROVIDER_TRACE_ENABLED: true }))
vi.mock('../../config/env', () => ({ env: settings }))
vi.mock('../../config/database', () => ({ getDatabase: () => undefined }))
import { AIToolCallTraceService, MALFORMED_TOOL_ARGUMENT_CAPTURE_MAX_BYTES as MAX_BYTES } from './AIToolCallTraceService'

const tenant = '00000000-0000-4000-8000-000000000001'
const run = '10000000-0000-4000-8000-000000000001'
const attempt = '20000000-0000-4000-8000-000000000001'
const trace = '30000000-0000-4000-8000-000000000001'
const step = '40000000-0000-4000-8000-000000000001'
function setup() {
  const execute = vi.fn().mockResolvedValue(undefined)
  const builder = { values: vi.fn(), set: vi.fn(), where: vi.fn(), execute }
  for (const key of ['values', 'set', 'where'] as const) builder[key].mockReturnValue(builder)
  const db = { insertInto: vi.fn().mockReturnValue(builder), updateTable: vi.fn().mockReturnValue(builder) }
  return { db, builder, service: new AIToolCallTraceService(db as never) }
}
const call = (raw: string) => ({ id: 'provider-call', name: 'artifact_create', provider_name: 'qwen',
  provider_call_id: 'provider-call', arguments_json: {}, raw_arguments_text: raw,
  validation_error: { code: 'TOOL_ARGUMENTS_INVALID_JSON' as const, message: 'Arguments are invalid JSON.' } })
const input = (raw: string) => ({ tenant_id: tenant, trace_id: run, ai_call_trace_id: trace,
  run_id: run, provider_attempt_id: attempt, tool_calls: [call(raw)] })
beforeEach(() => { settings.AI_PROVIDER_TRACE_ENABLED = true })

describe('private malformed tool argument capture', () => {
  it('persists original text only in the private trace with trusted call/run/attempt correlation', async () => {
    const { db, builder, service } = setup(), raw = '{"text":"private\ntext"}'
    await service.recordMalformedArguments(input(raw))
    expect(db.insertInto).toHaveBeenCalledWith('ai_tool_call_trace')
    expect(builder.values).toHaveBeenCalledOnce()
    expect(builder.values.mock.calls[0]![0][0]).toMatchObject({ tenant_id: tenant, trace_id: run,
      ai_call_trace_id: trace, tool_call_id: 'provider-call', raw_arguments: raw,
      validation_status: 'invalid', execution_status: 'skipped', normalized_arguments: {},
      result_summary: { run_id: run, step_id: null, provider_attempt_id: attempt,
        raw_argument_capture: { original_bytes: Buffer.byteLength(raw), stored_bytes: Buffer.byteLength(raw),
          max_bytes: MAX_BYTES, truncated: false, sha256: createHash('sha256').update(raw).digest('hex') } } })
  })
  it('keeps the stream pieces of a broken call in the same row, also when its reads ran, within the same bound', async () => {
    const { builder, service } = setup(), pieces = [{ index: 0, function: { arguments: '{"a"' } }, { index: 0, function: { arguments: '::' } }]
    const lost = { ...call('{"reads":[]}'), validation_error: undefined, lost_call: true as const, raw_tool_deltas: pieces }
    await service.recordMalformedArguments({ ...input('raw'), tool_calls: [lost,
      { ...call('raw'), raw_tool_deltas: [pieces[0], { text: 'x'.repeat(MAX_BYTES) }] }] })
    const [ran, refused] = builder.values.mock.calls[0]![0]
    expect(ran).toMatchObject({ validation_status: 'normalized', error: { code: 'TOOL_CALL_LOST' }, result_summary: { stream_pieces: { total: 2, stored: 2, pieces } } })
    expect(refused).toMatchObject({ validation_status: 'invalid', result_summary: { stream_pieces: { total: 2, stored: 1, pieces: [pieces[0]] } } })
  })
  it('bounds UTF-8 bytes explicitly without a broken code point or false completeness', async () => {
    const { builder, service } = setup(), raw = 'x'.repeat(MAX_BYTES - 2) + '🙂'.repeat(20)
    await service.recordMalformedArguments(input(raw))
    const row = builder.values.mock.calls[0]![0][0]
    expect(Buffer.byteLength(row.raw_arguments)).toBe(MAX_BYTES - 2)
    expect(row.raw_arguments).not.toContain('�')
    expect(row.result_summary.raw_argument_capture).toMatchObject({ original_bytes: Buffer.byteLength(raw),
      stored_bytes: MAX_BYTES - 2, truncated: true, sha256: createHash('sha256').update(raw).digest('hex') })
  })
  it('does not capture valid arguments, provider length truncation, missing raw text, or disabled tracing', async () => {
    const { db, service } = setup()
    await service.recordMalformedArguments({ ...input('raw'), tool_calls: [
      { ...call('raw'), validation_error: undefined },
      { ...call('raw'), validation_error: { code: 'PROVIDER_OUTPUT_TRUNCATED', message: 'Cut.' } },
      { ...call('raw'), raw_arguments_text: undefined },
    ] })
    settings.AI_PROVIDER_TRACE_ENABLED = false
    await service.recordMalformedArguments(input('raw'))
    expect(db.insertInto).not.toHaveBeenCalled()
  })
  it.each(['tenant_id', 'run_id', 'trace_id', 'ai_call_trace_id', 'provider_attempt_id'] as const)(
    'rejects an invalid trusted %s rather than writing an unscoped diagnostic', async field => {
      const { db, service } = setup()
      await service.recordMalformedArguments({ ...input('raw'), [field]: '' })
      expect(db.insertInto).not.toHaveBeenCalled()
    })
  it('binds a real step only within the explicit tenant, call and run scope', async () => {
    const { db, builder, service } = setup()
    await service.bindMalformedStep({ tenant_id: tenant, run_id: run, tool_call_id: 'provider-call', step_id: step })
    expect(db.updateTable).toHaveBeenCalledWith('ai_tool_call_trace')
    expect(builder.where.mock.calls.slice(0, 2)).toEqual([
      ['tenant_id', '=', tenant], ['tool_call_id', '=', 'provider-call'],
    ])
    expect(builder.where.mock.calls[2]!.slice(1)).toEqual(['=', run])
    expect(builder.where).toHaveBeenLastCalledWith('validation_status', '=', 'invalid')
    expect(builder.set.mock.calls[0]![0].result_summary.toOperationNode().parameters).toBeDefined()
  })
  it('does not bind invalid identities or expose raw text when private trace persistence fails', async () => {
    const { builder, service } = setup()
    builder.execute.mockRejectedValue(new Error('private storage unavailable'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {}), info = vi.spyOn(console, 'info').mockImplementation(() => {})
    await expect(service.recordMalformedArguments(input('PRIVATE-RAW'))).resolves.toBeUndefined()
    await service.bindMalformedStep({ tenant_id: '', run_id: run, tool_call_id: 'provider-call', step_id: step })
    expect(builder.where).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled(); expect(info).not.toHaveBeenCalled()
    log.mockRestore(); info.mockRestore()
  })
})
