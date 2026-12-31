import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../../config/env', () => ({
  env: new Proxy({ SARA_CORE_API_ONLY: true }, { get: (target, key) => target[key as keyof typeof target] ?? false }),
  DEMO_ASSET_PROCESSING_TENANT_ID: '00000000-0000-4000-8000-000000000001',
}))
vi.mock('../../ai-employees/registry', () => ({ getDefaultNewChatAgentLoopVersionId: () => null }))
vi.mock('../../toolbroker/runtime', () => ({ getToolBrokerHarnessReadiness: async () => ({ ready: true, reasons: [] }) }))
import { ChatService } from '../ChatService'

const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function fixture(messageParams: Record<string, string> = {}, originalModel?: string) {
  const row = { id: 'message', role: 'assistant', content: 'Antwort', created_at: new Date(),
    chat_turn_id: 'turn', chat_turn_user_message_id: 'user-message', user_message_turn_id: null,
    sources: [], used_snippets: [], message_params: messageParams,
    agent_session_id: 'session', agent_session_run_id: 'run' }
  const selectFrom = vi.fn((table: string) => {
    const chain: any = { selectAll: () => chain, select: () => chain, leftJoin: () => chain,
      where: () => chain, orderBy: () => chain,
      execute: async () => table === 'chat_messages as message' ? [row]
        : table === 'agent_session_pending_event' ? [{ dedupe_key: 'chat:user_message:thread:user-message',
          event_payload: { chat_model: originalModel } }] : [{ message_id: 'message' }] }
    return chain
  })
  const service = new ChatService({ selectFrom } as never)
  const authorize = vi.spyOn(service, 'getThreadById').mockResolvedValue({ id: 'thread' } as never)
  return { service, selectFrom, authorize }
}

describe('complete Chat delivery projection', () => {
  it('names the shape of an attached image from its ready thumbnail, and nothing for other files', async () => {
    const asked: string[] = []
    const selectFrom = (table: string) => {
      const chain: any = { innerJoin: () => chain, select: () => chain, orderBy: () => chain,
        where: (column: string, _op: string, value: unknown) => {
          if (table === 'asset_derivatives') asked.push(`${column}=${String(value)}`)
          return chain
        },
        execute: async () => table === 'asset_derivatives'
          ? [{ asset_version_id: 'version-photo', width: 118, height: 256 }] : [] }
      return chain
    }
    const attachment = (name: string, mime: string, display_order: number) => ({ id: name, tenant_id: 'tenant',
      type: 'asset', ref_id: `asset-${name}`, asset_version_id: `version-${name}`, filename_snapshot: name,
      mime_snapshot: mime, size_bytes_snapshot: '3', display_order, uploaded_by: null, metadata_json: {}, created_at: new Date() })
    const projected = await (new ChatService({ selectFrom } as never) as any).projectMessageAttachments([
      attachment('photo', 'image/png', 0), attachment('fresh', 'image/png', 1), attachment('brief', 'application/pdf', 2)])
    expect(projected[0]).toMatchObject({ thumbnail_width: 118, thumbnail_height: 256 })
    expect(projected[1]).not.toHaveProperty('thumbnail_width')
    expect(projected[2]).not.toHaveProperty('thumbnail_width')
    expect(asked).toContain('asset_version_id=version-photo,version-fresh')
  })
  it('asks once for the thumbnail shapes of a whole page and gives each message its own', async () => {
    const asked: string[] = []
    const attachment = (n: number) => ({ id: `att-${n}`, tenant_id: 'tenant', message_id: `message-${n}`,
      type: 'asset', ref_id: `asset-${n}`, asset_version_id: `version-${n}`, filename_snapshot: `${n}.png`,
      mime_snapshot: 'image/png', size_bytes_snapshot: '3', display_order: 0, uploaded_by: null, metadata_json: {},
      created_at: new Date() })
    const numbers = [1, 2, 3, 4, 5]
    const selectFrom = (table: string) => {
      asked.push(table)
      const chain: any = new Proxy({}, { get: (_target, key) => key !== 'execute' ? () => chain
        : async () => table === 'chat_messages as message' ? numbers.map(n => ({ id: `message-${n}`, role: 'user',
            content: 'Bild', created_at: new Date(), sources: [], used_snippets: [], message_params: {} }))
          : table === 'chat_message_attachments' ? numbers.map(attachment)
          : table === 'asset_derivatives' ? numbers.map(n => ({ asset_version_id: `version-${n}`, width: 100 + n, height: 256 }))
          : [] })
      return chain
    }
    const service = new ChatService({ selectFrom } as never)
    vi.spyOn(service, 'getThreadById').mockResolvedValue({ id: 'thread' } as never)
    vi.spyOn(service as any, 'loadRuntimeTracesForMessages').mockResolvedValue(new Map())
    vi.spyOn(service as any, 'loadWebCapturesForMessages').mockResolvedValue(new Map())
    const messages = await service.listMessages('thread', 'tenant', 'owner')
    expect(messages.map(message => (message.attachments as any)[0].thumbnail_width)).toEqual([101, 102, 103, 104, 105])
    expect(asked.filter(table => table === 'asset_derivatives')).toHaveLength(1)
  })
  it('returns the accepted catalog selection on a stored fallback receipt without backfilling the row', async () => {
    const selected = 'chat-model:v1:deepseek:deepseek_chat_completions:tLDnI965-vfsdjRMRjHQGia-YxYkk9oPGLHq8B0j04A:ZGVlcHNlZWstZmxhc2g'
    const answer = { provider: 'tokenplan', model: 'qwen3.8-flash', model_label: 'Qwen Flash', preset: null,
      prompt_id: 'stored', thinking_enabled: true, thinking_effort: null, thinking_budget: null,
      failed_over_from: { model: 'DeepSeek Flash', model_id: 'deepseek-flash', provider: 'deepseek',
        reason: 'PROVIDER_HTTP_ERROR', http_status: 401 } }
    const params = Object.freeze({ answered_by: JSON.stringify(answer) })
    const { service } = fixture(params, selected)
    vi.spyOn(service as any, 'projectMessageAttachments').mockResolvedValue([])
    vi.spyOn(service as any, 'loadRuntimeTracesForMessages').mockResolvedValue(new Map())
    vi.spyOn(service as any, 'loadWebCapturesForMessages').mockResolvedValue(new Map())
    const [message] = await service.listMessages('thread', 'tenant', 'owner')
    expect(JSON.parse(message!.message_params.answered_by as string).failed_over_from)
      .toEqual({ ...answer.failed_over_from, model_id: selected })
    expect(params.answered_by).toBe(JSON.stringify(answer))
  })
  it('projects legacy reply details without changing the stored row or other metadata', () => {
    const { service } = fixture()
    const params = Object.freeze({ details: 'Earlier evidence.', receipt: 'unchanged' })
    const row = Object.freeze({ id: 'legacy', role: 'assistant',
      content: 'Reply.\n[Details]\nMore evidence.</details>', message_params: params,
      used_snippets: [], sources: [] })
    const projected = (service as any).normalizeMessage(row)
    expect(projected.content).toBe('Reply.')
    expect(projected.message_params).toEqual({ details: 'Earlier evidence.\n\nMore evidence.', receipt: 'unchanged' })
    expect(row.content).toBe('Reply.\n[Details]\nMore evidence.</details>')
    expect(row.message_params).toBe(params)
    expect((service as any).normalizeMessage(projected)).toEqual(projected)
  })

  it('leaves user messages, literal code and non-string legacy details unchanged', () => {
    const { service } = fixture()
    for (const input of [
      { role: 'user', content: 'Reply.\n[Details]\nLiteral user text.', message_params: {} },
      { role: 'assistant', content: '```text\n[Details]\nExample.\n```', message_params: {} },
      { role: 'assistant', content: 'Reply.\n[Details]\nEvidence.', message_params: { details: { preserve: true } } },
    ]) {
      const projected = (service as any).normalizeMessage({ ...input, used_snippets: [], sources: [] })
      expect(projected.content).toBe(input.content)
      expect(projected.message_params).toBe(input.message_params)
    }
  })

  it('starts independent enrichments together but delivers only their complete combined DTO', async () => {
    const { service } = fixture()
    const trace = deferred<Map<string, unknown>>()
    const captureStarted = deferred<void>()
    const projectedAttachment = { id: 'attachment', type: 'asset', ref_id: 'asset' }
    const attachments = vi.spyOn(service as any, 'projectMessageAttachments').mockResolvedValue([projectedAttachment])
    vi.spyOn(service as any, 'loadRuntimeTracesForMessages').mockReturnValue(trace.promise)
    vi.spyOn(service as any, 'loadWebCapturesForMessages').mockImplementation(async () => {
      captureStarted.resolve()
      return new Map([['message', [{ asset_id: 'capture' }]]])
    })
    let delivered = false
    const reading = service.listMessages('thread', 'tenant', 'owner').then(result => { delivered = true; return result })
    await captureStarted.promise
    // A blocked trace must not postpone either independent metadata reader.
    await Promise.resolve()
    expect(attachments).toHaveBeenCalledOnce()
    expect(delivered).toBe(false)
    trace.resolve(new Map([['message', { status: 'complete', log: [] }]]))
    expect(await reading).toMatchObject([{ id: 'message', chat_turn_id: 'turn',
      chat_turn_user_message_id: 'user-message', attachments: [projectedAttachment],
      runtime_trace: { status: 'complete' }, web_captures: [{ asset_id: 'capture' }] }])
  })

  it('refuses an unauthorized thread before starting any message or metadata read', async () => {
    const { service, selectFrom, authorize } = fixture()
    authorize.mockResolvedValue(null)
    const trace = vi.spyOn(service as any, 'loadRuntimeTracesForMessages')
    const capture = vi.spyOn(service as any, 'loadWebCapturesForMessages')
    await expect(service.listMessages('thread', 'other-tenant', 'other-user')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(selectFrom).not.toHaveBeenCalled()
    expect(trace).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()
  })
})
