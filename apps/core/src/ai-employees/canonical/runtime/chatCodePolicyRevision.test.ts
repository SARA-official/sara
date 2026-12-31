import { CHAT_WIRE_CUT_REVISION } from './chatWireCuts'
import { SERVER_ENVELOPE_POLICY_REVISION, isCurrentServerEnvelopeProjection } from './serverEnvelopeNeutralization'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'

// Execute the actual frozen-wire initialization and persistence closures without importing
// the full worker graph. This proves segment/CAS behavior, not an integrated provider call.
const source = readFileSync(process.env.A1_LOOP_SOURCE ?? new URL('./loop.ts', import.meta.url), 'utf8')
const fragment = source.slice(source.indexOf('  let appendOnlyChat ='), source.indexOf('  const bindPromptSource ='))
const executable = ts.transpileModule(`globalThis.boot = async () => {
${fragment}
return { chatWire, chatStablePrefix, chatFixedTools,
  advancePreparedGeneration: (generation: number) => { wireGeneration = generation; state.session.compaction_generation = generation },
  revision: typeof chatCodePolicyRevision === 'undefined' ? null : chatCodePolicyRevision };
}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
const hashText = (text: string) => createHash('sha256').update(text).digest('hex')
function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical)
  return value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value
}
const canonicalJson = (value: unknown) => JSON.stringify(canonical(value))
const raw = (text: string) => ({ segments: [JSON.stringify({ role: 'user', content: text })], images: [] })
const profile = { capability: { provider: 'deepseek', protocol: 'deepseek_chat_completions' } }
const catalog = [{ name: 'read', description: 'Current tool', inputSchema: { type: 'object', properties: {} } }]
function native(tools: any[]) { return tools.map(tool => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema })) }
function compiled(tools: any[]) { return tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.input_schema } })) }
function revision(policy: string, tools = catalog, provider = true, compile = compiled, wireCuts: string | null = CHAT_WIRE_CUT_REVISION): string {
  return hashText(canonicalJson({ policy, tool_encoding: provider ? 'provider:deepseek:deepseek_chat_completions' : 'native',
    tools: provider ? compile(native(tools)) : native(tools), server_envelopes: SERVER_ENVELOPE_POLICY_REVISION,
    ...(wireCuts === null ? {} : { wire_cuts: wireCuts }) }))
}
function fixture(revisionValue: string | undefined) {
  const old = { schema: 'sara.chat-frozen-wire.v1', thread_id: 'thread', actor_user_id: 'actor',
    owner_prefix: '', system_prompt: 'old policy', tools_json: JSON.stringify(compiled(native(catalog))), catalog,
    read_coverage_revision: 3, ...(revisionValue ? { chat_code_policy_revision: revisionValue } : {}),
    messages_json: [raw('exact old bytes')], system_json: '"old policy"', model: 'model', protocol: 'protocol' }
  const store = { row: { id: 'wire', generation: 0, tenant_id: 'tenant', session_id: 'session', metadata: structuredClone(old) }, archives: [] as any[] }
  let update: any
  const query = (table: string): any => new Proxy({}, { get(_target, key) {
    if (key === 'set') return (value: any) => { update = value; return query(table) }
    if (key === 'values') return (value: any) => { update = value; return query(table) }
    if (key === 'executeTakeFirst' || key === 'executeTakeFirstOrThrow') return async () => {
      if (table === 'archive' && update?.block_type === 'chat_frozen_wire') {
        if (store.row) return undefined // The real INSERT ON CONFLICT returns no inserted row.
        store.row = structuredClone(update)
      }
      return store.row
    }
    if (key === 'execute') return async () => {
      if (table === 'archive') store.archives.push(structuredClone(update))
      else if (update?.metadata) store.row = { ...store.row, ...structuredClone(update) }
      return []
    }
    return () => query(table)
  } })
  const db: any = { selectFrom: () => query('row'), updateTable: () => query('row'),
    insertInto: () => query('archive'), transaction: () => ({ execute: (fn: any) => fn(db) }) }
  async function boot(policy = 'current policy', tools = catalog, resolvedProfile: any = profile, compiler = compiled) {
    const compileTools = vi.fn(({ tools: nativeTools }) => compiler(nativeTools))
    const scope: any = { console, structuredClone, db, hashText, canonicalJson,
      CHAT_WIRE_CUT_REVISION, SERVER_ENVELOPE_POLICY_REVISION, isCurrentServerEnvelopeProjection, CHAT_EXECUTE: 'chat_execute',
      sourceRuntime: { sourceType: 'chat', sourceEntityId: 'thread' },
      context: { sent_transcript_checkpoint: {}, owner_system_prompt_prefix: '' }, baseSystemPrompt: policy,
      normalizedInput: { tenantId: 'tenant', requestedByUserId: 'actor' },
      sessionBootstrap: { session: { id: 'session', compaction_generation: 0 } },
      state: { session: { compaction_generation: 0 }, context: {}, run: { id: 'run' } },
      READ_COVERAGE_INSTRUCTION_REVISION: 3, resolvedRuntimeProfile: resolvedProfile,
      splitChatPromptForAppendOnlyHistory: (prefix: string) => ({ prefix, context: '' }),
      runtimeEventDedupId: (...parts: string[]) => parts.join(':'), timeStepAwait: (_name: string, fn: any) => fn(),
      throwIfStopped: async () => {}, withPrivateReadNotes: (value: any) => value,
      fixedChatToolSchemas: () => tools, fromNativeToolDefinitions: native,
      getProviderAdapter: () => ({ compileTools }),
      frozenChatSegmentArchive: (metadata: any, input: any) => structuredClone({ ...metadata, boundary_reason: input.reason }),
    }
    runInNewContext(executable, scope)
    return { ...await scope.boot(), compileTools }
  }
  return { old, store, boot }
}
const prefix = (messagesJson = [raw('current request')]) => ({ messagesJson, systemJson: '"current policy"', model: 'model', protocol: 'protocol' })

describe('frozen Chat code policy revision actual closures', () => {
  it.each([1, 186])('commits the first wire after preparation advanced to generation %s', async generation => {
    const f = fixture(undefined)
    f.store.row = undefined as any
    const run = await f.boot()
    run.advancePreparedGeneration(generation)
    const candidate = canonicalJson(compiled(native(catalog)))
    await run.chatWire.freezeTools(candidate)
    expect(f.store.row.generation).toBe(0) // Bootstrap row; the render cursor has advanced.
    await run.chatWire.persistPrefix(prefix())
    expect(f.store.row.generation).toBe(generation)
    await run.chatWire.persistPrefix(prefix([...prefix().messagesJson, raw('next request')]))
    expect(f.store.row.metadata.messages_json).toEqual([...prefix().messagesJson, raw('next request')])
    expect(f.store.archives).toHaveLength(0) // No prior physical messages existed to archive.
  })

  it('still refuses a genuine writer after observing the first wire row', async () => {
    const f = fixture(undefined)
    f.store.row = undefined as any
    const run = await f.boot()
    run.advancePreparedGeneration(186)
    await run.chatWire.freezeTools(canonicalJson(compiled(native(catalog))))
    f.store.row.metadata.messages_json = [raw('another producer')]
    const concurrent = structuredClone(f.store.row)
    await expect(run.chatWire.persistPrefix(prefix())).rejects.toThrow('CHAT_RAW_PREFIX_CONCURRENT_CHANGE')
    expect(f.store.row).toEqual(concurrent)
    expect(f.store.archives).toHaveLength(0)
  })

  it.each(['legacy', 'policy', 'catalog', 'compiler', 'wire cuts'] as const)('rotates %s once then reuses the exact new bytes', async change => {
    const oldRevision = change === 'legacy' ? undefined : revision('old policy', catalog, true, compiled, change === 'wire cuts' ? null : CHAT_WIRE_CUT_REVISION)
    const f = fixture(oldRevision)
    const policy = change === 'policy' || change === 'legacy' ? 'current policy' : 'old policy'
    const tools = change === 'catalog' ? [{ ...catalog[0], description: 'Changed complete schema' }] : catalog
    const compiler = change === 'compiler' ? (values: any[]) => compiled(values).map(tool => ({ ...tool, strict: true })) : compiled
    const run = await f.boot(policy, tools, profile, compiler)
    expect(run.chatWire.messagesJson).toEqual([])
    expect(run.chatWire.toolsJson).toBeUndefined()
    const candidate = canonicalJson(compiler(native(tools)))
    expect(await run.chatWire.freezeTools(candidate)).toBe(candidate)
    expect(f.store.row.metadata).toEqual(f.old) // no write before the atomic prefix commit
    await run.chatWire.persistPrefix(prefix())
    expect(f.store.archives).toHaveLength(1)
    expect(f.store.archives[0].metadata).toMatchObject({ ...f.old, boundary_reason: 'code_policy_revision' })
    expect(f.store.row.metadata).toMatchObject({ system_prompt: policy, tools_json: candidate, catalog: tools,
      chat_code_policy_revision: revision(policy, tools, true, compiler), boundary: 'code_policy_revision' })
    const second = await f.boot(policy, tools, profile, compiler)
    expect(second.chatWire.messagesJson).toEqual(prefix().messagesJson)
    expect(second.chatWire.toolsJson).toBe(candidate)
    await second.chatWire.persistPrefix(prefix([...prefix().messagesJson, raw('next turn')]))
    expect(f.store.archives).toHaveLength(1)
    expect(second.compileTools).toHaveBeenCalledTimes(1)
  })

  it('tags the genuinely unresolved profile fallback and rotates once when provider representation becomes available', async () => {
    const f = fixture(revision('current policy', catalog, false))
    const fallback = await f.boot('current policy', catalog, null)
    expect(fallback.compileTools).not.toHaveBeenCalled()
    expect(fallback.chatWire.messagesJson).toEqual(f.old.messages_json)
    const provider = await f.boot()
    expect(provider.chatWire.messagesJson).toEqual([])
    await provider.chatWire.freezeTools(canonicalJson(compiled(native(catalog))))
    await provider.chatWire.persistPrefix(prefix())
    expect(f.store.archives).toHaveLength(1)
  })

  it('keeps the concurrent-writer fence when another producer advances the observed row', async () => {
    const f = fixture(undefined)
    const run = await f.boot()
    f.store.row.metadata.messages_json = [raw('another producer')]
    const concurrent = structuredClone(f.store.row.metadata)
    if (!run.chatWire.toolsJson) await run.chatWire.freezeTools('[]')
    await expect(run.chatWire.persistPrefix(prefix())).rejects.toThrow('CHAT_RAW_PREFIX_CONCURRENT_CHANGE')
    expect(f.store.row.metadata).toEqual(concurrent)
    expect(f.store.archives).toHaveLength(0)
  })
})
