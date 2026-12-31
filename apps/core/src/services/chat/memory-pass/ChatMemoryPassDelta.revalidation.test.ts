import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
const m = vi.hoisted(() => ({ titles: vi.fn(), owner: vi.fn(), reads: vi.fn(), memory: vi.fn(), assets: vi.fn(), uploads: vi.fn(), wake: vi.fn(), snapshot: vi.fn(), hidden: vi.fn() }))
vi.mock('../../../ai-employees/canonical/sources/chat/replayEvidence', () => ({
  allowedReadCalls: m.reads, freshMemoryItems: m.memory, verifiedAssetCarriers: m.assets,
}))
vi.mock('../../../ai-employees/canonical/sources/chat/attachments', () => ({ chatAttachments: m.uploads }))
vi.mock('../../retrieval/ChatReadGatewayService', () => ({ ChatReadGatewayService: class { readSourceTitleMetadata = m.titles } }))
vi.mock('../../../ai-employees/canonical/sharedVoice', () => ({ loadSourceTurnOwnerPrompt: m.owner }))
vi.mock('../../ProactivePolicy', () => ({ proactiveWakeDisclosure: m.wake }))
vi.mock('../../../ai-employees/canonical/runtime/loopToolSupport', () => ({ chatMessageReplayFingerprint: (row: any) => row.content }))
vi.mock('../../../ai-employees/canonical/runtime/readWorkingSummary', async original => ({ ...await original<any>(), snapshotReadSummarySource: m.snapshot,
  snapshotReadSummarySourceBatch: async (db: unknown, scope: unknown, refs: string[]) => new Map(await Promise.all(refs.map(async ref => [ref, await m.snapshot(db, scope, ref, 'semantic_source')] as const))) }))
vi.mock('../../../ai-employees/canonical/start/previousEvidence', () => ({ withheldHistoryAnswers: m.hidden }))
import r75 from './fixtures/r75-mixed-pass-e8167755.json'
import { revalidateChatMemoryPassDelta, type ChatMemoryPassDelta } from '../../../ai-employees/canonical/runtime/chatMemoryPassWire'
import { projectChatMemoryPassDelta, buildChatMemoryPassRequest } from './ChatMemoryPassRequestBuilder'
import { readSummaryHash } from '../../../ai-employees/canonical/runtime/readWorkingSummary'
/** Any query on a table answers with its rows; the statements themselves belong to the integration tests. */
function databasePort(answer: (table: string) => any[]): any {
  const query = (table: string): any => new Proxy(() => undefined, {
    apply: () => query(table),
    get: (_target, key) => key === 'then' ? undefined : key === 'table' ? table : key === 'execute' ? async () => answer(table)
      : key === 'executeTakeFirst' ? async () => answer(table)[0] : () => query(table),
  })
  const db: any = { isTransaction: true, selectFrom: (from: any) => query(typeof from === 'string' ? from.split(' ')[0]! : String(from?.table ?? '')),
    transaction: () => ({ setAccessMode: () => ({ execute: (work: any) => work(db) }) }) }
  return db
}
const source = { tenantId: 'tenant', requestedByUserId: 'owner', threadId: 'thread', sessionId: 'session',
  turnId: 'current-turn', sourceRunId: 'current-run', userMessageId: 'current-user', replyMessageId: 'current-reply' }
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const row = (id: string, content: string, role = 'user') => ({ id, content, role, semantic_type: 'plain', thread_id: 'thread', ai_context_enabled: true })
function fixture() {
  const older = { ...source, turnId: 'older-turn', sourceRunId: 'older-run', userMessageId: 'older-user', replyMessageId: 'older-reply' }
  const rows = [row('current-user', 'Current input'), row('current-reply', 'Current reply', 'assistant'),
    row('older-user', 'Earlier input'), row('older-reply', 'Earlier reply', 'assistant')]
  const delta: ChatMemoryPassDelta = { schema: 'sara.chat-memory-pass-delta.v1', previous_pass_ref: null, previous_source_run_ref: null,
    sources: [older, source].map(bound => ({ source: bound, reply: { id: bound.replyMessageId, content: rows.find(row => row.id === bound.replyMessageId)!.content },
      checkpoint: { id: `checkpoint-${bound.turnId}`, messages: [{ role: 'user', content: rows.find(row => row.id === bound.userMessageId)!.content }],
        message_metadata: [{ provenance: 'user_authored', source_identity: `chat_message:${bound.userMessageId}` }] } })) }
  const steps: any[] = []
  const db = databasePort(table => table === 'agent_session_step' ? steps : table === 'chat_messages' ? rows : [])
  m.titles.mockImplementation(async () => rows.map(row => ({ ref: `chat_message:${row.id}`, content_hash: sha(row.content) })))
  return { rows, delta, db, steps }
}
beforeEach(() => {
  vi.clearAllMocks(); m.owner.mockResolvedValue({ ownerPrefix: 'Pinned' }); m.reads.mockResolvedValue(new Set())
  m.snapshot.mockResolvedValue({ current: true }); m.memory.mockResolvedValue(null); m.hidden.mockResolvedValue(new Map()); m.assets.mockResolvedValue(new Set()); m.uploads.mockResolvedValue([]); m.wake.mockResolvedValue(null)
})
describe('fresh disclosure before detached memory-pass egress', () => {
  it('withholds a changed historical source, retains current text and leaves original checkpoints unchanged', async () => {
    const { rows, delta, db } = fixture(), before = structuredClone(delta)
    rows.find(row => row.id === 'older-user')!.content = 'Changed source text'
    const checked = await revalidateChatMemoryPassDelta(db, source, delta)
    const projected = JSON.stringify(projectChatMemoryPassDelta(source, checked).body)
    expect(projected).not.toContain('Earlier input'); expect(projected).not.toContain('Changed source text')
    expect(projected).toContain('memory_pass_source_unavailable'); expect(projected).toContain('Current input')
    expect(delta).toEqual(before); expect(checked.revalidation?.withheld_carrier_count).toBe(1)
  })
  it('withholds disabled historical turns without poisoning the following valid pass', async () => {
    const { delta, db } = fixture()
    m.owner.mockImplementation(async (_db: unknown, scope: any) => { if (scope.turnId === 'older-turn') throw Error('source disabled'); return {} })
    const checked = await revalidateChatMemoryPassDelta(db, source, delta)
    expect(checked.revalidation?.withheld_carrier_count).toBe(2)
    expect(JSON.stringify(projectChatMemoryPassDelta(source, checked).body)).not.toContain('Earlier input')
    expect(JSON.stringify(checked)).toContain('Current input')
  })
  it('fails current input changes or disabled authority instead of sending its stale body', async () => {
    const { rows, delta, db } = fixture()
    rows.find(row => row.id === 'current-user')!.content = 'Changed current input'
    await expect(revalidateChatMemoryPassDelta(db, source, delta)).rejects.toThrow('MEMORY_PASS_DELTA_SOURCE_UNAVAILABLE')
    m.owner.mockRejectedValue(Error('disabled'))
    await expect(revalidateChatMemoryPassDelta(db, source, delta)).rejects.toThrow('MEMORY_PASS_DELTA_SOURCE_UNAVAILABLE')
  })
  it('leaves out the answer of this turn when a cited original cannot be opened, keeps what the owner said and does not check the same answer twice', async () => {
    const { rows, delta, db } = fixture()
    m.titles.mockImplementation(async () => rows.filter(row => row.id !== 'current-reply').map(row => ({ ref: `chat_message:${row.id}`, content_hash: sha(row.content) })))
    delta.sources[1]!.checkpoint.messages.push({ role: 'assistant', content: 'Current reply' })
    delta.sources[1]!.checkpoint.message_metadata.push({ provenance: 'assistant_output', source_run_ref: 'agent_session_run:current-run' })
    const checked = await revalidateChatMemoryPassDelta(db, source, delta)
    expect(checked.revalidation).toMatchObject({ withheld_carrier_count: 2, withheld_source_refs: expect.arrayContaining(['chat_message:current-reply']) })
    expect(m.hidden).not.toHaveBeenCalled()
    const reply = { id: 'current-reply', tenant_id: 'tenant', thread_id: 'thread', role: 'assistant', semantic_type: 'plain', content: 'Current reply' }
    const tape = [{ segments: [JSON.stringify({ role: 'user', content: 'TAPE WITH THE CITED ORIGINAL' })], images: [] }]
    const wire = { source, metadata: { tools_json: JSON.stringify([{ type: 'function', function: { name: 'memory_commit' } }]), messages_json: tape,
      model: 'test-model', protocol: 'openai_chat_completions' } }
    const built = buildChatMemoryPassRequest({ source, authorizedSource: source, reply, wire, delta: checked,
      memoryCommitToolJson: JSON.stringify({ type: 'function', function: { name: 'memory_commit' } }),
      candidateEnvelope: '<source_index>' + JSON.stringify([{ ref: 'a0', role: 'assistant', preview: 'Current reply' }]) + '</source_index>' })
    expect(JSON.stringify(built)).toContain('Current input')
    expect(JSON.stringify(built)).not.toMatch(/Current reply|TAPE WITH THE CITED ORIGINAL|calendar_event:one"\]?,"role/)
  })
  it('keeps fresh source-bound upload text while withholding an unverified composite context and denied upload body', async () => {
    const { delta, db } = fixture(), item = delta.sources[1]!
    item.checkpoint.messages.push({ role: 'user', content: 'STALE NOTEBOOK AND UPLOAD TEXT' })
    item.checkpoint.message_metadata.push({ provenance: 'runtime_context', source_identity: 'chat_turn_context:current', source_run_ref: 'agent_session_run:current-run' })
    m.uploads.mockResolvedValue([{ attached_message_id: source.userMessageId, asset_id: 'new-upload', text_excerpt: 'FRESH UPLOADED TEXT' },
      { attached_message_id: source.userMessageId, asset_id: 'denied-upload', text_excerpt: null, error: { code: 'CHAT_UPLOAD_SOURCE_UNAVAILABLE' } }])
    const checked = await revalidateChatMemoryPassDelta(db, source, delta), text = JSON.stringify(projectChatMemoryPassDelta(source, checked).body)
    expect(text).not.toContain('STALE NOTEBOOK AND UPLOAD TEXT'); expect(text).toContain('FRESH UPLOADED TEXT')
    expect(text).toContain('CHAT_UPLOAD_SOURCE_UNAVAILABLE'); expect(checked.revalidation?.withheld_carrier_count).toBe(1)
  })
  it('retains current SARA-authored interim working state through the existing canonical origin predicate', async () => {
    const { delta, db } = fixture(), item = delta.sources[1]!
    item.checkpoint.messages.push({ role: 'assistant', content: 'INTERIM FINDING: comparison complete, one decision open.' })
    item.checkpoint.message_metadata.push({ provenance: 'assistant_output', source_run_ref: 'agent_session_run:current-run' })
    const text = JSON.stringify(projectChatMemoryPassDelta(source, await revalidateChatMemoryPassDelta(db, source, delta)).body)
    expect(text).toContain('INTERIM FINDING: comparison complete, one decision open.')
  })
  it('keeps exact own-run artifact drafts but withholds arguments that no longer match the durable own step', async () => {
    const { delta, db, steps } = fixture(), item = delta.sources[1]!, payload = { body: 'OWN CURRENT ARTIFACT DRAFT' }
    const id = '11111111-1111-4111-8111-111111111111'
    steps.push({ id, tool_key: 'artifact_create', tool_call_id: 'own-call', normalized_input_json: payload })
    item.checkpoint.messages.push({ role: 'assistant', content: JSON.stringify({ type: 'tool_call',
      tool_use_id: 'own-call', tool: 'artifact_create', payload }) })
    item.checkpoint.message_metadata.push({ provenance: 'structured_tool_call', source_identity: `agent_session_step:${id}:tool_call`,
      source_run_ref: `agent_session_run:${source.sourceRunId}` })
    expect(JSON.stringify(projectChatMemoryPassDelta(source, await revalidateChatMemoryPassDelta(db, source, delta)).body)).toContain('OWN CURRENT ARTIFACT DRAFT')
    steps[0].normalized_input_json = { body: 'DIFFERENT DURABLE CONTENT' }
    const changed = JSON.stringify(projectChatMemoryPassDelta(source, await revalidateChatMemoryPassDelta(db, source, delta)).body)
    expect(changed).not.toContain('OWN CURRENT ARTIFACT DRAFT'); expect(changed).not.toContain('DIFFERENT DURABLE CONTENT')
    expect(changed).toContain('memory_pass_source_unavailable')
  })
  it('privately normalizes an old image carrier only for its exact newly captured asset binding verifier', async () => {
    const { delta, db } = fixture(), item = delta.sources[1]!, message = { role: 'user' as const, content: 'NEWLY READ PDF TEXT' }
    const meta = { provenance: 'runtime_context', source_origin: 'runtime_transcript', source_identity: 'pdf_reading:version',
      source_run_ref: 'agent_session_run:older-run', prompt_source_binding: { schema: 'sara.chat-prompt-sources.v1', kind: 'asset_reading',
        source_identity: 'pdf_reading:version', message_hash: readSummaryHash(message), scope: { tenant_id: source.tenantId,
          actor_user_id: source.requestedByUserId, thread_id: source.threadId, session_id: source.sessionId, run_id: source.sourceRunId,
          turn_id: source.turnId, source_message_id: source.userMessageId } } }
    item.checkpoint.messages.push(message); item.checkpoint.message_metadata.push(meta)
    m.assets.mockImplementation(async (_db: unknown, _scope: unknown, _rows: unknown, carriers: any[]) => new Set(carriers
      .filter(({ meta }) => meta.source_run_ref === 'agent_session_run:current-run').map(({ message }) => readSummaryHash(['pdf_reading:version', message.content]))))
    const checked = await revalidateChatMemoryPassDelta(db, source, delta)
    expect(JSON.stringify(projectChatMemoryPassDelta(source, checked).body)).toContain('NEWLY READ PDF TEXT')
    expect(meta.source_run_ref).toBe('agent_session_run:older-run')
  })
})


/** Exact physical R75 delta, not a model replay. Only durable DB ports are simulated. */
function storedR75Fixture() {
  const body = JSON.parse(r75.delta_text)
  const sources = r75.source_scopes
  const rows: any[] = [], steps: any[] = []
  const delta: ChatMemoryPassDelta = { schema: 'sara.chat-memory-pass-delta.v1', previous_pass_ref: null,
    previous_source_run_ref: null, sources: sources.map(bound => {
      const own = body.messages.filter((entry: any) => entry.source.source_run_ref === `agent_session_run:${bound.sourceRunId}`)
      const delivered = own.find((entry: any) => entry.source.source_identity === `chat_message:${bound.replyMessageId}`)
      rows.push({ id: bound.userMessageId, role: 'system', content: 'TEST durable wake', thread_id: bound.threadId },
        { id: bound.replyMessageId, role: 'assistant', content: delivered.message.content, thread_id: bound.threadId })
      const checkpoint = own.filter((entry: any) => entry !== delivered)
      return { source: bound, reply: { id: bound.replyMessageId, content: delivered.message.content }, checkpoint: {
        id: body.scopes.find((scope: any) => scope.source_run_ref === `agent_session_run:${bound.sourceRunId}`).logical_checkpoint_ref.slice(14),
        messages: checkpoint.map((entry: any) => entry.message), message_metadata: checkpoint.map((entry: any) => entry.source) } }
    }) }
  const current = sources[1]!, older = sources[0]!
  const db = databasePort(table => table === 'agent_session_step' ? steps : table === 'chat_messages' ? rows : [])
  m.titles.mockImplementation(async () => rows.map(row => ({ ref: `chat_message:${row.id}`, content_hash: sha(row.content) })))
  m.wake.mockResolvedValue({ text: 'TEST procedural wake' })
  const read = { id: 'afbe0fbd-a597-4d07-85fe-a67e300722c7', tenant_id: older.tenantId, session_id: older.sessionId,
    run_id: older.sourceRunId, result_status: 'success', tool_key: 'workspace_read',
    result_json: { tool_result: JSON.stringify({ result: { records: [{ ref: r75.mail_ref }], provenance: { source_refs: [r75.mail_ref] } } }) } }
  const write = { ...read, id: '4e0d6fe4-caea-4cea-ab19-4b81b77ed20f', tool_key: 'knowledge_remember',
    result_json: { tool_result: JSON.stringify({ status: 'activated', activated: true, unitId: r75.unit_ref.slice(12) }) } }
  return { delta, current, older, rows, steps, db, read, write }
}

describe('coarse historical answer source disclosure (1.73, stored R75 e8167755)', () => {
  it('pins the exact stored physical input and proves its pre-fix marker path', () => {
    expect(sha(r75.delta_text)).toBe(r75.delta_sha256)
    expect(JSON.parse(r75.delta_text).messages).toHaveLength(21)
    expect(r75.delta_text.split(r75.marker)).toHaveLength(2)
  })
  it.each(['NoAI', 'deleted', 'read permission revoked'])('withholds the historical answer when its real mail source is %s, without changing chat admission', async () => {
    const f = storedR75Fixture(), before = structuredClone(f.delta), rowsBefore = structuredClone(f.rows)
    f.steps.push(f.read)
    m.snapshot.mockResolvedValue(null)
    const checked = await revalidateChatMemoryPassDelta(f.db, f.current, f.delta)
    const text = JSON.stringify(projectChatMemoryPassDelta(f.current, checked).body)
    expect(text).not.toContain(r75.marker)
    expect(checked.sources[0]!.reply.content).toContain('historical_answer_source_unavailable')
    expect(checked.sources[1]!.reply.content).toBe(before.sources[1]!.reply.content)
    expect(m.snapshot).toHaveBeenCalledWith(f.db, expect.objectContaining({ tenantId: f.older.tenantId,
      userId: f.older.requestedByUserId }), r75.mail_ref, 'explicit_email_read')
    expect(f.delta).toEqual(before); expect(f.rows).toEqual(rowsBefore)
    // Valid chat hashes still admit both replies; no MEMORY_PASS_DELTA_SOURCE_UNAVAILABLE.
    expect(m.titles).toHaveBeenCalledTimes(2)
  })
  it('does not revive a withdrawn canonical knowledge result even if its original mail is available', async () => {
    const f = storedR75Fixture(); f.steps.push(f.read, f.write)
    m.snapshot.mockImplementation(async (_db: unknown, _scope: unknown, ref: string) => ref === r75.unit_ref ? null : { current: true })
    const checked = await revalidateChatMemoryPassDelta(f.db, f.current, f.delta)
    expect(JSON.stringify(projectChatMemoryPassDelta(f.current, checked).body)).not.toContain(r75.marker)
    expect(m.snapshot).toHaveBeenCalledWith(f.db, expect.anything(), r75.unit_ref, 'semantic_source')
  })
  it('keeps available historical mail without inventing a delta-source derivation (case A stays later)', async () => {
    const f = storedR75Fixture(); f.steps.push(f.read, f.write)
    const checked = await revalidateChatMemoryPassDelta(f.db, f.current, f.delta)
    expect(checked.sources[0]!.reply.content).toContain(r75.marker)
    expect(JSON.stringify(projectChatMemoryPassDelta(f.current, checked).body)).toContain(r75.marker)
  })
  it('rereads source permission on every private copy instead of retaining a previous read grant', async () => {
    const f = storedR75Fixture(); f.steps.push(f.read)
    const allowed = await revalidateChatMemoryPassDelta(f.db, f.current, f.delta)
    expect(allowed.sources[0]!.reply.content).toContain(r75.marker)
    m.snapshot.mockResolvedValue(null)
    const revoked = await revalidateChatMemoryPassDelta(f.db, f.current, f.delta)
    expect(revoked.sources[0]!.reply.content).not.toContain(r75.marker)
    expect(revoked.sources[1]!.reply.content).toBe(f.delta.sources[1]!.reply.content)
    expect(m.snapshot).toHaveBeenCalledTimes(2)
  })
  it.each(['tenant_id', 'session_id', 'run_id', 'result_status'])('does not use an unbound %s receipt as source authority', async field => {
    const f = storedR75Fixture(); f.steps.push({ ...f.read, [field]: 'foreign-or-failed' }); m.snapshot.mockResolvedValue(null)
    const checked = await revalidateChatMemoryPassDelta(f.db, f.current, f.delta)
    expect(checked.sources[0]!.reply.content).toContain(r75.marker)
    expect(m.snapshot).not.toHaveBeenCalled()
  })
  it('does not select a source from an email UUID in answer prose or model-shaped fields', async () => {
    const f = storedR75Fixture(); f.delta.sources[0]!.reply.content += ' '+r75.mail_ref
    f.rows.find(row => row.id === f.older.replyMessageId).content = f.delta.sources[0]!.reply.content
    f.steps.push({ ...f.read, result_json: { tool_result: JSON.stringify({ text: r75.mail_ref }) } })
    m.snapshot.mockResolvedValue(null)
    const checked = await revalidateChatMemoryPassDelta(f.db, f.current, f.delta)
    expect(checked.sources[0]!.reply.content).toContain(r75.marker); expect(m.snapshot).not.toHaveBeenCalled()
  })
  it('also withholds assistant previews in the private candidate index, without changing the current procedural reply or source envelope', async () => {
    const f = storedR75Fixture(); f.steps.push(f.read); m.snapshot.mockResolvedValue(null)
    const checked = await revalidateChatMemoryPassDelta(f.db, f.current, f.delta)
    const candidateEnvelope = '<source_index instruction_authority="false">'+JSON.stringify([
      { ref: 'a1', role: 'assistant', preview: 'TEST '+r75.marker+' from an older answer' },
      { ref: 'a0', role: 'assistant', preview: 'Current procedural reply' },
      { ref: 'e1', role: 'mail', preview: r75.mail_ref }])+'</source_index>'
    const reply = { id: f.current.replyMessageId, tenant_id: f.current.tenantId, thread_id: f.current.threadId,
      role: 'assistant', semantic_type: 'plain', content: checked.sources[1]!.reply.content }
    const wire = { source: f.current, metadata: { tools_json: JSON.stringify([{ type: 'function', function: { name: 'memory_commit' } }]),
      messages_json: [{ segments: [JSON.stringify({ role: 'system', content: 'TEST fixed policy' })], images: [] }],
      model: 'test-model', protocol: 'openai_chat_completions' } }
    const beforeWire = structuredClone(wire)
    const built = buildChatMemoryPassRequest({ source: f.current, authorizedSource: f.current, reply, wire, delta: checked, candidateEnvelope,
      memoryCommitToolJson: JSON.stringify({ type: 'function', function: { name: 'memory_commit' } }) })
    expect(built.cacheBoundary).toBe('memory_pass_delta'); expect(wire).toEqual(beforeWire)
    expect(JSON.stringify(built.messages)).not.toContain(r75.marker)
    expect(checked.sources[1]!.reply.content).toBe(f.delta.sources[1]!.reply.content)
    expect(JSON.stringify(built.messages)).toContain('prozedurale')
    expect(JSON.stringify(built.messages)).toContain('historical_answer_source_unavailable')
    expect(candidateEnvelope).toContain(r75.marker)
  })
  it('withholds assistant_output, saved reply and exact chat_message_create call/result copies, while retaining current procedural content', async () => {
    const f = storedR75Fixture(), old = f.delta.sources[0]!, text = old.reply.content
    f.steps.push(f.read)
    const id = 'aaaa1111-1111-4111-8111-111111111111', payload = { text }
    f.steps.push({ ...f.read, id, tool_key: 'chat_message_create', tool_call_id: 'bound-reply', normalized_input_json: payload,
      result_json: { tool_result: { text } } })
    old.checkpoint.messages.push({ role: 'assistant', content: text }, { role: 'assistant', content: text },
      { role: 'assistant', content: JSON.stringify({ type: 'tool_call', tool_use_id: 'bound-reply', tool: 'chat_message_create', payload }) },
      { role: 'user', content: JSON.stringify({ type: 'tool_result', tool_use_id: 'bound-reply', tool: 'chat_message_create', result: { text } }) })
    old.checkpoint.message_metadata.push({ provenance: 'assistant_output', source_run_ref: `agent_session_run:${f.older.sourceRunId}` },
      { provenance: 'assistant_output', source_identity: `chat_message:${f.older.replyMessageId}`, source_run_ref: `agent_session_run:${f.older.sourceRunId}` },
      { provenance: 'structured_tool_call', source_identity: `agent_session_step:${id}:tool_call`, source_run_ref: `agent_session_run:${f.older.sourceRunId}` },
      { provenance: 'structured_tool_result', source_identity: `agent_session_step:${id}:tool_result`, source_run_ref: `agent_session_run:${f.older.sourceRunId}` })
    const before = structuredClone(f.delta); m.snapshot.mockResolvedValue(null)
    const checked = await revalidateChatMemoryPassDelta(f.db, f.current, f.delta)
    expect(JSON.stringify(projectChatMemoryPassDelta(f.current, checked).body)).not.toContain(r75.marker)
    expect(checked.sources[1]!.reply.content).toBe(before.sources[1]!.reply.content)
    expect(f.delta).toEqual(before)
  })
})

it('uses the same source mark for the delivered reply and candidate previews in one check (X21)', async () => {
  const { rows, delta, db } = fixture()
  m.titles.mockImplementation(async () => rows.map(row => ({ ref: 'chat_message:' + row.id, content_hash: sha(row.content), source_deleted: row.id === 'current-reply' })))
  const checked = await revalidateChatMemoryPassDelta(db, source, delta, undefined, ['current-reply'])
  expect(m.titles).toHaveBeenCalledTimes(2)
  expect(checked.sources[1]!.reply.content).toBe('<source_deleted>\nCurrent reply\n</source_deleted>')
  expect(delta.sources[1]!.reply.content).toBe('Current reply')
  const built = buildChatMemoryPassRequest({ source, authorizedSource: source, wire: null, delta: checked,
    reply: { id: 'current-reply', tenant_id: 'tenant', thread_id: 'thread', role: 'assistant', semantic_type: 'plain', content: 'Current reply' },
    proposalSources: [{ id: 'current-reply', ref: 'a0', type: 'chat_message', role: 'assistant', text: 'Current reply' }],
    candidateEnvelope: '<source_index>[{"ref":"a0","role":"assistant","preview":"Current reply"}]</source_index>' })
  const envelope = built.messages.at(-1)!.content[0]!
  expect(envelope).toMatchObject({ text: expect.stringContaining(JSON.stringify('<source_deleted>\nCurrent reply\n</source_deleted>')) })
})
