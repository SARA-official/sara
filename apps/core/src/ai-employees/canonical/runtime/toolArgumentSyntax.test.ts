import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { repairCanonicalToolArgumentSyntax, recordToolArgumentSyntaxStep } from './toolArgumentSyntax'
import { canonicalAgentToolSchemas, compileProviderSafeJsonSchema } from '../tools/schemas'
import type { NativeToolCall } from '../../../services/AIService'
import { fixedChatToolSchemas, withPrivateReadNotes } from './toolSchemaProjection'

const offered = [{ name: 'calculate', description: '', inputSchema: compileProviderSafeJsonSchema(canonicalAgentToolSchemas.calculate) }]
const call = (rawArgumentsText: string): NativeToolCall => ({ id: 'call-1', name: 'calculate', arguments: {}, rawArgumentsText,
  validationError: { code: 'TOOL_ARGUMENTS_INVALID_JSON', message: 'Malformed JSON.' } })
describe('canonical syntax repair admission', () => {
  it('uses the existing full native schema and leaves original capture intact', () => {
    const original = call('{"operation":"arithmetic","expression":"1+2",}')
    const [actual] = repairCanonicalToolArgumentSyntax([original], offered)
    expect(actual?.arguments).toEqual({ operation: 'arithmetic', expression: '1+2' })
    expect(actual?.validationError).toBeUndefined()
    expect(original.rawArgumentsText).toContain('1+2')
    expect(actual?.argumentSyntaxRepairs?.[0]?.kind).toBe('json_syntax_trailing_comma')
    expect(original.arguments).toEqual({})
  })
  it.each([
    ['calendar_event_create', '{"title":"Call","start_time":"2026-12-30T10:00:00+01:00","end_time":"2026-12-30T11:00:00+01:00"'],
    ['task_create', '{"title":"Write the report"'],
    ['knowledge_retract', '{"action":"retract","unit_id":"11111111-1111-4111-8111-111111111111","user_quote":"Forget that"'],
  ])('never runs a change whose text stops early, though the rest fits its schema: %s', (name, raw) => {
    const tools = [{ name, description: '', inputSchema: compileProviderSafeJsonSchema(canonicalAgentToolSchemas[name as 'task_create']) }]
    const cut = { ...call(raw), name }
    expect(repairCanonicalToolArgumentSyntax([cut], tools)[0]).toBe(cut)
    // The same text is one the schema accepts once it is closed, so only the rule above holds it back.
    expect(repairCanonicalToolArgumentSyntax([{ ...cut, rawArgumentsText: raw + ',}' }], tools)[0]?.validationError).toBeUndefined()
  })
  it('closes the brackets of a read, never of a carrier or a tool nobody described', () => {
    const [actual] = repairCanonicalToolArgumentSyntax([call('{"operation":"arithmetic","expression":"1+2"')], offered)
    expect(actual?.argumentSyntaxRepairs?.[0]?.kind).toBe('json_syntax_unclosed_brackets')
    const page = (operation: string) => ({ ...call(`{"url":"https://example.com","operation":"${operation}"`), name: 'web_browse' })
    const browser = [{ name: 'web_browse', description: '', inputSchema: compileProviderSafeJsonSchema(canonicalAgentToolSchemas.web_browse) }]
    expect(repairCanonicalToolArgumentSyntax([page('extract')], browser)[0]?.validationError).toBeUndefined()
    const shot = page('screenshot')
    expect(repairCanonicalToolArgumentSyntax([shot], browser)[0]).toBe(shot)
    const execute = { ...call('{"operation":"task_create","arguments":{"title":"Write"}'), name: 'execute' }
    expect(repairCanonicalToolArgumentSyntax([execute], fixedChatToolSchemas())[0]).toBe(execute)
    const unknown = { ...call('{"operation":"arithmetic","expression":"1+2"'), name: 'unknown_tool' }
    expect(repairCanonicalToolArgumentSyntax([unknown], [{ ...offered[0]!, name: 'unknown_tool' }])[0]).toBe(unknown)
  })
  it.each([
    '{"expression":"1+2",}',
    '{"operation":"invented","expression":"1+2",}',
    '{"operation":"arithmetic","expression":"1+2","tenant_id":"spoof",}',
  ])('does not clear the original refusal when existing schema fails: %s', raw => {
    const original = call(raw)
    expect(repairCanonicalToolArgumentSyntax([original], offered)[0]).toBe(original)
  })
  it('refuses unavailable tools, provider truncation and non-null private proposals', () => {
    const original = call('{"operation":"arithmetic","expression":"1+2",}')
    expect(repairCanonicalToolArgumentSyntax([original], [])[0]).toBe(original)
    const truncated = { ...original, validationError: { code: 'PROVIDER_OUTPUT_TRUNCATED', message: 'cut' } }
    expect(repairCanonicalToolArgumentSyntax([truncated], offered)[0]).toBe(truncated)
    const notes = call('{"operation":"arithmetic","expression":"1+2","private_read_notes":{"reads":[]},}')
    expect(repairCanonicalToolArgumentSyntax([notes], offered)[0]).toBe(notes)
  })
  it('does not let the open outer document spec bypass native source validation', () => {
    const original = { ...call('{"type":"document","schema":"document.v1","title":"Original","spec":{"blocks":null},}'), name: 'artifact_create' }
    const tools = [{ name: 'artifact_create', description: '', inputSchema: compileProviderSafeJsonSchema(canonicalAgentToolSchemas.artifact_create) }]
    expect(repairCanonicalToolArgumentSyntax([original], tools)[0]).toBe(original)
    const valid = { ...original, rawArgumentsText: '{"type":"document","schema":"document.v1","title":"Original","outputs":["pdf"],"spec":{"title":"Original","blocks":[{"block":"paragraph","text":"Unchanged text"},]},}' }
    const [actual] = repairCanonicalToolArgumentSyntax([valid], tools)
    expect(actual?.validationError).toBeUndefined()
    expect(actual?.arguments.spec).toEqual({ title: 'Original', blocks: [{ block: 'paragraph', text: 'Unchanged text' }] })
  })
  it('recovers the document/root boundary only for the offered optional activity field', () => {
    const payload = { type: 'document', title: 'TEST original', outputs: ['pdf'],
      spec: { schema: 'document.v1', title: 'TEST original', blocks: [{ block: 'paragraph', text: 'TEST exact "text"' }] },
      status_message: 'TEST activity' }
    const raw = JSON.stringify(payload).replace('},"status_message"', ',"status_message"')
    const original = { ...call(raw), name: 'artifact_create' }
    const definition = { name: 'artifact_create', description: '', inputSchema: compileProviderSafeJsonSchema(canonicalAgentToolSchemas.artifact_create) }
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const [actual] = repairCanonicalToolArgumentSyntax([original], [definition])
      expect(actual?.validationError).toBeUndefined()
      expect(actual?.arguments).toEqual(payload)
      expect(original.rawArgumentsText).toBe(raw)
      expect(log.mock.calls).toContainEqual(['[tool_argument_json_repair_applied]', expect.objectContaining({
        tool: 'artifact_create', tool_call_id: original.id,
        original_args_hash: createHash('sha256').update(raw).digest('hex'), candidate_count: 2, valid_candidate_count: 1,
        applied_edits: [expect.objectContaining({ inserted: '}', offsetUnit: 'utf16_code_unit' })],
      })])
      expect(JSON.stringify(log.mock.calls)).not.toContain('TEST exact')
      const schema = definition.inputSchema as { properties: Record<string, unknown>; required: string[] }
      const missing = structuredClone(definition); delete (missing.inputSchema as typeof schema).properties.status_message
      expect(repairCanonicalToolArgumentSyntax([original], [missing])[0]).toBe(original)
      const mandatory = structuredClone(definition)
      ;(mandatory.inputSchema as typeof schema).required = [...schema.required, 'status_message']
      expect(repairCanonicalToolArgumentSyntax([original], [mandatory])[0]).toBe(original)
    } finally { log.mockRestore() }
  })
  it('validates an execution carrier against its exact offered wrapper without resolving or changing its operation', () => {
    const tools = [{ name: 'execute', description: '', inputSchema: { type: 'object', additionalProperties: false,
      required: ['operation', 'arguments'], properties: { operation: { type: 'string' }, arguments: { type: 'object' } } } }]
    const original = { ...call('{"operation":"opaque-issued-handle","arguments":{"text":"original",},}'), name: 'execute' }
    const [actual] = repairCanonicalToolArgumentSyntax([original], tools)
    expect(actual?.arguments).toEqual({ operation: 'opaque-issued-handle', arguments: { text: 'original' } })
    expect(actual?.validationError).toBeUndefined()
    expect(actual?.rawArgumentsText).toBeUndefined()
    const invalid = { ...original, rawArgumentsText: '{"operation":7,"arguments":{},}' }
    expect(repairCanonicalToolArgumentSyntax([invalid], tools)[0]).toBe(invalid)
  })
  it('admits only the actual fixed carrier metadata schema and leaves note authority to the existing reader', () => {
    const tools = withPrivateReadNotes(fixedChatToolSchemas())
    const original = { ...call('{"operation":"opaque-issued-handle","arguments":{},"private_read_notes":null,}'), name: 'execute' }
    expect(repairCanonicalToolArgumentSyntax([original], tools)[0]?.arguments).toEqual({
      operation: 'opaque-issued-handle', arguments: {}, private_read_notes: null,
    })
    const invalid = { ...original, rawArgumentsText: '{"operation":"opaque-issued-handle","arguments":{},"private_read_notes":{"reads":[]},}' }
    expect(repairCanonicalToolArgumentSyntax([invalid], tools)[0]).toBe(invalid)
  })
  it('allows the existing null private carrier only when declared, without dropping business fields', () => {
    const original = call('{"operation":"arithmetic","expression":"1+2","private_read_notes":null,}')
    expect(repairCanonicalToolArgumentSyntax([original], offered)[0]).toBe(original)
    expect(repairCanonicalToolArgumentSyntax([original], withPrivateReadNotes(offered))[0]?.arguments).toEqual({
      operation: 'arithmetic', expression: '1+2', private_read_notes: null,
    })
  })
  it('repairs a carrier that also sends the activity line the offer does not list', () => {
    const payload = { operation: 'data.change', arguments: { entity: 'task', fields: { title: 'TEST „Betreff" offen' } }, status_message: 'TEST activity' }
    const raw = JSON.stringify(payload).replace('Betreff\\"', 'Betreff"')
    const tools = fixedChatToolSchemas().filter(tool => tool.name === 'execute')
    const [actual] = repairCanonicalToolArgumentSyntax([{ ...call(raw), name: 'execute' }], tools)
    expect(actual?.validationError).toBeUndefined()
    expect(actual?.arguments).toEqual(payload)
  })
  it('binds an actual tenant/run/step and logs a receipt without source text', async () => {
    const execute = vi.fn(async () => undefined), where = vi.fn(), set = vi.fn()
    const chain = { set, where, execute }; set.mockReturnValue(chain); where.mockReturnValue(chain)
    const db = { updateTable: vi.fn(() => chain) }
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    const [actual] = repairCanonicalToolArgumentSyntax([call('{"operation":"arithmetic","expression":"1+2",}')], offered)
    expect(log.mock.calls[0]?.[0]).toBe('[tool_argument_json_repair_applied]')
    expect(log.mock.calls[0]?.[1]).toMatchObject({ original_args_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      candidate_count: 1, valid_candidate_count: 1, applied_edits: [expect.objectContaining({ kind: 'trailing_comma' })] })
    expect(JSON.stringify(log.mock.calls)).not.toContain('1+2')
    log.mockClear()
    const tenant = '00000000-0000-4000-8000-000000000001', run = '00000000-0000-4000-8000-000000000002'
    const step = '00000000-0000-4000-8000-000000000003'
    await recordToolArgumentSyntaxStep(db as never, tenant, run, step, actual!)
    expect(where.mock.calls).toContainEqual(['tenant_id', '=', tenant])
    expect(log).toHaveBeenCalledOnce()
    expect(log.mock.calls[0]?.[1]).toMatchObject({ run_id: run, step_id: step, tool: 'calculate' })
    expect(JSON.stringify(log.mock.calls)).not.toContain('1+2')
    log.mockClear(); where.mockClear()
    await recordToolArgumentSyntaxStep(db as never, tenant, run, step, {
      ...actual!, id: 'parent/read/0', parentToolUseId: 'parent', readIndex: 0,
    })
    await recordToolArgumentSyntaxStep(db as never, tenant, run, step, {
      ...actual!, id: 'parent/read/1', parentToolUseId: 'parent', readIndex: 1,
    })
    expect(where.mock.calls).toContainEqual(['tool_call_id', '=', 'parent'])
    expect(log).toHaveBeenCalledOnce()
    log.mockRestore()
  })
})
