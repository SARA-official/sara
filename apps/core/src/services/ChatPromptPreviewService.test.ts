import { describe, expect, it } from 'vitest'
import { answeringPromptVersion } from '../ai-runtime/traces/AICallTraceService'
import type { FrozenChatWirePrefix } from '../ai-runtime/gateway/types'
import { projectFrozenChatPrompt } from './ChatPromptPreviewService'

const system = '{ "role": "system", "content": "SARA: identity, rules, owner text \\u00e4" }'
const developer = '{ \"role\": \"developer\", \"content\": \"Fixed delivery rules\" }'
const question = '{ "role": "user", "content": "TEST current question" }'
const tools = '[ { "type": "function", "function": { "name": "search", "description": "Read authorized evidence.", "parameters": {"type":"object"} } } ]'
const metadata = () => ({ model: 'deepseek-flash', protocol: 'deepseek_chat_completions', tools_json: tools,
  messages_json: [{ segments: [system], images: [] }, { segments: [developer], images: [] }, { segments: [question], images: [] }] })
function version(m = metadata()) {
  return answeringPromptVersion({ request: {}, protocol: m.protocol,
    chatWire: { model: m.model, protocol: m.protocol, toolsJson: m.tools_json,
      messagesJson: m.messages_json, images: [] } as FrozenChatWirePrefix })
}
const input = () => ({ metadata: metadata(), provider: 'deepseek', messageCount: 3, expectedPromptVersion: version() })

describe('frozen chat prompt preview', () => {
  it('names every block from the shared context register and keeps kind', () => {
    const result = projectFrozenChatPrompt(input())
    expect(result.last_request.blocks.map(block => [block.kind, block.block, block.stable])).toEqual([
      ['system', 'Systemprompt', true], ['developer', 'Systemprompt', true],
      ['history', 'Frühere Antworten und Nachrichten', true], ['tools', 'Werkzeugschemas', true],
    ])
    for (const block of result.last_request.blocks) {
      expect(block.source).not.toBe('')
      expect(block.trigger).not.toBe('')
      expect(['text', 'markdown', 'json', 'schema']).toContain(block.format)
    }
    expect(result.preview.blocks.map(block => block.block)).toEqual(result.last_request.blocks.map(block => block.block))
  })

  it('retains physical system/tool fragments and names only the variable message position', () => {
    const result = projectFrozenChatPrompt(input())
    expect(result.last_request.request_json).toContain(system)
    expect(result.last_request.request_json).toContain(tools)
    expect(result.last_request.request_json).toContain(question)
    expect(result.preview.prompt_version).toBe(result.last_request.prompt_version)
    expect(result.preview.blocks.map(block => [block.kind, block.placeholder])).toEqual([
      ['system', false], ['developer', false], ['history', true], ['tools', false],
    ])
    expect(JSON.parse(result.preview.request_json).messages[2]).toEqual({ role: 'user',
      prompt_preview_placeholder: { kind: 'history', position: 2, bytes: Buffer.byteLength(question) } })
    expect(result.preview.request_json).not.toContain('TEST current question')
  })

  it('cuts the tape at the recorded call extent instead of showing a later turn', () => {
    const m = metadata()
    m.messages_json.push({ segments: ['{"role":"user","content":"LATER PRIVATE TURN"}'], images: [] })
    const result = projectFrozenChatPrompt({ ...input(), metadata: m })
    expect(result.last_request.message_count).toBe(3)
    expect(result.last_request.request_json).not.toContain('LATER PRIVATE TURN')
  })

  it.each(['tool_removed', 'system_changed', 'blocks_swapped'])('rejects a known-bad fixed wire: %s', kind => {
    const m = metadata()
    if (kind === 'tool_removed') m.tools_json = '[]'
    if (kind === 'system_changed') m.messages_json[0]!.segments[0] = '{"role":"system","content":"changed"}'
    if (kind === 'blocks_swapped') m.messages_json.reverse()
    expect(() => projectFrozenChatPrompt({ ...input(), metadata: m })).toThrow('wire_version_mismatch')
  })

  it('never substitutes an image reference for missing authorized historical image bytes', () => {
    const m = metadata() as Record<string, unknown>
    m.messages_json = [{ segments: ['{"role":"user","content":"', '"}'],
      images: [{ asset_id: 'image', asset_version_id: 'version', base64_sha256: 'hash' }] }]
    expect(() => projectFrozenChatPrompt({ ...input(), metadata: m, messageCount: 1 })).toThrow('image_carrier_unavailable')
  })

  it('redacts credentials without diagnostic depth truncation', () => {
    const m = metadata()
    m.messages_json[2]!.segments[0] = '{"role":"user","content":"Bearer abcdefghijklmnopqrstuv"}'
    const result = projectFrozenChatPrompt({ ...input(), metadata: m, expectedPromptVersion: version(m) })
    expect(result.last_request.request_json).not.toContain('abcdefghijklmnopqrstuv')
    expect(result.last_request.request_json).toContain('[redacted]')
    expect(result.last_request.request_json).not.toContain('[max-depth]')
    expect(result.last_request.tools).toEqual([{ name: 'search', description: 'Read authorized evidence.' }])
  })

  it('keeps every tool when a recorded catalogue has more than fifty entries', () => {
    const m = metadata()
    m.tools_json = JSON.stringify(Array.from({ length: 64 }, (_, index) => ({ type: 'function',
      function: { name: `read_${index}`, description: 'Read authorized evidence.', parameters: { type: 'object' } } })))
    const result = projectFrozenChatPrompt({ ...input(), metadata: m, expectedPromptVersion: version(m) })
    expect(result.last_request.tool_count).toBe(64)
    expect(JSON.parse(result.last_request.request_json).tools).toHaveLength(64)
    expect(result.last_request.tools.at(-1)?.name).toBe('read_63')
  })

  it.each([0, 4, NaN])('refuses an absent or unrecorded call extent %s', messageCount => {
    expect(() => projectFrozenChatPrompt({ ...input(), messageCount })).toThrow('wire_unavailable')
  })
})
