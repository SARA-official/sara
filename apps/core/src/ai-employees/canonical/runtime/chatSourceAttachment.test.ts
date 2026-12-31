import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachAutoSourcesToChatPayload, chatReplyCitationContract, CHAT_REPLY_CITATION_CONTRACT, loadPriorChatCitations } from './chatSourceAttachment'
import { chatSourceOmissionMessageParams, projectChatSourceOmissionsToContent } from '../../../services/chat/chatSemanticMessages'

import * as history from '../../../db/repositories/agentSession'
import * as chatReadAccess from '../../../db/repositories/atomicUnitContext'
import * as sourceSnapshots from './readWorkingSummary'
import * as chatScope from '../tools/executor/shared'

afterEach(() => vi.restoreAllMocks())

const a = { title: 'Mail von Jörg', kind: 'email', entity_type: 'email_message', entity_id: 'm1' }
const b = { title: 'Weiteres Dokument', kind: 'document', entity_type: 'asset', entity_id: 'a2' }
const web = Array.from({ length: 7 }, (_, i) => ({ title: `Web ${i}`, url: `https://example.test/${i}`, source: null, tool: 'web_page_read' as const }))
const store = () => ({ currentTurnWorkspaceSources: [a, b], currentTurnWebSources: web }) as any

describe('only cited authorized Chat sources are attached', () => {
  it('keeps admitted sources and records unverified references without exposing hidden candidates', () => {
    const refs = store()
    refs.currentTurnWorkspaceSources.push({ entity_type: 'task', entity_id: 'private', title: 'TEST hidden task',
      evidence_ids: ['task:private'] })
    const result = attachAutoSourcesToChatPayload({ content: 'Summary.', sources: [
      { ref: 'asset:foreign' }, { ref: 'asset:a2' }, { ref: 'task:private' },
    ] }, refs, 'en')
    expect(result.sources).toEqual([expect.objectContaining({ title: b.title })])
    expect(result.source_omissions).toHaveLength(2)
    expect(JSON.stringify(result)).not.toMatch(/foreign|private|hidden task/)
  })

  it('keeps only the cited selection and canonical titles; leaves all read sources in the store', () => {
    const refs = store()
    const payload = { content: 'Die Antwort.', sources: [{ entity_id: 'm1', title: 'model prose' }] }
    const out = attachAutoSourcesToChatPayload(payload, refs)
    expect(out.sources).toEqual([expect.objectContaining(a)])
    expect(refs.currentTurnWorkspaceSources).toEqual([a, b])
    expect(payload.sources[0].title).toBe('model prose')
  })
  it('does not silently cap cited web sources to five or hide a search citation when a page was also read', () => {
    const refs = store()
    refs.currentTurnWebSources.push({ title: 'Search', url: 'https://example.test/search', source: null, tool: 'web_search' })
    const out = attachAutoSourcesToChatPayload({ sources: [...web.map(item => ({ url: item.url })), { url: 'https://example.test/search' }] }, refs)
    expect(out.sources).toHaveLength(8)
  })
  it('deduplicates repeated citations and rejects invented/ambiguous source identities', () => {
    const refs = store()
    refs.currentTurnWorkspaceSources.push({ ...b, title: a.title })
    const out = attachAutoSourcesToChatPayload({ sources: [
      { entity_id: 'm1' }, { entity_id: 'm1' }, { title: a.title }, { url: 'https://not-read.test/' },
    ] }, refs)
    expect(out.sources).toHaveLength(1)
    expect((out.sources as any[])[0].entity_id).toBe('m1')
  })
  it('does not call every read a citation when the answer cited none', () => {
    expect(attachAutoSourcesToChatPayload({ content: 'Hallo!' }, store())).toEqual({ content: 'Hallo!' })
    expect(attachAutoSourcesToChatPayload({ sources: [{ entity_id: 'unknown' }] }, store()))
      .toEqual({ source_omission_names: [expect.any(String)], source_omissions: [{ family: 'ordinal', reason: 'no_match', receipt_key: expect.stringMatching(/^[0-9a-f]{64}$/u) }] })
  })
})


it('resolves a cited canonical record ref against the full reference stored by the actual reader', () => {
  const source = { ...a, entity_id: 'email_message:11111111-1111-4111-8111-111111111111' }
  const refs = { currentTurnWorkspaceSources: [source, b], currentTurnWebSources: [] } as any
  const out = attachAutoSourcesToChatPayload({ sources: [{ ref: source.entity_id }] }, refs)
  expect(out.sources).toEqual([expect.objectContaining(source)])
  expect(refs.currentTurnWorkspaceSources).toHaveLength(2)
})


it('resolves an existing typed task/source-evidence reference without guessing another namespace', () => {
  const task = { title: 'Aufgabe', kind: 'task', entity_type: 'task', entity_id: 'task-row', evidence_ids: ['task-evidence'] }
  const refs = { currentTurnWorkspaceSources: [task], currentTurnWebSources: [] } as any
  for (const ref of ['task:task-row', 'task-evidence']) {
    expect(attachAutoSourcesToChatPayload({ sources: [{ ref }] }, refs).sources).toEqual([expect.objectContaining(task)])
  }
  expect(attachAutoSourcesToChatPayload({ sources: [{ ref: 'other:task-row' }] }, refs)).not.toHaveProperty('sources')
})

it('resolves the real model reference spelling to exact authorized identities despite edited titles', () => {
  const refs = store()
  const out = attachAutoSourcesToChatPayload({ sources: [
    { reference: 'm1', type: 'email', title: 'Model shortened the mail title' },
    { reference: 'a2', type: 'document', title: 'Another model label' },
  ] }, refs)
  expect(out.sources).toEqual([expect.objectContaining(a), expect.objectContaining(b)])
})

it('rejects foreign or conflicting explicit reference identities without falling back to a matching title', () => {
  expect(attachAutoSourcesToChatPayload({ sources: [
    { reference: 'not-authorized', title: a.title },
    { ref: 'm1', reference: 'a2', title: a.title },
  ] }, store())).not.toHaveProperty('sources')
  expect(attachAutoSourcesToChatPayload({ sources: [{ ref: 'm1', reference: 'm1' }] }, store()).sources)
    .toEqual([expect.objectContaining(a)])
})

describe('Citation fixtures', () => {
  const scope = { tenantId: 'owner-tenant', userId: 'owner', sessionId: 'session', threadId: 'thread', runId: 'T3', turnId: 'turn-T3' }
  const id = '11111111-1111-4111-8111-111111111111'
  const asset = `asset:${id}`

  it('T1 attaches all seven mails even when four were observed with different labels', () => {
    const mails = Array.from({ length: 7 }, (_, index) => {
      const id = `11111111-1111-4111-8111-11111111111${index}`
      return { title: `Mail subject ${index}`, kind: 'email_message', entity_type: 'email_message', entity_id: id }
    })
    const refs = store()
    refs.currentTurnWorkspaceSources = [...mails, ...mails.slice(0, 4).map(source => ({
      ...source, title: `Original · ${source.title}`, entity_id: 'email_message:' + source.entity_id,
    }))]
    const content = 'Die Nachrichten im Überblick.'
    const result = attachAutoSourcesToChatPayload({
      content, sources: mails.map(source => ({ ref: 'email_message:' + source.entity_id })),
    }, refs)
    expect(result.content).toBe(content)
    expect(result).not.toHaveProperty('source_omissions')
    expect(result.sources).toEqual(mails.map(source => expect.objectContaining({
      ...source, url: expect.stringContaining('/emails?message=' + source.entity_id),
    })))
  })

  it('T2 uses the issued read handle even when its old row version is stale for writes', () => {
    const currentScope = { ...scope, runId: 'T2', turnId: 'turn-T2' }
    const canonicalRef = `email_message:${id}`
    const binding = { tenantId: currentScope.tenantId, actorId: currentScope.userId,
      runId: currentScope.runId, turnId: currentScope.turnId, read: true, stale: true, canonical_ref: canonicalRef }
    const refs = store()
    refs.currentTurnWorkspaceSources.push({ ...a, entity_id: canonicalRef })
    refs.recordChangeReferences = new Map([['record_email_message_34', binding]])
    const content = 'Mein Vorschlag für die Antwort.'
    const payload = { content, sources: [{ ref: 'record_email_message_34' }] }
    const result = attachAutoSourcesToChatPayload(payload, refs, 'de', false, currentScope)
    expect(result.content).toBe(content)
    expect(result).not.toHaveProperty('source_omissions')
    expect(result.sources).toEqual([expect.objectContaining({ entity_id: canonicalRef })])
    expect(attachAutoSourcesToChatPayload(payload, refs, 'de', false, { ...currentScope, userId: 'another-owner' }))
      .not.toHaveProperty('sources')
    expect(binding.stale).toBe(true)
  })

  it('links a first-turn upload by UUID in turn three only while both message and asset are readable', async () => {
    const cutoff = new Date('2026-12-13T23:00:00+01:00')
    vi.spyOn(history, 'listRunningToolArtifactSourcesPage').mockResolvedValue({ rows: [], next: null })
    const upload = { id, title: 'Project summary', original_filename: 'summary.pdf', filename_snapshot: 'summary.pdf' }
    const query = { innerJoin: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(), execute: vi.fn().mockResolvedValue([upload]) }
    vi.spyOn(chatReadAccess, 'readableChatMemoryThreads').mockReturnValue(query as never)
    vi.spyOn(chatScope, 'isChatThreadTenantVisible').mockResolvedValue(false)
    const snapshots = vi.spyOn(sourceSnapshots, 'snapshotReadSummarySourceBatch')
      .mockResolvedValueOnce(new Map([[asset, { id }]])).mockResolvedValue(new Map([[asset, null]]))
    const refs = store()
    const reply = async () => {
      const payload = { content: 'Summary.', sources: [{ ref: id }] }
      const prior = await loadPriorChatCitations({} as never, payload, refs, scope, cutoff)
      return attachAutoSourcesToChatPayload(payload, refs, 'de', false, scope, prior)
    }
    const linked = await reply()
    expect(query.where).toHaveBeenCalledWith('thread.id', '=', scope.threadId)
    expect(query.where).toHaveBeenCalledWith('asset.tenant_id', '=', scope.tenantId)
    expect(query.where).toHaveBeenCalledWith('message.created_at', '<=', cutoff)
    expect(linked.sources).toEqual([expect.objectContaining({ title: upload.title, entity_id: asset,
      url: expect.stringContaining('/dam?asset=' + id) })])
    expect(linked.source_omissions).toBeUndefined()
    const denied = await reply()
    expect(denied.sources).toBeUndefined()
    expect(denied.content).not.toContain(upload.title)
    query.execute.mockResolvedValue([])
    snapshots.mockClear()
    const missing = await reply()
    expect(missing.source_omissions).toMatchObject([{ reason: 'no_match' }])
    expect(missing.source_omission_names).toHaveLength(1)
    expect(snapshots).not.toHaveBeenCalled()
  })

  it('T3 links a PDF read in the previous turn and withholds it after the same authority denies it', async () => {
    const cutoff = new Date('2026-12-07T16:12:48Z')
    const pdf = { ref: asset, original_filename: 'Project summary.pdf' }
    const priorStep = {
      id: 'pdf-read', run_id: 'T2', session_id: scope.sessionId, agent_id: 'agent', thread_id: scope.threadId,
      turn_id: 'turn-T2', user_message_id: 'request-T2', final_message_id: 'reply-T2', message_role: 'user',
      tool_key: 'workspace_read', created_at: cutoff, started_at: cutoff, step_index: 3,
      input_json: null, normalized_input_json: null, result_json: { tool_result: JSON.stringify({
        result: { records: [pdf], provenance: { source_refs: [asset] } },
      }) },
    }
    const pager = vi.spyOn(history, 'listRunningToolArtifactSourcesPage').mockResolvedValueOnce({
      rows: [], next: 'page-2',
    }).mockResolvedValue({ rows: [priorStep], next: null })
    const messages = { where: vi.fn().mockReturnThis(), select: vi.fn().mockReturnThis(),
      execute: vi.fn().mockResolvedValue([{ id: priorStep.final_message_id }]) }
    vi.spyOn(chatReadAccess, 'readableChatMemoryMessages').mockReturnValue(messages as never)
    vi.spyOn(chatScope, 'isChatThreadTenantVisible').mockResolvedValue(false)
    const snapshots = vi.spyOn(sourceSnapshots, 'snapshotReadSummarySourceBatch')
      .mockResolvedValueOnce(new Map([[asset, { id }]])).mockResolvedValue(new Map([[asset, null]]))
    const refs = store()
    const content = 'Hier ist der Entwurf.'
    const payload = { content, sources: [{ ref: asset, title: pdf.original_filename }] }
    const prior = await loadPriorChatCitations({} as never, payload, refs, scope, cutoff)
    const result = attachAutoSourcesToChatPayload(payload, refs, 'de', false, scope, prior)
    expect(pager).toHaveBeenNthCalledWith(2, expect.anything(), scope, [id], expect.anything(), 'history', { after: 'page-2' })
    expect(snapshots).toHaveBeenCalledWith(expect.anything(), scope, [asset])
    expect(result.content).toBe(content)
    expect(result).not.toHaveProperty('source_omissions')
    expect(result.sources).toEqual([expect.objectContaining({
      entity_id: asset, title: pdf.original_filename, url: expect.stringContaining('/dam?asset=' + id),
    })])

    const denied = await loadPriorChatCitations({} as never, payload, refs, scope, cutoff)
    const deniedReply = attachAutoSourcesToChatPayload(payload, refs, 'de', false, scope, denied)
    expect(deniedReply).not.toHaveProperty('sources')
    expect(deniedReply.source_omission_names).toEqual(['Dokument: Project summary.pdf'])

    const uploads = { innerJoin: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(), execute: vi.fn().mockResolvedValue([]) }
    vi.spyOn(chatReadAccess, 'readableChatMemoryThreads').mockReturnValue(uploads as never)
    messages.execute.mockResolvedValue([])
    snapshots.mockClear()
    const withheld = await loadPriorChatCitations({} as never, payload, refs, scope, cutoff)
    expect(withheld.sources).toEqual([])
    expect(snapshots).not.toHaveBeenCalled()
  })
})

describe('server-side source omission reasons', () => {
  it.each([
    { source: { ref: 'email_message:missing', title: 'Vertragsmail' }, family: 'email_message', reason: 'no_match', label: 'Mail: Vertragsmail' },
    { source: { ref: 'email_message:m1' }, family: 'email_message', reason: 'ambiguous', label: 'Mail: Mail von Jörg / Mail: Noch eine Quelle' },
    { source: { ref: 'task:missing', reference: 'asset:a2' }, family: 'task', reason: 'alias_conflict', label: '1 Aufgabe ohne Titel' },
  ])('records $reason and names the unlinked source', ({ source, family, reason, label }) => {
    const refs = store()
    refs.currentTurnWorkspaceSources.push({ ...a, entity_id: 'm2', title: 'Noch eine Quelle', evidence_ids: ['email_message:m1'] })
    const payload = { content: 'Hier ist die Antwort.', response_language: 'de', sources: [source, { ref: 'a2' }] }
    const result = attachAutoSourcesToChatPayload(payload, refs)
    expect(result.content).toBe('Hier ist die Antwort.')
    expect(result.source_omissions).toEqual([{ family, reason, receipt_key: expect.stringMatching(/^[0-9a-f]{64}$/u) }])
    expect(result.source_omission_names).toEqual([label])
    expect(result.sources).toEqual([expect.objectContaining(b)])
  })

  it('records repeated omissions with the same opaque key and counts each destination once', () => {
    const refs = ['T12', 'c36e2b61-29c8-4d38-9414-5c8e05d9b945', 'https://not-read.test/private', 'T12']
    const result = attachAutoSourcesToChatPayload({ content: 'Here is the answer.', response_language: 'en',
      sources: refs.map(ref => ({ ref })) }, store())
    expect(result.content).toBe('Here is the answer.')
    expect(result.source_omission_names).toEqual(['3 sources without a title'])
    expect(result.source_omissions).toEqual(['ordinal', 'uuid', 'url', 'ordinal'].map(family => ({
      family, reason: 'no_match', receipt_key: expect.stringMatching(/^[0-9a-f]{64}$/u),
    })))
    expect(result.source_omissions?.[0]?.receipt_key).toBe(result.source_omissions?.[3]?.receipt_key)
    expect(JSON.stringify(result.source_omissions)).not.toContain(refs[2])
    const params = chatSourceOmissionMessageParams(result.source_omissions!, result.source_omission_names)
    const stored = { count: 3, notice: null, names: ['3 sources without a title'] }
    expect(JSON.parse(String(params.source_omissions))).toEqual(stored)
    expect(projectChatSourceOmissionsToContent(stored, 'Here is the answer.', 'Here is the answer.')).toEqual(stored)
    expect(result).not.toHaveProperty('sources')
  })

  it('leaves a model-authored line in the reply and stamps no location for it', () => {
    const content = 'Here is the answer.\n\nOne source could not be linked.'
    const result = attachAutoSourcesToChatPayload({
      content, response_language: 'en', sources: [{ ref: 'unissued' }],
    }, store())
    expect(result.content).toBe(content)
    const params = chatSourceOmissionMessageParams(result.source_omissions!, result.source_omission_names)
    expect(JSON.parse(String(params.source_omissions))).toEqual({ count: 1, notice: null, names: [expect.any(String)] })
  })
})

describe('canonical test task source grouping', () => {
  it('does not publish test-task cards but retains them in the read store and keeps real smoke work', () => {
    const refs = store()
    const qa = { title: 'Ver. D smoke: summarize latest emails', entity_type: 'task', entity_id: 'qa' }
    const actual = { title: 'Smoke detector installation', entity_type: 'task', entity_id: 'actual' }
    refs.currentTurnWorkspaceSources.push(qa, actual)
    const out = attachAutoSourcesToChatPayload({ sources: [{ entity_id: 'qa' }, { entity_id: 'actual' }] }, refs)
    expect(out.sources).toEqual([expect.objectContaining(actual)])
    expect(refs.currentTurnWorkspaceSources).toContain(qa)
  })
})


describe('current-run configuration citation, never a fabricated provider read', () => {
  const runId = 'b51c0f39-124d-4e95-bf47-bed54298f38b'
  it('makes the actual unavailable runtime citable only when selected by the writer', () => {
    const refs = store()
    const tail = chatReplyCitationContract(refs, runId, false)
    expect(tail).toContain(`agent_session_run:${runId}`)
    const payload = { content: 'Diese Aktion ist für sevDesk nicht freigegeben.',
      sources: [{ ref: `agent_session_run:${runId}` }] }
    expect(attachAutoSourcesToChatPayload(payload, refs).sources).toEqual([
      expect.objectContaining({ title: 'Freigaben dieses Gesprächs', tool: 'runtime_context',
        entity_id: runId, url: '/connectors' }),
    ])
    expect(attachAutoSourcesToChatPayload({ content: 'Hallo!' }, refs)).toEqual({ content: 'Hallo!' })
    chatReplyCitationContract(refs, runId, false)
    expect(refs.currentTurnWorkspaceSources.filter((source: any) => source.tool === 'runtime_context')).toHaveLength(1)
  })
  it('does not mint a source from unknown readiness, a different run, or a model-authored identifier', () => {
    const refs = store()
    expect(chatReplyCitationContract(refs, runId, undefined)).toBe(CHAT_REPLY_CITATION_CONTRACT)
    expect(chatReplyCitationContract(refs, 'fake', false)).toBe(CHAT_REPLY_CITATION_CONTRACT)
    expect(chatReplyCitationContract(refs, runId, true)).toBe(CHAT_REPLY_CITATION_CONTRACT)
    expect(refs.currentTurnWorkspaceSources).toEqual([a, b])
    chatReplyCitationContract(refs, runId, false)
    expect(attachAutoSourcesToChatPayload({ sources: [{ ref: 'agent_session_run:unobserved' }] }, refs))
      .toEqual({ source_omission_names: [expect.any(String)], source_omissions: [{ family: 'agent_session_run', reason: 'no_match', receipt_key: expect.stringMatching(/^[0-9a-f]{64}$/u) }] })
  })
})


it('keeps the connection table once per run when the same run is rendered again', () => {
  const refs = store()
  const runId = 'b51c0f39-124d-4e95-bf47-bed54298f38b'
  const connections = [
    { id: 'sevdesk', display_name: 'sevDesk', write_access: { enabled: false, revision: 3 } },
    { id: 'pipedrive', display_name: 'Pipedrive', write_access: { enabled: true, revision: 1 } },
  ]
  const first = chatReplyCitationContract(refs, runId, false, connections)
  const second = chatReplyCitationContract(refs, runId, false, connections)
  expect(first.split('"type":"runtime_configuration"')).toHaveLength(2)
  expect(second).toBe(CHAT_REPLY_CITATION_CONTRACT)
  expect(second).not.toContain('"type":"runtime_configuration"')
  expect(refs.currentTurnWorkspaceSources.filter((source: any) =>
    source.tool === 'runtime_context' && source.entity_id === runId)).toHaveLength(1)
  expect(chatReplyCitationContract(store(), 'c51c0f39-124d-4e95-bf47-bed54298f38b', false, connections))
    .toContain('"type":"runtime_configuration"')
})

it('cites a specifically disabled connection even if another connection enables the runtime', () => {
  const refs = store()
  const runId = 'b51c0f39-124d-4e95-bf47-bed54298f38b'
  const tail = chatReplyCitationContract(refs, runId, true, [
    { id: 'sevdesk', display_name: 'sevDesk', write_access: { enabled: false, revision: 3 } },
    { id: 'pipedrive', display_name: 'Pipedrive', write_access: { enabled: true, revision: 1 } },
    { id: 'unknown', display_name: 'Unbekannt', write_access: null },
  ])
  expect(tail).toContain('"connection_name":"sevDesk","write_access_enabled":false,"write_access_revision":3')
  expect(tail).toContain('"connection_name":"Pipedrive","write_access_enabled":true,"write_access_revision":1')
  expect(tail).toContain('"connection_name":"Unbekannt","write_access_enabled":null,"write_access_revision":null')
  expect(tail).toContain('unavailable runtime readiness alone does not prove that any switch is off')
  expect(attachAutoSourcesToChatPayload({ sources: [{ ref: `agent_session_run:${runId}` }] }, refs).sources)
    .toHaveLength(1)
})
