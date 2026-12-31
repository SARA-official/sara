import { describe, expect, it, vi } from 'vitest'
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })
vi.mock('../tools/executor', () => ({executeCanonicalAgentTool:vi.fn()}))
vi.mock('./chat/context', () => ({loadCanonicalAgentChatContext:vi.fn()}))
vi.mock('./chore/context', () => ({loadCanonicalAgentChoreContext:vi.fn()}))
vi.mock('./research/context', () => ({loadCanonicalAgentResearchContext:vi.fn()}))
vi.mock('./routine/adapter', async (importOriginal) => ({
  ...await importOriginal<typeof import('./routine/adapter')>(),
  canonicalAgentRoutineAdapter: {},
}))
vi.mock('./task/adapter', () => ({canonicalAgentTaskAdapter:{}}))
vi.mock('../../../services/chat/memory-pass/ChatMemoryPassTrigger', () => ({readChatMemoryPassFlags:vi.fn()}))
import { admitChatExecutionCarrier } from '../runtime/toolSchemaProjection'
import { canonicalAgentChatAdapter } from './index'
import { getCanonicalAgentChatToolSurface } from '../tools'
import { buildCapabilityCatalog } from '../catalog/capabilityCatalog'
import { listCanonicalAgentToolRegistryEntries } from '../tools/registry'

const tenantId='00000000-0000-4000-8000-000000000001'
const base={tenantId,chat_capabilities:{},uconnector_connections:[]}
const context=(tool_denylist:string[]=[])=>({...base,proactive_snapshot:{tool_denylist}} as never)
describe('Info from SARA on the canonical surfaces',()=>{
  it('offers the question tool once in ordinary Chat', () => {
    const normal = canonicalAgentChatAdapter.getToolDefinitions(base as never)
    expect(normal).toEqual(getCanonicalAgentChatToolSurface({}, tenantId).tools)
    expect(normal.filter(tool => tool.name === 'user_info_send')).toHaveLength(1)
  })
  it('withholds user-note writes from B, including discovery and execution carrier admission, while retaining Chat writes', () => {
    const background = canonicalAgentChatAdapter.getToolDefinitions(context())
    const normal = canonicalAgentChatAdapter.getToolDefinitions(base as never)
    for (const tool of ['note_create', 'note_append']) {
      expect(normal.find(entry => entry.name === tool)?.description).toContain('only when the user explicitly asks')
      expect(normal.find(entry => entry.name === tool)?.description).toContain("your own scratchpad, not the user's notes (/notes)")
      expect(background.some(entry => entry.name === tool)).toBe(false)
      expect(canonicalAgentChatAdapter.getWithheldTools?.(context())).toContainEqual(
        expect.objectContaining({ tool, reason: 'internal_write_not_offered', message: expect.stringContaining('scratchpad') }))
      const call = admitChatExecutionCarrier({ id: 'stale-note', name: 'execute',
        arguments: { operation: tool, arguments: { title: 'TEST' } } }, {
        authorizedTools: background, loadedTools: [tool], executeOffered: true, catalogOperations: new Map(),
      })
      expect(call.validationError?.code).toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
    }
    const names = background.map(tool => tool.name)
    const catalog = buildCapabilityCatalog({ snapshot: null, authority: [], availableTools: names,
      loadedTools: ['note_create', 'note_append'], writeFlowReady: false, registry: listCanonicalAgentToolRegistryEntries() })
    expect(catalog.filter(entry => ['tool:note_create', 'tool:note_append'].includes(entry.source_id)))
      .toEqual(expect.arrayContaining(['tool:note_create', 'tool:note_append'].map(source_id =>
        expect.objectContaining({ source_id, state: 'blocked', invocation: null }))))
  })
  it('offers the single registered schema to B and uses its existing tool denylist',()=>{
    expect(canonicalAgentChatAdapter.getToolDefinitions(context()).filter(tool=>tool.name==='user_info_send')).toHaveLength(1)
    expect(canonicalAgentChatAdapter.getToolDefinitions(context(['user_info_send'])).filter(tool=>tool.name==='user_info_send')).toHaveLength(0)
    expect(canonicalAgentChatAdapter.getWithheldTools?.(context(['user_info_send']))).toContainEqual({tool:'user_info_send',reason:'proactive_user_denied',message:'Blocked by the Proactive owner’s tool settings.'})
    expect(listCanonicalAgentToolRegistryEntries().find(tool=>tool.name==='user_info_send')?.scopes).toEqual(['chat', 'task', 'routine'])
  })
  it('withholds the four document tools from B when the owner switched documents off', () => {
    const documentTools = ['artifact_create', 'presentation_create', 'presentation_revise', 'audio_presentation_create']
    const surface = getCanonicalAgentChatToolSurface(base.chat_capabilities, tenantId).tools
    const offeredDocuments = surface.filter(tool => documentTools.includes(tool.name))
    const ordinaryChat = JSON.stringify(surface)
    const enabled = canonicalAgentChatAdapter.getToolDefinitions(context())
    const disabledContext = context(documentTools)
    const disabled = canonicalAgentChatAdapter.getToolDefinitions(disabledContext)
    const withheld = canonicalAgentChatAdapter.getWithheldTools?.(disabledContext)

    expect(offeredDocuments.length).toBeGreaterThan(0)
    expect(enabled.filter(tool => documentTools.includes(tool.name))).toEqual(offeredDocuments)
    expect(disabled.filter(tool => documentTools.includes(tool.name))).toEqual([])
    expect(disabled).toEqual(enabled.filter(tool => !documentTools.includes(tool.name)))
    expect(disabled.some(tool => tool.name === 'chat_message_create')).toBe(true)
    for (const tool of offeredDocuments) {
      expect(withheld).toContainEqual(expect.objectContaining({
        tool: tool.name, reason: 'proactive_user_denied',
      }))
    }
    expect(JSON.stringify(canonicalAgentChatAdapter.getToolDefinitions(base as never))).toBe(ordinaryChat)
  })
  it('shows the operation only when available on the current surface', () => {
    const registry = listCanonicalAgentToolRegistryEntries()
    for (const ctx of [base as never, context(), context(['user_info_send'])]) {
      const availableTools = canonicalAgentChatAdapter.getToolDefinitions(ctx).map(tool => tool.name)
      const catalog = buildCapabilityCatalog({ snapshot: null, authority: [], availableTools, loadedTools: availableTools,
        writeFlowReady: false, registry })
      expect(catalog.filter(entry => entry.source_id === 'tool:user_info_send')).toHaveLength(
        availableTools.includes('user_info_send') ? 1 : 0)
    }
  })
})
