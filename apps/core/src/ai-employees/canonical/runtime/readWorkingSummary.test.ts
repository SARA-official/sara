import { buildModelGuidedChatToolIntentResolution } from '../../../toolbroker/harness/ChatToolIntentResolver'
import { buildAssetTextReadCapability } from '../../../toolbroker/capabilities/InternalCapabilityCards'
import { exposedToolSchemas } from '../tools/schemas'
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { projectCurrentReadMetadataMessages, READ_WORKING_SUMMARY_SCHEMA } from './readWorkingSummary'
const auth = vi.hoisted(() => ({ access: vi.fn(async () => ({})), filter: vi.fn((_table: string, _access: any) => true as any) }))
const emailBacking = vi.hoisted(() => ({ read: vi.fn(), disclosure: vi.fn() }))
const documentMailbox = vi.hoisted(() => ({access: vi.fn()}))
vi.mock('../../../services/prepared-metadata/PreparedObjectReadService', async () => ({
  ...await vi.importActual('../../../services/prepared-metadata/PreparedObjectReadService'),
  resolvePreparedObjectMailboxAccess: documentMailbox.access,
}))
const historical = vi.hoisted(() => ({disclosure: vi.fn(), batch: vi.fn()}))
vi.mock('../../../services/KnowledgeRetrievalService', () => ({KnowledgeRetrievalService: class {
  readHistoricalRecordDisclosureSnapshot = historical.disclosure
  async readHistoricalRecordDisclosureSnapshots(input: {tenantId: string; userId: string; recordIds: string[]}) {
    const batch = historical.batch(input)
    if (batch instanceof Map) return batch
    const entries = await Promise.all(input.recordIds.map(async recordId => {
      const value = await historical.disclosure({tenantId: input.tenantId, userId: input.userId, recordId})
      return value ? [[value.record_ref, value] as const] : []
    }))
    return new Map(entries.flat())
  }
}}))
vi.mock('../../../services/retrieval/EmailRetrievalGatewayService', () => ({ EmailRetrievalGatewayService: class { readMessageEvidenceBacking = emailBacking.read; readMessageDetailDisclosureSnapshot = emailBacking.disclosure } }))
const gateway = vi.hoisted(() => ({ profile: vi.fn(), settings: vi.fn(), generate: vi.fn() }))
vi.mock('../../../ai-runtime/RuntimeProfileResolverFacade', () => ({ resolveRuntimeProfile: gateway.profile }))
vi.mock('../../../services/TenantEffectiveAISettingsResolver', () => ({ TenantEffectiveAISettingsResolver: class { static forDatabase() { return new this() } resolveAIRuntimeSettings = gateway.settings } }))
vi.mock('../../../ai-runtime/gateway/AIModelGateway', () => ({ AIModelGateway: class { generate = gateway.generate } }))
vi.mock('../../../ai-runtime/messages', () => ({ fromCanonicalAgentMessages: (value: unknown) => ({ value }) }))
vi.mock('../tools/executor/sourceDetailTools', () => ({ resolveAssetAccess: auth.access, assetAccessFilter: auth.filter }))
const atomic = vi.hoisted(() => ({ subject: vi.fn(), subjects: vi.fn(), mailAccess: vi.fn(), source: vi.fn(async (_input?: any): Promise<any> => null) }))
vi.mock('../../../services/atomic-units/AtomicContextService', async () => ({
  ...await vi.importActual('../../../services/atomic-units/AtomicContextService'),
  createAtomicContextSourceDisclosureSnapshotReader: () => atomic.source,
  KyselyAtomicContextRepository: class { resolveReadableSubject = atomic.subject; resolveReadableSubjects = atomic.subjects; readActorEmailSourceAccess = atomic.mailAccess },
  isAtomicContextMailScopedObjectType: (type: string) => ['email_message', 'email_thread', 'email_attachment', 'asset', 'asset_version'].includes(type),
  emailSourceKey: (ref: any) => `${ref.objectType}:${ref.objectId.toLowerCase()}`,
}))
import {
  readSummaryProofReuseForTurn, applyReadReference, applyReadSummary, parseMainReadNotes, takeMainReadNotes, validateMainReadNoteBatch, hasReadBody, issuedReadReferences, parseReadSummaryOutput, prepareReadSummaryProof,
  snapshotReadSummarySource, snapshotReadSummarySourceBatch, readSummaryHash, validateReadSummaryProofsDetailed, projectReadSummaryValidation, readSummaryLeaves, readSummaryMarker, readSummaryOutputExpectation, rewriteReadSummaryMessages, validateReadSummaryProofs,
  assertReadSummaryChatAuthority, compactReadBodyFields, generateReadWorkingNotes, type ReadSummaryProof,
} from './readWorkingSummary'

const asset = '11111111-1111-4111-8111-111111111111', version = '22222222-2222-4222-8222-222222222222'
const other = '33333333-3333-4333-8333-333333333333', stepId = '44444444-4444-4444-8444-444444444444'
const scope = { tenantId: 'tenant-a', userId: 'actor-a', threadId: 'thread-a', sessionId: 'session-a' }
const request = { domain: 'document', read_mode: 'detail', record_ref: `asset:${asset}` }
const original = { broker_run_id: 'broker-a', result: { status: 'partial', records: [{ ref: `asset:${asset}`, asset_version_id: version,
  text_exact: 'A complete original page body.', text_excerpt: 'A complete original page body.', access: { offset: 12000, end: 24000, unit: 'characters', has_more: true, next_cursor: 'exact.signed.cursor' },
  media: [{ type: 'image', asset_id: asset }], new_source_metadata: { future: 'retained' } }],
  provenance: { source_refs: [`asset:${asset}`, `asset_version:${version}`] },
  read_adapter_meta: { coverage: { has_more: true, returned_count: 1 }, continuation: { supported: true, token: 'exact.signed.cursor' } } } }
const childId = 'native-outer/read/0'
function carrier() {
  return [{ role: 'user' as const, content: JSON.stringify({ type: 'tool_results', tool_results: [{ tool_use_id: 'native-outer', tool: 'workspace_read',
    payload: { reads: [request, { domain: 'email', read_mode: 'search' }] }, status: 'error', result: JSON.stringify({ reads: [
      { read_id: childId, index: 0, payload: request, status: 'success', result: JSON.stringify(original), diagnostic: 'native child coverage' },
      { read_id: 'native-outer/read/1', index: 1, payload: { domain: 'email' }, status: 'error', result: { error: { code: 'REFUSED' } }, diagnostic: 'keep error' },
    ] }) }] }) }]
}
function fakeDb(step: any, assetRow: any) {
  const queries: Array<{ table: string; predicates: unknown[][] }> = []
  const db: any = { isTransaction: true, queries, with: () => db, executeQuery: async (query: any) => ({ rows: query.fixtureRows() }), selectFrom(table: string) {
    const predicates: unknown[][] = []; queries.push({ table, predicates })
    const chain: any = { clearOrderBy: () => chain, clearLimit: () => chain, clearOffset: () => chain, limit: () => chain, orderBy: () => chain, select: () => chain, innerJoin: () => chain, leftJoin: () => chain,
      where: (...args: unknown[]) => { predicates.push(args); return chain }, whereRef: () => chain,
      $if: (yes: boolean, fn: (value: any) => any) => yes ? fn(chain) : chain,
      union: () => chain,
      compile: () => ({ sql: '', parameters: [], fixtureRows: () => table === 'read_summary_asset_candidates as a' && assetRow ? [assetRow] : [] }),
      executeTakeFirst: async () => table === 'agent_session_step' ? step : table === 'assets as a' ? assetRow : null,
      execute: async () => table === 'assets as a' && assetRow ? [assetRow] : [] }
    return chain
  } }
  return db
}
const persisted = () => ({ id: stepId, run_id: 'run-a', tool_call_id: childId, tool_key: 'workspace_read',
  input_json: request, normalized_input_json: request, result_json: { tool_result: JSON.stringify(original) }, created_at: new Date('2026-10-17T10:00:00Z') })
const snapshot = () => ({ id: asset, version_id: version, current_version: 1, version_number: 1, checksum: 'checksum', content_hash: 'body-hash' })

function assetResolution(allowed = true, capabilityVersion = '1.0.0') {
  const card = buildAssetTextReadCapability()
  return buildModelGuidedChatToolIntentResolution({
    tenantId: scope.tenantId, userId: scope.userId, chatThreadId: scope.threadId, sourceMessageId: 'message',
    userText: '', selectedToolHints: [], availableNativeToolNames: [card.tool],
    modelManifest: { capabilities: [{
      ...card, version: capabilityVersion, provider: 'sara', entities: ['asset'], rollout: { execution_allowed: allowed },
      invocation: { tool: card.tool, capability_id: card.id, capability_version: capabilityVersion, modes: card.modes },
    }] },
  })
}

describe('asset text reread contract', () => {
  const leaf = readSummaryLeaves(carrier())[0]!
  const issued = { capability_id: 'sara.asset.text.read', capability_version: '1.0.0', entity: 'asset',
    mode: 'read', asset_id: asset, asset_version_id: version, max_chars: 5000 }
  function reread(input: Record<string, unknown>, resolution = assetResolution()) {
    const proof: ReadSummaryProof = { id: 'proof', scope, step_id: stepId, run_id: 'run-a', tool_call_id: childId,
      tool: 'connected_system_read', request: input, original_hash: readSummaryHash(original), sources: [
        { ref: `asset:${asset}`, snapshot: { ...snapshot(), version_id: other } },
        { ref: `asset_version:${version}`, snapshot: snapshot() },
      ] }
    return (applyReadSummary(leaf, proof, [], undefined, resolution) as any).result.working_summary.reread
  }
  it.each(['bounded', 'sufficient', 'exhaustive'])('keeps %s coverage, page and the old exact pin', coverage_goal => {
    const input = { ...issued, coverage_goal, page: 'next' }
    const result = reread(input)
    expect(result.request).toEqual(input)
    expect(result.source_reads).toEqual([{ tool: 'connected_system_read', request: input }])
    expect(exposedToolSchemas.connected_system_read.parse(result.source_reads[0].request)).toMatchObject(input)
  })
  it('does not expose a server cursor as a model argument', () => {
    const input = { ...issued, coverage_goal: 'exhaustive', asset_text_cursor: 'signed.cursor' }
    const result = reread(input)
    expect(result.request).toEqual(input)
    expect(result.source_reads[0].request).toEqual({ ...issued, coverage_goal: 'exhaustive', page: 'next' })
  })
  it('does not invent a denied binding', () => {
    expect(reread(issued, assetResolution(false)).source_reads).toEqual([])
  })
  it('rejects a wrong manifest or issued version', () => {
    expect(reread(issued, assetResolution(true, '9.0.0')).source_reads).toEqual([])
    expect(reread({ ...issued, capability_version: '9.0.0' }).source_reads).toEqual([])
  })
  it('does not choose between ambiguous bindings', () => {
    const resolution = assetResolution()
    resolution.capability_refs.push(...resolution.capability_refs)
    expect(reread(issued, resolution).source_reads).toEqual([])
  })
})

describe('model-written read notes at the existing checkpoint', () => {
  it('preserves the retained canonical transcript-page shape outside its two complete body fields', () => {
    // Canonical asset page keys verified in the retained 13-page recording fixture; no real content copied.
    const page = { source_policy: { no_ai_usage: false }, content_policy: { allowed: true },
      access: { purpose: 'read', max_chars: 12000, full_text_char_count: 51606, range_start: 0, range_end: 12000,
        returned_char_count: 12000, has_more: true, next_cursor: 'issued-exact-token', content_hash: 'original-hash',
        source_segments: [{ index: 0, kind: 'transcript', char_start: 0, char_end: 12000 }] },
      asset: { id: asset, original_filename: 'recording.m4a' }, version: { id: version },
      evidence: [{ asset_id: asset, asset_version_id: version, source_field: 'text_exact', char_count: 12000 }],
      text_excerpt: 'full original page', text_exact: 'full original page' }
    const compacted = compactReadBodyFields(page) as typeof page
    const { text_excerpt: _excerpt, text_exact: _exact, ...metadata } = compacted
    const { text_excerpt: _oldExcerpt, text_exact: _oldExact, ...originalMetadata } = page
    expect(metadata).toEqual(originalMetadata)
    expect(compacted.text_exact).toMatchObject({ compacted: true })
    expect(compacted.text_excerpt).toMatchObject({ compacted: true })
    expect(page.text_exact).toBe('full original page')
  })

  it('uses the current generative chat profile and workspace MAIN fallback through the accounted gateway', async () => {
    const profile = { profileId: 'configured-chat', maxTokens: 8192 }
    gateway.profile.mockResolvedValue(profile)
    gateway.settings.mockResolvedValue({ fallbackModel: 'workspace-configured-fallback' })
    gateway.generate.mockResolvedValue({ stop_reason: 'final', final_message: {}, final_text: JSON.stringify({ reads: [
      { id: childId, hash: 'hash', sources: [{ source_ref: `asset:${asset}`, notes: 'Source-specific evidence.' }] },
    ] }) })
    const beforeEgress = vi.fn(async () => {})
    const proof = { tool_call_id: childId, original_hash: 'hash', request, sources: [{ ref: `asset:${asset}` }] } as ReadSummaryProof
    expect(await generateReadWorkingNotes({ db: {} as never, scope, runId: 'run-a', agentId: 'agent-a',
      requestContext: [{ role: 'user', content: 'Full question' }], priorState: { transcript: 'Complete prior state' },
      reads: [{ proof, result: original }], beforeEgress })).not.toBeNull()
    expect(beforeEgress).toHaveBeenCalledOnce()
    expect(gateway.generate.mock.calls[0]![0].recheckSource).toBe(beforeEgress)
    expect(gateway.generate).toHaveBeenCalledWith(expect.objectContaining({ workload: 'chat.utility', resolved_profile: profile,
      fallback_model: 'workspace-configured-fallback', runtime_context: expect.objectContaining({ tenant_id: scope.tenantId,
        user_id: scope.userId, run_id: 'run-a', thread_id: scope.threadId, metadata: expect.objectContaining({ utility: 'read_working_summary' }) }) }))
    expect(JSON.stringify(gateway.generate.mock.calls[0]![0].messages)).toContain('Full question')
    expect(JSON.stringify(gateway.generate.mock.calls[0]![0].messages)).toContain('A complete original page body.')
    expect(profile.maxTokens).toBe(8192)
    const outputFailure = vi.fn()
    gateway.generate.mockResolvedValueOnce({ stop_reason: 'final', final_message: {}, final_text: JSON.stringify({ reads: [{ id: childId, hash: 'hash', sources: [{ source_ref: `asset:${asset}`, notes: `Unissued identifier ${other}` }] }] }) })
    expect(await generateReadWorkingNotes({ db: {} as never, scope, runId: 'run-a', requestContext: [], priorState: {}, reads: [{ proof, result: original }], beforeEgress, onInvalidOutput: outputFailure })).toBeNull()
    expect(outputFailure).toHaveBeenLastCalledWith('unissued_note_identifier')
    gateway.generate.mockResolvedValueOnce({ stop_reason: 'length', final_message: {}, final_text: '{}' })
    expect(await generateReadWorkingNotes({ db: {} as never, scope, runId: 'run-a', requestContext: [], priorState: {}, reads: [{ proof, result: original }], beforeEgress })).toBeNull()
  })
  it('binds a real flattened native batch child to its durable result and canonical actor scope', async () => {
    const db = fakeDb(persisted(), snapshot()), leaf = readSummaryLeaves(carrier())[0]!
    const proof = await prepareReadSummaryProof(db as never, scope, 'run-a', leaf)
    expect(proof).toMatchObject({ step_id: stepId, tool_call_id: childId, scope })
    expect(db.queries[0]?.predicates).toContainEqual(['tool_call_id', '=', childId])
    expect(db.queries[0]?.predicates).toContainEqual(['run_id', '=', 'run-a'])
    expect(db.queries[0]?.predicates).toContainEqual(['tenant_id', '=', scope.tenantId])
    expect(db.queries.find(query => query.table === 'assets as a')?.predicates).toContainEqual(['a.no_ai_usage', '=', false])
    expect(auth.access).toHaveBeenCalledWith(expect.objectContaining({ input: expect.objectContaining({ userId: scope.userId, runtime: { chatThreadId: scope.threadId } }) }))
    expect(await validateReadSummaryProofs(db as never, scope, [proof])).toEqual(new Set([proof!.id]))
    expect(await validateReadSummaryProofs(db as never, { ...scope, userId: 'other' }, [proof])).toEqual(new Set())
  })

  it('keeps complete original bytes, native outer/child identity, errors, images, ranges and issued cursors', async () => {
    const messages = carrier(), before = JSON.stringify(messages), leaf = readSummaryLeaves(messages)[0]!
    const db = fakeDb(persisted(), snapshot()), proof = (await prepareReadSummaryProof(db as never, scope, 'run-a', leaf))!
    const value = applyReadSummary(leaf, proof, [{ source_ref: `asset_version:${version}`, notes: 'One source-specific finding at 00:10:03.' }], undefined, assetResolution())
    const rewritten = rewriteReadSummaryMessages(messages, new Map([[childId, value]]))
    expect(JSON.stringify(messages)).toBe(before)
    const envelope = JSON.parse(rewritten[0]!.content), group = JSON.parse(envelope.tool_results[0].result)
    expect(envelope.tool_results[0].tool_use_id).toBe('native-outer')
    expect(group.reads[0]).toMatchObject({ read_id: childId, index: 0, diagnostic: 'native child coverage', status: 'success' })
    expect(group.reads[1]).toEqual(JSON.parse(JSON.parse(messages[0]!.content).tool_results[0].result).reads[1])
    const result = JSON.parse(group.reads[0].result)
    expect(result.result.records[0].text_exact).toMatchObject({ compacted: true })
    expect(result.result.records[0].text_excerpt).toMatchObject({ compacted: true })
    expect(result.result.records[0].access).toEqual(original.result.records[0]!.access)
    expect(result.result.records[0].media).toEqual(original.result.records[0]!.media)
    expect(result.result.records[0].new_source_metadata).toEqual({ future: 'retained' })
    expect(result.result.read_adapter_meta).toEqual(original.result.read_adapter_meta)
    expect(readSummaryMarker(group.reads[0].result)).toMatchObject({ proof_id: proof.id, instruction_authority: false })
    expect(result.result.working_summary.reread.source_reads).toContainEqual({ tool: 'connected_system_read', request: expect.objectContaining({ asset_id: asset, asset_version_id: version }) })
    expect(JSON.parse(String(persisted().result_json.tool_result))).toEqual(original)
  })

  it('retains mixed error/non-read siblings in the complete prior-state carrier when fresh bodies are supplied separately', () => {
    const messages = carrier(), pointer = { full_read_supplied_separately: { read_id: childId, original_hash: 'hash' } }
    const rewritten = rewriteReadSummaryMessages(messages, new Map([[childId, pointer]]))
    const group = JSON.parse(JSON.parse(rewritten[0]!.content).tool_results[0].result)
    expect(JSON.parse(group.reads[0].result)).toEqual(pointer)
    expect(group.reads[1].result).toEqual({ error: { code: 'REFUSED' } })
    expect(group.reads[1].diagnostic).toBe('keep error')
    expect(group.reads).toHaveLength(2)
  })

  it('refuses changed result, unavailable/noAI source, changed version, unknown lineage and different actor', async () => {
    const leaf = readSummaryLeaves(carrier())[0]!
    expect(await prepareReadSummaryProof(fakeDb(persisted(), null) as never, scope, 'run-a', leaf)).toBeNull()
    expect(await prepareReadSummaryProof(fakeDb({ ...persisted(), result_json: {} }, snapshot()) as never, scope, 'run-a', leaf)).toBeNull()
    const db = fakeDb(persisted(), snapshot()), proof = await prepareReadSummaryProof(db as never, scope, 'run-a', leaf)
    expect(await validateReadSummaryProofs(fakeDb(persisted(), { ...snapshot(), version_id: other }) as never, scope, [proof])).toEqual(new Set())
    expect(issuedReadReferences({ result: { records: [{ ref: 'unknown:opaque' }] } })).toBeNull()
    expect(await validateReadSummaryProofs({ selectFrom: () => { throw Error('metadata unavailable') } } as never, scope, [proof])).toEqual(new Set())
  })

  it('matches canonical subject readability while keeping every actual atomic lineage source admission/version strict', async () => {
    const unit = { id: asset, subject_object_ref_id: version, primary_scope_object_ref_id: other, canonical_meaning_hash: 'unit-hash' }
    const lineage = [{ object_ref_id: other, source_version: '3', source_hash: 'mail-source-hash' }]
    const subject = (objectRefId: string) => ({ ref: { objectRefId, objectType: objectRefId === version ? 'email_thread' : 'email_message', objectId: objectRefId },
      sourceVersion: objectRefId === version ? '5' : '3', sourceHash: 'mail-source-hash', updatedAt: new Date('2026-10-17T09:00:00Z') })
    atomic.subjects.mockImplementation(async ({ objectRefIds }) => new Map(objectRefIds.map((id: string) => [id, subject(id)])))
    atomic.subject.mockImplementation(async ({ objectRefId }) => subject(objectRefId))
    atomic.mailAccess.mockImplementation(async ({ refs }) => ({ readable: new Set(refs.map((ref: any) => `${ref.objectType}:${ref.objectId}`)) }))
    // Active unit: its excluded thread is classification only; evidence AND derivation are admitted email v3.
    atomic.source.mockImplementation(async ({ objectRefId }) => objectRefId === other ? { object_ref_id: other,
      source_version: '3', source_hash: 'mail-source-hash', policy_revision: 'admitted-rule', policy_hash: 'policy-hash' } : null)
    const db: any = { isTransaction: true, selectFrom: (table: string) => { const q: any = { select: () => q, where: () => q, orderBy: () => q, clearOrderBy: () => q, clearLimit: () => q, clearOffset: () => q, limit: () => q,
      executeTakeFirst: async () => unit, execute: async () => table === 'atomic_unit_head'
        ? [{ id: stepId, head_version: 1, current_unit_id: asset, current_assessment_id: null, exposure_state: 'active' }]
        : lineage }; return q } }
    atomic.mailAccess.mockClear()
    expect(await snapshotReadSummarySource(db, scope, `atomic_unit:${asset}`)).not.toBeNull()
    expect(atomic.mailAccess).toHaveBeenCalledTimes(1)
    expect(atomic.mailAccess).toHaveBeenCalledWith({ tenantId: scope.tenantId, userId: scope.userId, refs: [subject(version).ref, subject(other).ref].map(({ objectType, objectId }) => ({ objectType, objectId })) })
    expect(atomic.source.mock.calls.every(([input]) => input.objectRefId === other)).toBe(true)
    // A scope/subject that ALSO becomes evidence is still strictly checked; it cannot inherit the weaker role.
    lineage.push({ object_ref_id: version, source_version: '5', source_hash: 'mail-source-hash' })
    expect(await snapshotReadSummarySource(db, scope, `atomic_unit:${asset}`)).toBeNull()
    lineage.pop()
    atomic.source.mockResolvedValueOnce(null)
    expect(await snapshotReadSummarySource(db, scope, `atomic_unit:${asset}`)).toBeNull()
    atomic.source.mockResolvedValueOnce({ source_version: '4', source_hash: 'mail-source-hash' })
    expect(await snapshotReadSummarySource(db, scope, `atomic_unit:${asset}`)).toBeNull()
    atomic.source.mockResolvedValueOnce({ source_version: '3', source_hash: 'changed-hash' })
    expect(await snapshotReadSummarySource(db, scope, `atomic_unit:${asset}`)).toBeNull()
    atomic.subjects.mockResolvedValueOnce(new Map()) // canonical noAI/deleted/visibility denial
    expect(await snapshotReadSummarySource(db, scope, `atomic_unit:${asset}`)).toBeNull()
    atomic.mailAccess.mockResolvedValueOnce({ readable: new Set() }) // canonical actor/mailbox denial
    expect(await snapshotReadSummarySource(db, scope, `atomic_unit:${asset}`)).toBeNull()
    atomic.source.mockReset().mockResolvedValue(null)
  })

  it('derives raw-email proof authority only from the exact verified durable email request, preserving strict knowledge lineage', async () => {
    const body = 'Issued email body.', contentHash = createHash('sha256').update(body).digest('hex')
    const raw = { result: { records: [{ ref: `email_message:${asset}`, body_preview: body, body_truncated: false, body_chars: body.length, attachments: [] }] } }
    const leaf = { ...readSummaryLeaves(carrier())[0]!, request: { domain: 'email', read_mode: 'detail', record_ref: `email_message:${asset}` }, original: JSON.stringify(raw) }
    const row = { ...persisted(), input_json: leaf.request, normalized_input_json: leaf.request, result_json: { tool_result: leaf.original } }
    const db: any = fakeDb(row, null), base = db.selectFrom
    db.selectFrom = (table: string) => table === 'object_ref' ? (() => { const q: any = { modifyEnd: () => q, select: () => q, where: () => q,
      execute: async () => [{ id: other, object_type: 'email_message', object_id: asset, updated_at: new Date('2026-10-17T09:00:00Z') }],
      executeTakeFirst: async () => ({ id: other, updated_at: new Date('2026-10-17T09:00:00Z') }) }; return q })() : base.call(db, table)
    emailBacking.read.mockResolvedValue({ bytes: new TextEncoder().encode(body), revision: 'content-v1', contentHash, sourceScope: 'exact-current-mailbox-source' })
    const proof = await prepareReadSummaryProof(db, scope, 'run-a', leaf)
    expect(proof).toMatchObject({ authority: 'explicit_email_read', sources: [{ ref: `email_message:${asset}`, snapshot: { content_hash: contentHash } }] })
    expect(JSON.stringify(proof)).not.toContain('bytes')
    emailBacking.read.mockResolvedValueOnce({bytes: new TextEncoder().encode('Changed email body.'), revision: 'content-v2',
      contentHash: createHash('sha256').update('Changed email body.').digest('hex'), sourceScope: 'exact-current-mailbox-source'})
    expect(await prepareReadSummaryProof(db, scope, 'run-a', leaf)).toBeNull()
    // Registration/ingestion timestamps may move while the issued full body remains unchanged.
    const registeredSelect = db.selectFrom
    db.selectFrom = (table: string) => {
      const query = registeredSelect.call(db, table)
      if (table === 'object_ref') query.executeTakeFirst = async () => ({id: other, updated_at: new Date('2026-10-17T11:00:00Z')})
      return query
    }
    expect(await prepareReadSummaryProof(db, scope, 'run-a', leaf)).not.toBeNull()
    const unboundedPreview = {...raw, result: {records: [{ref: `email_message:${asset}`, body_preview: body}]}}
    const unknownLeaf = {...leaf, original: JSON.stringify(unboundedPreview)}
    row.result_json = {tool_result: unknownLeaf.original}
    expect(await prepareReadSummaryProof(db, scope, 'run-a', unknownLeaf)).toBeNull()
    row.result_json = {tool_result: leaf.original}
    expect(await validateReadSummaryProofs(db, scope, [proof])).toEqual(new Set([proof!.id]))
    const reuse = readSummaryProofReuseForTurn(scope, 'turn-email', 'message-email')!
    emailBacking.read.mockClear()
    for (let i = 0; i < 2; i++) expect(await validateReadSummaryProofs(db, scope, [proof], undefined, reuse)).toEqual(new Set([proof!.id]))
    expect(emailBacking.read).toHaveBeenCalledTimes(2) // nonasset backing is never granted from reuse
    expect(reuse.entries.size).toBe(0)
    const { id: _id, ...tampered } = { ...proof!, authority: 'semantic_source' as const }
    expect(await validateReadSummaryProofs(db, scope, [{ ...tampered, id: readSummaryHash(tampered) }])).toEqual(new Set())
    const knowledge = { ...leaf, request: { ...leaf.request, domain: 'knowledge' } }
    row.normalized_input_json = knowledge.request
    emailBacking.read.mockClear()
    expect(await prepareReadSummaryProof(db, scope, 'run-a', knowledge)).toBeNull()
    expect(emailBacking.read).not.toHaveBeenCalled()
    row.normalized_input_json = leaf.request
    emailBacking.read.mockResolvedValue(null)
    expect(await prepareReadSummaryProof(db, scope, 'run-a', leaf)).toBeNull()
    expect(await validateReadSummaryProofs(db, scope, [proof])).toEqual(new Set())
    expect(issuedReadReferences({ result: { records: [{ ref: `email_attachment:${asset}` }] } })).toEqual([`email_attachment:${asset}`])
    const attachment = { ...leaf, original: JSON.stringify({ result: { records: [{ ref: `email_attachment:${asset}`, body_preview: 'Attachment label body.' }] } }) }
    row.result_json = { tool_result: attachment.original }
    emailBacking.read.mockClear()
    expect(await prepareReadSummaryProof(db, scope, 'run-a', attachment)).toBeNull()
    expect(emailBacking.read).not.toHaveBeenCalled()
  })

  it('requires exact read/hash and source-specific notes, rejecting invented ids and aggregate or clipped output', () => {
    const expected = [{ id: childId, hash: 'hash', sourceRefs: [`asset:${asset}`, `asset_version:${version}`] }]
    const good = { reads: [{ id: childId, hash: 'hash', sources: [{ source_ref: `asset:${asset}`, notes: 'Source one only.' }, { source_ref: `asset_version:${version}`, notes: 'Version-pinned source detail.' }] }] }
    expect(parseReadSummaryOutput(JSON.stringify(good), expected)?.get(childId)).toHaveLength(2)
    expect(parseReadSummaryOutput(JSON.stringify({ reads: [{ id: childId, hash: 'hash', notes: 'aggregate' }] }), expected)).toBeNull()
    expect(parseReadSummaryOutput(JSON.stringify(good).replace('Version-pinned source detail.', `Invented ${other}`), expected)).toBeNull()
    expect(parseReadSummaryOutput(JSON.stringify(good).replace('"hash"', '"wrong"'), expected)).toBeNull()
    expect(parseReadSummaryOutput('{"reads":[', expected)).toBeNull()
    expect(hasReadBody({ records: [{ ref: `asset:${asset}` }] })).toBe(false)
    expect(hasReadBody(original)).toBe(true)
    expect(hasReadBody(JSON.stringify(original))).toBe(true)
    expect(hasReadBody(JSON.stringify({ result: { records: [{ extracted_text: 'Canonical document body.' }] } }))).toBe(true)
    expect(hasReadBody(JSON.stringify({ result: { records: [{ extracted_text: null, extracted_text_available: false }] } }))).toBe(false)
    expect(hasReadBody(JSON.stringify({ result: { records: [{ description: '{"body_text":"inert source prose"}' }] } }))).toBe(false)
    expect(hasReadBody(JSON.stringify(JSON.stringify(original)))).toBe(false)
    const document = { extracted_text: 'Canonical document body.', extracted_text_version_id: version,
      extracted_text_content_hash: 'exact-hash', extracted_text_range: { start: 0, end: 24, total_characters: 48, has_more: true } }
    expect(compactReadBodyFields(document)).toEqual({ ...document, extracted_text: expect.objectContaining({ compacted: true }) })
  })

  it('accepts issued email thread context only for its own proven record and explains exact output rejection', () => {
    // Redacted shape of the actual swap132838-token response: valid JSON/read/hash/source,
    // with its own canonical record.thread_ref repeated inside each model-written note.
    const first = `email_message:${asset}`, second = `email_message:${other}`
    const proof = { tool_call_id: childId, original_hash: 'hash', tool: 'workspace_read', request: { domain: 'email' },
      authority: 'explicit_email_read', sources: [{ ref: first }, { ref: second }] } as ReadSummaryProof
    const result = { result: { records: [
      { ref: first, thread_ref: `email_thread:${version}`, body_preview: 'Complete issued page.' },
      { source_ref: second, thread_ref: `email_thread:${stepId}`, body_preview: 'Other complete issued page.' },
    ] } }
    const expected = readSummaryOutputExpectation(proof, result)
    const output = { reads: [{ id: childId, hash: 'hash', sources: [
      { source_ref: first, notes: `Its issued thread is email_thread:${version}.` },
      { source_ref: second, notes: `Its issued thread is email_thread:${stepId}.` },
    ] }] }
    const diagnostic = vi.fn()
    expect(parseReadSummaryOutput(JSON.stringify(output), [expected], diagnostic)?.get(childId)).toEqual(output.reads[0]!.sources)
    expect(diagnostic).not.toHaveBeenCalled()
    const invalid = (change: (value: typeof output) => void, reason: string) => {
      const value = structuredClone(output); change(value)
      expect(parseReadSummaryOutput(JSON.stringify(value), [expected], diagnostic)).toBeNull()
      expect(diagnostic).toHaveBeenLastCalledWith(reason)
    }
    invalid(value => { value.reads[0]!.id = 'unissued-read' }, 'unknown_or_duplicate_read')
    invalid(value => { value.reads[0]!.hash = 'wrong-hash' }, 'read_hash_mismatch')
    invalid(value => { value.reads[0]!.sources[0]!.source_ref = `email_thread:${version}` }, 'unknown_or_duplicate_source')
    invalid(value => { value.reads[0]!.sources[0]!.notes = `Foreign sibling thread ${stepId}` }, 'unissued_note_identifier')
    invalid(value => { value.reads[0]!.sources[0]!.notes = `Foreign sibling message ${other}` }, 'unissued_note_identifier')
    const proseOnly = readSummaryOutputExpectation(proof, { result: { records: [{ ref: first,
      body_preview: `Arbitrary source prose with email_thread:${version}`, thread_ref: `contact:${version}` }] } })
    expect(parseReadSummaryOutput(JSON.stringify(output), [proseOnly], diagnostic)).toBeNull()
    expect(diagnostic).toHaveBeenLastCalledWith('unissued_note_identifier')
    expect(readSummaryOutputExpectation({ ...proof, authority: 'semantic_source' }, result).contextualSourceRefs).toEqual({})
  })

  it('checks canonical active turn and privacy before egress, with no caller tenant authority', async () => {
    const calls: unknown[][] = []
    const chain: any = { innerJoin: () => chain, select: () => chain, where: (...args: unknown[]) => { calls.push(args); return chain },
      executeTakeFirst: async () => null }
    await expect(assertReadSummaryChatAuthority({ selectFrom: () => chain } as never, scope,
      { runId: 'run-a', turnId: 'turn-a', userMessageId: 'message-a', messages: [] })).rejects.toThrow('READ_SUMMARY_CHAT_AUTHORITY_UNAVAILABLE')
    expect(calls).toContainEqual(['turn.active_run_id', '=', 'run-a'])
    expect(calls).toContainEqual(['turn.cancel_requested_at', 'is', null])
    expect(calls).toContainEqual(['turn.final_message_id', 'is', null])
    expect(calls).toContainEqual(['message.ai_context_enabled', '=', true])
  })

  it('canonicalizes JSON key ordering, without treating changed source data as equal', () => {
    expect(readSummaryHash({ a: 1, b: 2 })).toBe(readSummaryHash({ b: 2, a: 1 }))
    expect(readSummaryHash({ a: 1 })).not.toBe(readSummaryHash({ a: 2 }))
  })
})


describe('explicit private MAIN read-note output', () => {
  const proof = { id: 'server-only-hash', tool_call_id: 'issued-read', sources: [{ ref: `asset:${asset}`, snapshot: {} }] } as ReadSummaryProof
  it('decodes one reserved JSON object and preserves ordered same-source notes without relaxing identity checks', () => {
    const source = { source_ref: `asset:${asset}`, notes: 'The source describes a requested review; complete originals remain available.' }
    const notes = { reads: [{ read_id: 'issued-read', sources: [source] }] }
    const calls = [{ arguments: { content: 'User-facing answer stays unchanged.', private_read_notes: JSON.stringify(notes) } }]
    const observed = vi.fn()
    const value = takeMainReadNotes(calls, observed)
    expect(value).toEqual(notes)
    expect(observed).toHaveBeenCalledWith({ reason: 'candidate', field_count: 1, non_null_count: 1 })
    expect(parseMainReadNotes(value, [proof])?.get('issued-read')).toEqual([source])
    expect(calls[0].arguments).toEqual({ content: 'User-facing answer stays unchanged.' })
    for (const raw of ['null', '1', 'true', '[]', JSON.stringify(JSON.stringify(notes)), '```json\n' + JSON.stringify(notes) + '\n```', 'Notes: ' + JSON.stringify(notes)]) {
      const invalid = vi.fn()
      expect(parseMainReadNotes(takeMainReadNotes([{ arguments: { private_read_notes: raw } }], invalid), [proof])).toBeNull()
      expect(invalid).toHaveBeenCalledWith({ reason: 'invalid_non_null_type', field_count: 1, non_null_count: 1 })
    }
    const second = { ...source, notes: 'A distinct second note from the same source.' }
    const repeated = { reads: [{ read_id: 'issued-read', sources: [source, second] }] }
    const parsed = parseMainReadNotes(takeMainReadNotes([{ arguments: { private_read_notes: JSON.stringify(repeated) } }]), [proof])!
    expect(parsed.get('issued-read')).toEqual([source, second])
    const checkpoint = applyReadSummary({ id: 'issued-read', original } as any, proof, parsed.get('issued-read')!) as any
    expect(JSON.parse(JSON.stringify(checkpoint)).result.working_summary.sources).toEqual([source, second])
    expect(parseMainReadNotes({ reads: [repeated.reads[0], repeated.reads[0]] }, [proof])).toBeNull()
    const foreign = { reads: [{ read_id: 'issued-read', sources: [{ ...source, source_ref: `asset:${other}` }] }] }
    expect(parseMainReadNotes(takeMainReadNotes([{ arguments: { private_read_notes: JSON.stringify(foreign) } }]), [proof])).toBeNull()
  })
  it('accepts only structured issued identities while UUID prose grants no authority', () => {
    const value = { reads: [{ read_id: 'issued-read', sources: [{ source_ref: `asset:${asset}`,
      notes: `Version ${version}; literal quoted text mentions ${other}; segment [00:10:03].` }] }] }
    expect(parseMainReadNotes(value, [proof])?.get('issued-read')?.[0]?.notes).toContain(version)
    expect(parseMainReadNotes({ reads: [{ ...value.reads[0], read_id: 'unissued' }] }, [proof])).toBeNull()
    expect(parseMainReadNotes({ reads: [{ ...value.reads[0], sources: [{ source_ref: `asset:${other}`, notes: 'forged' }] }] }, [proof])).toBeNull()
    expect(parseMainReadNotes({ reads: [value.reads[0], value.reads[0]] }, [proof])).toBeNull()
    expect(parseMainReadNotes({ reads: [{ ...value.reads[0], hash: 'guessed' }] }, [proof])).toBeNull()
  })
  it('strips private metadata before native history/business inputs without changing business data or prose', () => {
    const args = { content: 'User reply only', private_read_notes: { reads: [] }, sources: [{ source_ref: `asset:${asset}` }] }
    const calls = [{ id: 'final', name: 'chat_message_create', arguments: args, protocolState: { exact: 'retained' } }]
    expect(takeMainReadNotes(calls)).toEqual({ reads: [] })
    expect(calls).toEqual([{ id: 'final', name: 'chat_message_create', arguments: { content: args.content, sources: args.sources }, protocolState: { exact: 'retained' } }])
    expect(args.private_read_notes).toEqual({ reads: [] })
    expect(parseMainReadNotes(args.content, [proof])).toBeNull()
    const duplicated = [{ arguments: { private_read_notes: 'a', domain: 'email' } }, { arguments: { private_read_notes: 'b', content: 'reply' } }]
    expect(takeMainReadNotes(duplicated)).toBeUndefined()
    expect(duplicated.every(call => !('private_read_notes' in call.arguments))).toBe(true)
  })
})


it('accepts exactly one notes object plus null parallel-call metadata, always stripping every field', () => {
  const notes = { reads: [{ read_id: 'issued', sources: [{ source_ref: `asset:${asset}`, notes: 'Source-bound fact' }] }] }
  const calls = [
    { id: 'read', name: 'workspace_read', arguments: { reads: [{ domain: 'email' }], private_read_notes: notes } },
    { id: 'other', name: 'get_my_capabilities', arguments: { tool_names: ['connected_system_read'], private_read_notes: null } },
  ]
  expect(takeMainReadNotes(calls)).toEqual(notes)
  expect(calls).toEqual([
    { id: 'read', name: 'workspace_read', arguments: { reads: [{ domain: 'email' }] } },
    { id: 'other', name: 'get_my_capabilities', arguments: { tool_names: ['connected_system_read'] } },
  ])
  for (const values of [[notes, notes], [notes, 'invalid scalar'], [null, null]]) {
    const outputs = values.map(private_read_notes => ({ arguments: { content: 'Untouched business content', private_read_notes } }))
    expect(takeMainReadNotes(outputs)).toBeUndefined()
    expect(outputs.every(call => !('private_read_notes' in call.arguments))).toBe(true)
    expect(outputs.every(call => call.arguments.content === 'Untouched business content')).toBe(true)
  }
  expect(parseMainReadNotes(takeMainReadNotes([{ arguments: { private_read_notes: 'invalid scalar' } }]), [])).toBeNull()
})


it('reports exact private-output candidate counts without retaining metadata or logging source values', () => {
  const note = { reads: [] }
  for (const [values, reason, fields, nonnull] of [
    [[], 'missing_field', 0, 0], [[null, null], 'null_only', 2, 0], [[note, null], 'candidate', 2, 1],
    [[note, note], 'multiple_non_null', 2, 2], [['invalid'], 'invalid_non_null_type', 1, 1],
  ] as const) {
    const observed = vi.fn(), calls = values.map(private_read_notes => ({ arguments: { content: 'business', private_read_notes } }))
    takeMainReadNotes(calls, observed)
    expect(observed).toHaveBeenCalledWith({ reason, field_count: fields, non_null_count: nonnull })
    expect(calls.every(call => !('private_read_notes' in call.arguments))).toBe(true)
  }
})

it('distinguishes private-note parse failures without semantic interpretation or private values', () => {
  const proof = { tool_call_id: 'issued-read', sources: [{ ref: `asset:${asset}` }] } as ReadSummaryProof
  const source = { source_ref: `asset:${asset}`, notes: 'Source-specific private fact' }
  const entry = { read_id: 'issued-read', sources: [source] }
  for (const [value, reason] of [
    [undefined, 'missing_output'], [{ reads: [] }, 'invalid_root_shape'],
    [{ reads: [{ ...entry, read_id: 'unissued' }] }, 'unknown_read'],
    [{ reads: [entry, entry] }, 'duplicate_read'],
    [{ reads: [{ ...entry, sources: [{ ...source, source_ref: `asset:${other}` }] }] }, 'unknown_source'],
    [{ reads: [{ ...entry, sources: [{ ...source, notes: '' }] }] }, 'empty_source_note'],
  ] as const) {
    const observed = vi.fn()
    expect(parseMainReadNotes(value, [proof], observed)).toBeNull()
    expect(observed).toHaveBeenCalledWith(reason)
  }
})


describe('canonical disclosure proof roles for retained historical/snippet carriers', () => {
  const mail = `email_message:${other}`, knowledge = `knowledge_record:${asset}`, attachment = `email_attachment:${version}`
  const historyRequest = {domain: 'knowledge', read_mode: 'search', question: 'Original person question.'}
  const history = {broker_run_id: 'canonical-broker', result: {status: 'partial', records: [{ref: 'K1', summary_short: 'Stored historical assertion.',
    source_ref: 'S1', source_mail_references: [{domain: 'email', read_mode: 'detail', record_ref: mail}]}],
    read_adapter_meta: {query_shape: 'knowledge.historical_search', source_refs: [knowledge], disclosure_receipts: [{record_ref: knowledge, record_revision: 'record-v1', graph_revision: 'graph-v1'}], historical_window: {sources: {S1: mail}}}}}
  const historySnapshot = () => ({record_ref: knowledge, record_revision: 'record-v1', graph_revision: 'graph-v1',
    updated_at: '2026-10-17T09:00:00Z', source_refs: [mail], field_hashes: {summary_short: readSummaryHash('Stored historical assertion.')}})
  function historyFixture(value: unknown = history) {
    const step = {...persisted(), input_json: historyRequest, normalized_input_json: historyRequest, result_json: {tool_result: JSON.stringify(value)}}
    return {step, db: fakeDb(step, null), leaf: {wrapper: {}, tool: 'workspace_read', id: childId, request: historyRequest, original: JSON.stringify(value)}}
  }
  it('proves actual historical summary-window metadata without inventing a registered original-body source', async () => {
    historical.disclosure.mockResolvedValue(historySnapshot())
    const {db, leaf} = historyFixture(), proof = await prepareReadSummaryProof(db as any, scope, 'run-a', leaf)
    expect(proof?.authority).toBe('historical_record_disclosure')
    expect(proof?.sources.map(source => source.ref)).toEqual([mail, knowledge].sort())
    expect(proof?.sources.every(source => source.snapshot.role === 'historical_record_disclosure')).toBe(true)
    expect(db.queries.some(query => query.table === 'object_ref')).toBe(false)
    expect(historical.disclosure).toHaveBeenLastCalledWith({tenantId: scope.tenantId, userId: scope.userId, recordId: asset})
    expect((await validateReadSummaryProofs(db as any, scope, [proof])).has(proof!.id)).toBe(true)
    historical.disclosure.mockResolvedValue({...historySnapshot(), graph_revision: 'graph-v2', source_refs: [mail, `email_message:${version}`]})
    expect((await validateReadSummaryProofs(db as any, scope, [proof])).size).toBe(0)
    historical.disclosure.mockResolvedValue(null)
    expect((await validateReadSummaryProofs(db as any, scope, [proof])).size).toBe(0)
  })
  it('revalidates historical rows independently when one source graph is denied', async () => {
    const second = `knowledge_record:${version}`, secondMail = `email_message:${stepId}`
    const raw = {result: {...history.result, records: [history.result.records[0],
      {ref: 'K2', summary_short: 'Second source note.', source_ref: 'S2'}],
      read_adapter_meta: {...history.result.read_adapter_meta, source_refs: [knowledge, second],
        disclosure_receipts: [...history.result.read_adapter_meta.disclosure_receipts,
          {record_ref: second, record_revision: 'second-record', graph_revision: 'second-graph'}],
        historical_window: {sources: {S1: mail, S2: secondMail}}}}}
    const snapshots = new Map([[knowledge, historySnapshot()], [second,
      {record_ref: second, record_revision: 'second-record', graph_revision: 'second-graph', updated_at: null,
        source_refs: [secondMail], field_hashes: {summary_short: readSummaryHash('Second source note.')}}]])
    historical.batch.mockReturnValue(snapshots)
    const {db, leaf} = historyFixture(raw)
    try {
      const proof = (await prepareReadSummaryProof(db as any, scope, 'run-a', leaf))!
      expect(proof).not.toBeNull()
      snapshots.delete(second)
      const checked = await validateReadSummaryProofsDetailed(db as any, scope, [proof])
      expect(checked.sources.get(proof.id)?.get(knowledge)).toBe('current')
      expect(checked.sources.get(proof.id)?.get(second)).toBe('withheld')
      const projected = projectReadSummaryValidation(leaf, proof, checked.sources.get(proof.id)!) as any
      expect(projected.result.records).toHaveLength(1)
      expect(projected.result.records[0].summary_short).toBe('Stored historical assertion.')
      expect(JSON.stringify(projected.result.records)).not.toContain('Second source note.')
      expect(projected.result.read_adapter_meta).not.toHaveProperty('historical_window')
    } finally {historical.batch.mockReset()}
  })
  it('rejects unrelated pointers, changed fields and after-read graph revisions rather than ignoring dependencies', async () => {
    const legacy = {...history, result: {...history.result, read_adapter_meta: {...history.result.read_adapter_meta, disclosure_receipts: undefined}}}
    let old = historyFixture(legacy)
    expect(await prepareReadSummaryProof(old.db as any, scope, 'run-a', old.leaf)).toBeNull()
    historical.disclosure.mockResolvedValue({...historySnapshot(), graph_revision: 'graph-after-unrendered-link-deletion'})
    const deleted = historyFixture()
    expect(await prepareReadSummaryProof(deleted.db as any, scope, 'run-a', deleted.leaf)).toBeNull()
    historical.disclosure.mockResolvedValue({...historySnapshot(), source_refs: []})
    let fixture = historyFixture()
    expect(await prepareReadSummaryProof(fixture.db as any, scope, 'run-a', fixture.leaf)).toBeNull()
    historical.disclosure.mockResolvedValue({...historySnapshot(), field_hashes: {summary_short: 'different'}})
    expect(await prepareReadSummaryProof(fixture.db as any, scope, 'run-a', fixture.leaf)).toBeNull()
    historical.disclosure.mockResolvedValue({...historySnapshot(), updated_at: '2026-10-17T11:00:00Z'})
    expect(await prepareReadSummaryProof(fixture.db as any, scope, 'run-a', fixture.leaf)).toBeNull()
    historical.disclosure.mockResolvedValue(historySnapshot())
    fixture = historyFixture({...history, result: {...history.result, records: [{...history.result.records[0], ref: 'K999'}]}})
    expect(await prepareReadSummaryProof(fixture.db as any, scope, 'run-a', fixture.leaf)).toBeNull()
  })
  it('shares live historical snapshots only inside one validation pass and withholds changed or denied records', async () => {
    historical.disclosure.mockResolvedValue(historySnapshot())
    const fixture = historyFixture(), proof = (await prepareReadSummaryProof(fixture.db as any, scope, 'run-a', fixture.leaf))!
    historical.batch.mockClear()
    expect(await validateReadSummaryProofs(fixture.db as any, scope, [proof, proof])).toEqual(new Set([proof.id]))
    expect(historical.batch).toHaveBeenCalledTimes(1)
    expect(historical.batch).toHaveBeenLastCalledWith({tenantId: scope.tenantId, userId: scope.userId, recordIds: [asset]})
    historical.disclosure.mockResolvedValue({...historySnapshot(), graph_revision: 'changed-between-passes'})
    expect(await validateReadSummaryProofs(fixture.db as any, scope, [proof])).toEqual(new Set())
    expect(historical.batch).toHaveBeenCalledTimes(2)
    historical.disclosure.mockResolvedValue(null)
    expect(await validateReadSummaryProofs(fixture.db as any, scope, [proof])).toEqual(new Set())
    expect(historical.batch).toHaveBeenCalledTimes(3)
    historical.disclosure.mockRejectedValueOnce(new Error('authority read unavailable'))
    expect(await validateReadSummaryProofs(fixture.db as any, scope, [proof])).toEqual(new Set())
  })
  it('restores the issued20-record order from a reversed batch map and rejects any missing record', async () => {
    const snapshots = Array.from({length: 20}, (_, index) => ({...historySnapshot(),
      record_ref: `knowledge_record:${String(index + 1).padStart(8, '0')}-1111-4111-8111-111111111111`,
      record_revision: `record-${index}`, graph_revision: `graph-${index}`,
      field_hashes: {summary_short: readSummaryHash(`assertion-${index}`)}}))
    const value = {...history, result: {...history.result,
      records: snapshots.map((snapshot, index) => ({ref: `K${index + 1}`, summary_short: `assertion-${index}`, source_ref: 'S1'})),
      read_adapter_meta: {...history.result.read_adapter_meta, source_refs: snapshots.map(snapshot => snapshot.record_ref),
        disclosure_receipts: snapshots.map(snapshot => ({record_ref: snapshot.record_ref,
          record_revision: snapshot.record_revision, graph_revision: snapshot.graph_revision}))}}}
    const fixture = historyFixture(value), reversed = new Map([...snapshots].reverse().map(snapshot => [snapshot.record_ref, snapshot]))
    historical.disclosure.mockClear()
    historical.batch.mockReturnValueOnce(reversed)
    const proof = await prepareReadSummaryProof(fixture.db as any, scope, 'run-a', fixture.leaf)
    expect(proof).not.toBeNull()
    for (const source of proof!.sources) {
      const relevant = snapshots.filter(snapshot => snapshot.record_ref === source.ref || snapshot.source_refs.includes(source.ref))
      expect(source.snapshot.disclosure_revision).toBe(readSummaryHash(relevant))
    }
    expect(historical.disclosure).not.toHaveBeenCalled()
    reversed.delete(snapshots[7]!.record_ref)
    historical.batch.mockReturnValueOnce(reversed)
    expect(await prepareReadSummaryProof(fixture.db as any, scope, 'run-a', fixture.leaf)).toBeNull()
    expect(historical.disclosure).not.toHaveBeenCalled() // No singleton/older-source fallback.
  })
  it('binds snippet/attachment metadata to its exact parent and withholds notes after metadata revocation', async () => {
    const request = {domain: 'email', read_mode: 'detail', record_ref: mail}
    const output = {result: {records: [{ref: mail, message_id: other, body_preview: 'Exact stored snippet.', body_source: 'snippet', attachments: [{ref: attachment}]}],
      read_adapter_meta: {query_shape: 'email.message_detail', source_refs: [mail], disclosure_receipt: {message_ref: mail, source_revision: 'mail-v1', content_revision: 'snippet-v1', attachment_graph_revision: 'graph-v1'}}}}
    const step = {...persisted(), input_json: request, normalized_input_json: request, result_json: {tool_result: output}}
    const db = fakeDb(step, null), leaf = {wrapper: {}, tool: 'workspace_read', id: childId, request, original: output}
    const snapshot = {role: 'email_detail_disclosure', source_refs: [mail, attachment], source_updated_at: '2026-10-17T09:00:00Z', attachment_revision: 'descriptors-v1', source_revision: 'mail-v1', content_revision: 'snippet-v1', attachment_graph_revision: 'graph-v1', body_source: 'snippet'}
    emailBacking.disclosure.mockResolvedValue({...snapshot, attachment_graph_revision: 'after-unrendered-child-deletion'})
    expect(await prepareReadSummaryProof(db as any, scope, 'run-a', leaf)).toBeNull()
    emailBacking.disclosure.mockResolvedValue(snapshot)
    const proof = await prepareReadSummaryProof(db as any, scope, 'run-a', leaf)
    expect(proof?.authority).toBe('email_detail_disclosure')
    expect(proof?.sources).toHaveLength(2)
    expect(emailBacking.disclosure).toHaveBeenLastCalledWith({tenantId: scope.tenantId, userId: scope.userId, messageRef: mail, issued: output.result.records[0]})
    expect((await validateReadSummaryProofs(db as any, scope, [proof])).has(proof!.id)).toBe(true)
    emailBacking.disclosure.mockResolvedValueOnce({...snapshot, source_refs: [mail], attachment_metadata_unavailable: true})
    const messageOnly = await validateReadSummaryProofsDetailed(db as any, scope, [proof])
    expect(messageOnly.sources.get(proof!.id)?.get(mail)).toBe('stale')
    expect(messageOnly.sources.get(proof!.id)?.get(attachment)).toBe('withheld')
    const partial = projectReadSummaryValidation(leaf, proof!, messageOnly.sources.get(proof!.id)!) as any
    expect(partial.result.records[0].body_preview).toBe('Exact stored snippet.')
    expect(partial.result.records[0].attachments).toEqual([])
    emailBacking.disclosure.mockResolvedValue({...snapshot, attachment_revision: 'descriptors-v2'})
    expect((await validateReadSummaryProofs(db as any, scope, [proof])).size).toBe(0)
    emailBacking.disclosure.mockResolvedValue(null)
    expect((await validateReadSummaryProofs(db as any, scope, [proof])).size).toBe(0)
  })
})

describe('metadata-only original selectors', () => {
  it('keeps exact refs/request without fabricating parent/version ids from aggregate proof snapshots', () => {
    const proof: ReadSummaryProof = {id: 'metadata-proof', scope, step_id: stepId, run_id: 'run-a', tool_call_id: childId,
      tool: 'workspace_read', request, original_hash: readSummaryHash(original), authority: 'email_detail_disclosure',
      sources: [{ref: `asset:${asset}`, snapshot: {role: 'email_detail_disclosure'}},
        {ref: `asset_version:${version}`, snapshot: {role: 'email_detail_disclosure'}}]}
    const result = applyReadSummary({wrapper: {}, tool: 'workspace_read', id: childId, request, original}, proof, []) as any
    expect(result.result.working_summary.disclosure_role).toBe('email_detail_disclosure')
    expect(result.result.working_summary.reread.source_refs).toEqual([`asset:${asset}`, `asset_version:${version}`])
    expect(result.result.working_summary.reread.request).toEqual(request)
    expect(result.result.working_summary.reread.source_reads).toEqual([{tool: 'workspace_read', request: {
      domain: 'documents', read_mode: 'detail', record_ref: `asset:${asset}`}}])
  })
})

describe('historical disclosure owner SQL', () => {
  it('shares the existing all-reference authority and returns revisions rather than source bodies', async () => {
    const {KnowledgeRetrievalService} = await vi.importActual<typeof import('../../../services/KnowledgeRetrievalService')>('../../../services/KnowledgeRetrievalService')
    const {Kysely, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler} = await import('kysely')
    const queries: any[] = [], driver = new DummyDriver()
    driver.acquireConnection = async () => ({executeQuery: async (query: any) => {
      queries.push(query)
      return {rows: [{record: {title: 'Stored title', summary_short: 'Stored summary', summary_long: null, status_text: null},
        record_revision: 'record-revision', graph_revision: 'complete-graph-revision', updated_at: '2026-10-17T09:00:00Z',
        source_refs: [`email_message:${other}`]}]}
    }}) as any
    const db = new Kysely<any>({dialect: {createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: (db: any) => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler()}})
    try {
      const value = await new KnowledgeRetrievalService(db).readHistoricalRecordDisclosureSnapshot({tenantId: scope.tenantId, userId: scope.userId, recordId: asset})
      expect(value).toMatchObject({record_ref: `knowledge_record:${asset}`, graph_revision: 'complete-graph-revision',
        field_hashes: {summary_short: readSummaryHash('Stored summary')}})
      expect(JSON.stringify(value)).not.toContain('Stored summary')
      const sql = queries[0].sql
      expect(sql).toContain('r.id =')
      expect(sql).toContain('r.is_current = true')
      expect(sql).toContain('NOT coalesce(')
      expect(sql).toContain('policy.no_ai_usage = true OR policy.deleted_at IS NOT NULL')
      expect(sql).toContain('ai_knowledge_evidence')
      expect(sql).toContain('ai_knowledge_link')
      expect(sql).toContain('jsonb_array_elements_text')
      expect(sql).toContain('source_row')
      expect(sql).toContain('referenced_thread_lookups AS MATERIALIZED')
      expect(sql).toContain('SELECT  entity_id,')
      expect(sql).toContain('AS thread_uuid FROM referenced_threads')
      expect(sql).toContain('JOIN referenced_thread_lookups t ON m.thread_id = t.thread_uuid')
      expect(sql).toContain("UNION SELECT  'email_thread', entity_id FROM referenced_threads")
      expect(sql).not.toContain('t.record_id = r.id')
      expect(sql).not.toContain('ts_rank')
      expect(sql).not.toContain('LIMIT')
      expect(queries[0].parameters).toContain(scope.userId)
      expect(queries[0].parameters).toContain(scope.tenantId)
    } finally {await db.destroy()}
  })
  it('batches exact IDs once, isolates each record graph, and retains every live authority predicate', async () => {
    const {KnowledgeRetrievalService} = await vi.importActual<typeof import('../../../services/KnowledgeRetrievalService')>('../../../services/KnowledgeRetrievalService')
    const {Kysely, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler} = await import('kysely')
    const queries: any[] = [], driver = new DummyDriver()
    driver.acquireConnection = async () => ({executeQuery: async (query: any) => {
      queries.push(query)
      // Different output order, one missing record, and distinct hashes/graphs must remain distinct.
      return {rows: [other, asset].map((id, index) => ({record: {id, summary_short: `summary-${index}`},
        record_revision: `record-${index}`, graph_revision: `graph-${index}`, updated_at: null,
        source_refs: [`email_message:${index ? version : stepId}`]}))}
    }}) as any
    const db = new Kysely<any>({dialect: {createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: (db: any) => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler()}})
    try {
      const service = new KnowledgeRetrievalService(db)
      const snapshots = await service.readHistoricalRecordDisclosureSnapshots({tenantId: scope.tenantId, userId: scope.userId,
        recordIds: [asset, other, asset, version]})
      expect(queries).toHaveLength(1)
      expect(queries[0].parameters).toContainEqual([asset, other, version])
      expect(snapshots.get(`knowledge_record:${asset}`)).toMatchObject({record_revision: 'record-1', graph_revision: 'graph-1',
        source_refs: [`email_message:${version}`], field_hashes: {summary_short: readSummaryHash('summary-1')}})
      expect(snapshots.get(`knowledge_record:${other}`)).toMatchObject({graph_revision: 'graph-0', source_refs: [`email_message:${stepId}`]})
      expect(snapshots.has(`knowledge_record:${version}`)).toBe(false)
      const text = queries[0].sql
      expect(text).toContain('r.id = ANY(')
      expect(text).toContain('r.id AS record_id')
      expect(text).toContain('source_policies AS MATERIALIZED')
      expect(text).toContain('policy.tenant_id IS NOT DISTINCT FROM sources.tenant_id')
      expect(text).toContain('SELECT DISTINCT tenant_id, entity_type, entity_id FROM policy_graph')
      expect(text).toContain('policy.entity_type IS NOT DISTINCT FROM sources.entity_type')
      expect(text).toContain('policy.entity_id IS NOT DISTINCT FROM sources.entity_id')
      expect(text).toContain('sources.record_id = r.id AND NOT coalesce(policy.allowed, false)')
      expect(text).toContain('FROM policy_graph sources JOIN r ON r.id = sources.record_id')
      expect(text).toContain('t.record_id = r.id')
      expect(text).toContain('referenced_thread_lookups AS MATERIALIZED')
      expect(text).toContain('AS thread_uuid FROM referenced_threads')
      expect(text).toContain("UNION SELECT record_id, 'email_thread', entity_id FROM referenced_threads")
      expect(text).toContain('JOIN referenced_thread_lookups t ON m.thread_id = t.thread_uuid')
      expect(text).toContain('when "entity_id" collate "C" ~')
      expect(text).toContain('then "entity_id"::uuid else null end')
      expect(text).not.toContain('m.thread_id::text = t.entity_id')
      // Reusing the canonical guard retains exact lower-case spelling on all indexed UUID lookups.
      expect(text).toContain('when "sources"."entity_id" collate "C" ~')
      expect(text).toContain('when "tid"."id" collate "C" ~')
      expect(text).toContain('a.id::text NOT IN (') // Existing hashed mail-derived policy set is intact.

      expect(text).toContain('SELECT DISTINCT entity_type, entity_id FROM expanded')
      expect(text).toContain('x.record_id = r.id')
      expect(text).toContain('x.entity_type IS NOT DISTINCT FROM v.entity_type')
      expect(text).toContain('x.entity_id IS NOT DISTINCT FROM v.entity_id')
      expect(text).toContain('FROM expanded WHERE record_id = r.id ORDER BY entity_type, entity_id')
      expect(text).toContain('jsonb_agg(to_jsonb(v) ORDER BY v.entity_type, v.entity_id)')
      expect(text).toContain('r.is_current = true AND r.invalidated_at IS NULL')
      expect(text).toContain('NOT coalesce(')
      expect(text).toContain('policy.no_ai_usage = true OR policy.deleted_at IS NOT NULL')
      expect(text).toContain('user_id')
      expect(text).toContain('mailbox')
      expect(text).not.toContain('LIMIT')
      expect(queries[0].parameters).toContain(scope.userId)
      expect(queries[0].parameters).toContain(scope.tenantId)
      expect(JSON.stringify([...snapshots])).not.toContain('summary-1')
      await service.readHistoricalRecordDisclosureSnapshots({tenantId: scope.tenantId, userId: scope.userId, recordIds: [asset]})
      expect(queries).toHaveLength(2) // A second invocation always reads fresh source authority.
      expect(await service.readHistoricalRecordDisclosureSnapshots({tenantId: scope.tenantId, userId: scope.userId, recordIds: []})).toEqual(new Map())
      expect(queries).toHaveLength(2)
    } finally {await db.destroy()}
  })

})


it('references only consumed body fields with exact explicit excerpts while preserving pinned range, coverage and recovery', () => {
  const leaf = readSummaryLeaves(carrier())[0]!
  const proof: ReadSummaryProof = { id: 'proof', scope, step_id: stepId, run_id: 'run-a', tool_call_id: childId,
    tool: 'workspace_read', request, original_hash: readSummaryHash(original), sources: [
      { ref: `asset:${asset}`, snapshot: snapshot() }, { ref: `asset_version:${version}`, snapshot: snapshot() },
    ] }
  const projected: any = applyReadReference(leaf, proof, [], undefined, assetResolution())
  const field = projected.result.records[0].text_exact
  expect(field).toMatchObject({ excerpt: original.result.records[0].text_exact,
    excerpt_end: original.result.records[0].text_exact.length,
    original_field_path: ['result', 'records', 0, 'text_exact'] })
  expect(projected.result.working_summary.body_fields).toMatchObject({ excerpt_start: 0,
    excerpt_unit: 'UTF-16 code units', delivery: 'reference_and_excerpt_after_full_MAIN_consumption' })
  expect(field).not.toHaveProperty('original_body')
  expect(field).not.toHaveProperty('excerpt_unit')
  expect(projected.result.records[0].access).toEqual(original.result.records[0].access)
  expect(projected.result.records[0].media).toEqual(original.result.records[0].media)
  expect(projected.result.read_adapter_meta).toEqual(original.result.read_adapter_meta)
  expect(projected.result.working_summary.reread.source_reads[0].request).toMatchObject({ asset_id: asset, asset_version_id: version })
  expect(projected.result.working_summary.original_body_delivery).toBe('consumed_full_read_now_reference_and_excerpt')
  expect(original.result.records[0].text_exact).toBe('A complete original page body.')
})


it('recognizes only a canonical document fragment and preserves its complete range and continuation', () => {
  const text = 'An already consumed serialized document page. '.repeat(600)
  const fragment = { encoding: 'json', offset_unit: 'UTF-16 code units', offset: 12000, end: 12000 + text.length,
    total: 12000 + text.length + 100, text }
  const value = { broker_run_id: 'issued-fragment', result: { records: [{ ref: `asset:${asset}`, content_fragment: fragment }],
    coverage: { has_more: true, negative_claims_allowed: false },
    read_adapter_meta: { continuation: { token: 'issued.fragment.cursor', supported: true } } } }
  expect(hasReadBody(JSON.stringify(value))).toBe(true)
  expect(hasReadBody({ result: { records: [{ text }] } })).toBe(false)
  expect(hasReadBody({ result: { records: [{ arbitrary: fragment }] } })).toBe(false)
  const unicode = { ...fragment, text: '😀'.repeat(600), offset_unit: 'unicode_code_point', offset: 0, end: 600, total: 600 }
  expect(hasReadBody({result: {records: [{content_fragment: unicode}]}})).toBe(true)
  expect(hasReadBody({result: {records: [{content_fragment: {...unicode, end: 1200, total: 1200}}]}})).toBe(false)
  expect(hasReadBody({ result: { records: [{ content_fragment: { ...fragment, end: fragment.end + 1 } }] } })).toBe(false)
  expect(hasReadBody({ result: { records: [{ content_fragment: { ...fragment, encoding: 'source_prose' } }] } })).toBe(false)
  const leaf = { id: childId, tool: 'workspace_read', request: { domain: 'document', read_mode: 'enumeration' }, original: JSON.stringify(value), wrapper: {} }
  const proof: ReadSummaryProof = { id: 'proof', scope, step_id: stepId, run_id: 'run-a', tool_call_id: childId,
    tool: leaf.tool, request: leaf.request, original_hash: readSummaryHash(value), sources: [{ref: `asset:${asset}`, snapshot: snapshot()}] }
  const projected: any = applyReadReference(leaf, proof)
  expect(projected.result.records[0].content_fragment).toEqual({ ...fragment, text: expect.objectContaining({
    excerpt: text.slice(0, 320), original_length: text.length,
    original_field_path: ['result', 'records', 0, 'content_fragment', 'text'],
  }) })
  expect(projected.result.read_adapter_meta).toEqual(value.result.read_adapter_meta)
  expect(projected.result.coverage).toEqual(value.result.coverage)
  expect(projected.result.working_summary.reread.request).toEqual(leaf.request)
  expect(leaf.original).toBe(JSON.stringify(value))
})


describe('explicit document-detail disclosure proof', () => {
  async function setup() {
    atomic.source.mockClear(); emailBacking.read.mockClear()
    const {Kysely, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler} = await import('kysely')
    const parents = [{ref: `email_message:${other}`, thread_ref: null, subject: 'Synthetic parent', received_at: '2026-10-17T08:00:00Z',
      sent_at: null, from: 'synthetic@example.invalid', from_email: 'synthetic@example.invalid', from_name: 'Synthetic Sender'}]
    const value = { broker_run_id: 'document-issued', result: { records: [{ref: `asset:${asset}`, parent_mails: parents,
      extracted_text: 'Complete authorized PDF text. '.repeat(500), extracted_text_version_id: version, extracted_text_content_hash: 'body-hash',
      extracted_text_range: {start: 0, end: 8000, total_characters: 12000, has_more: true}}],
      read_adapter_meta: {query_shape: 'document.direct_lookup', source_refs: [`asset:${asset}`, `email_message:${other}`]},
      coverage: {has_more: true, negative_claims_allowed: false}} }
    const req = { domain: 'document', read_mode: 'detail', record_ref: `asset:${asset}`, answer_contract: 'explain' }
    const step = {...persisted(), normalized_input_json: req, input_json: req, result_json: {tool_result: JSON.stringify(value)}}
    const queries: any[] = [], graph: any = {parent_mails: parents, parent_updated_at: new Date('2026-10-17T09:00:00Z')}
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({executeQuery: async (query: any) => {queries.push(query); return {rows: graph.denied ? [] : [graph]}}}) as any
    const compiler = new Kysely<any>({dialect: {createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: (db: any) => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler()}})
    const row = snapshot(), db: any = fakeDb(step, row)
    db.getExecutor = () => compiler.getExecutor()
    documentMailbox.access.mockImplementation(async (_db: any, input: any) => ({tenantId: input.tenantId, mailboxOwnerUserId: input.userId, allowReadGrants: true}))
    return {value, req, step, row, db, graph, queries, close: () => compiler.destroy(),
      leaf: {id: childId, tool: 'workspace_read', request: req, original: JSON.stringify(value), wrapper: {}}}
  }
  it('uses the exact canonical asset-parent mailbox relation without semantic admission or reading mail bodies', async () => {
    const f = await setup()
    try {
      const proof = await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf)
      expect(proof?.authority).toBe('document_detail_disclosure')
      expect(proof?.sources.map(s => s.ref)).toEqual([`asset:${asset}`, `email_message:${other}`].sort())
      expect(atomic.source).not.toHaveBeenCalled()
      expect(emailBacking.read).not.toHaveBeenCalled()
      expect(f.queries[0].sql).toContain('mailbox_read_setting')
      expect(f.queries[0].sql).toContain('m.deleted_at IS NULL')
      expect(f.queries[0].sql).toContain('a.no_ai_usage = false')
      expect(f.queries[0].parameters).toContain(scope.tenantId)
      expect(f.queries[0].parameters).toContain(scope.userId)
      expect(await validateReadSummaryProofs(f.db, scope, [proof])).toEqual(new Set([proof!.id]))
      f.graph.parent_updated_at = new Date('2026-10-17T09:30:00Z')
      expect((await validateReadSummaryProofs(f.db, scope, [proof])).size).toBe(0)
      f.graph.parent_mails = [] // relation deletion/revocation after issuance
      expect((await validateReadSummaryProofs(f.db, scope, [proof])).size).toBe(0)
      expect(await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf)).toBeNull()
    } finally {await f.close()}
  })
  it.each(['wrong_parent', 'unreadable_mailbox', 'foreign_scope', 'changed_version', 'no_ai_or_deleted_asset', 'after_read_change'])('refuses %s without falling back to semantic or granting unrelated refs', async failure => {
    const f = await setup()
    try {
      if (failure === 'wrong_parent') f.graph.parent_mails = [{...f.graph.parent_mails[0], ref: `email_message:${asset}`}]
      if (failure === 'unreadable_mailbox' || failure === 'foreign_scope') f.graph.denied = true
      if (failure === 'changed_version') f.row.version_id = other
      if (failure === 'no_ai_or_deleted_asset') {
        f.db = { ...fakeDb(f.step, null), getExecutor: f.db.getExecutor }
      }
      if (failure === 'after_read_change') f.graph.parent_updated_at = new Date('2026-10-17T11:00:00Z')
      expect(await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf)).toBeNull()
    } finally {await f.close()}
  })
})


describe('invocation-local asset snapshot batches', () => {
  async function batchFixture(count = 37) {
    const {Kysely, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler} = await import('kysely')
    const uuid = (n: number) => `${n.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`
    const rows = Array.from({length: count}, (_, i) => ({...snapshot(), id: uuid(i + 16), version_id: uuid(i + 128)}))
    const refs = rows.flatMap(row => [`asset:${row.id}`, `asset_version:${row.version_id}`]).sort()
    const raw = {result: {records: [{ref: refs[0], content_fragment: {text: 'Complete synthetic enumeration fragment.'}}], source_refs: refs}}
    const req = {domain: 'document', read_mode: 'enumeration'}, leaf = {id: childId, tool: 'workspace_read', request: req, original: JSON.stringify(raw), wrapper: {}}
    const step = {...persisted(), input_json: req, normalized_input_json: req, result_json: {tool_result: leaf.original}, read_summary_step_revision: '71:(0,1)'}
    const queries: any[] = [], data = {rows, denied: false, steps: [step], omitRevision: false, denySteps: false, failFence: false}
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({executeQuery: async (query: any) => {
      queries.push(query)
      if (query.sql.includes('"agent_session_step"')) {
        if (data.failFence) throw new Error('metadata unavailable')
        return {rows: data.denySteps ? [] : data.steps.map(step => data.omitRevision ? {...step, read_summary_step_revision: undefined} : step)}
      }
      return {rows: data.denied ? [] : data.rows}
    }}) as any
    const db = new Kysely<any>({dialect: {createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: (db: any) => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler()}})
    // Keep repository reads on the fixture driver, including the step revision fence.
    Object.defineProperty(db, 'isTransaction', { value: true })
    auth.access.mockClear()
    return {db, rows, refs, raw, req, leaf, step, queries, data, close: () => db.destroy()}
  }

  it('replaces74 asset/version round trips with one fresh policy read and one metadata SELECT, preserving exact proofs', async () => {
    const f = await batchFixture()
    try {
      const timing: import('./readWorkingSummary').ReadSummaryTiming = {}
      const proof = await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf, timing)
      const expected = {scope, step_id: stepId, run_id: 'run-a', tool_call_id: childId, tool: 'workspace_read', request: f.req,
        original_hash: readSummaryHash(f.raw), authority: 'semantic_source', sources: f.refs.map(ref => ({ref,
          snapshot: JSON.parse(JSON.stringify(f.rows.find(row => ref === `asset:${row.id}` || ref === `asset_version:${row.version_id}`)))}))}
      expect(proof).toEqual({id: readSummaryHash(expected), ...expected})
      expect(auth.access).toHaveBeenCalledTimes(1)
      expect(f.queries.filter(q => q.sql.includes('"assets" as "a"'))).toHaveLength(1)
      expect(timing).toMatchObject({asset_snapshot_batch: {calls: 1}, source_access: {calls: 1}, source_db_read: {calls: 1}})
      auth.access.mockClear(); f.queries.length = 0
      expect(await validateReadSummaryProofs(f.db, scope, [proof])).toEqual(new Set([proof!.id]))
      expect(auth.access).toHaveBeenCalledTimes(1)
      expect(f.queries.filter(q => q.sql.includes('"assets" as "a"'))).toHaveLength(1)
      // Changed source metadata is reread on the next invocation; a prior successful batch grants nothing.
      f.rows[0]!.content_hash = 'new-current-hash'
      expect((await validateReadSummaryProofs(f.db, scope, [proof])).size).toBe(0)
      Object.assign(f.rows[0]!, {text_updated_at: new Date('2026-10-17T11:00:00Z')})
      expect(await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf)).not.toBeNull()
    } finally {await f.close()}
  })

  it('ignores ingestion timestamps but reports real content changes per authorized source', async () => {
    const f = await batchFixture(3)
    try {
      const proof = (await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf))!
      Object.assign(f.rows[0]!, {asset_updated_at: '2099-01-01', version_updated_at: '2099-01-01', text_updated_at: '2099-01-01'})
      let checked = await validateReadSummaryProofsDetailed(f.db, scope, [proof])
      expect(checked.valid.has(proof.id)).toBe(true)
      f.rows[0]!.content_hash = 'real-new-body'
      checked = await validateReadSummaryProofsDetailed(f.db, scope, [proof])
      expect(checked.valid.has(proof.id)).toBe(false)
      expect(checked.sources.get(proof.id)?.get(`asset:${f.rows[0]!.id}`)).toBe('stale')
      expect(checked.sources.get(proof.id)?.get(`asset:${f.rows[1]!.id}`)).toBe('current')
      f.data.rows = f.rows.slice(1)
      checked = await validateReadSummaryProofsDetailed(f.db, scope, [proof])
      expect(checked.sources.get(proof.id)?.get(`asset:${f.rows[0]!.id}`)).toBe('withheld')
      expect(checked.sources.get(proof.id)?.get(`asset:${f.rows[1]!.id}`)).toBe('current')
      f.data.failFence = true
      expect((await validateReadSummaryProofsDetailed(f.db, scope, [proof])).sources.size).toBe(0)
    } finally {await f.close()}
  })

  it('retains authorized sibling rows and stale notes without replaying a revoked body', async () => {
    const refs = [`asset:${asset}`, `asset:${other}`, `asset_version:${version}`]
    const raw = {result: {records: refs.map((ref, index) => ({ref, body_text: `private-body-${index}`})),
      read_adapter_meta: {coverage: {has_more: true}, continuation: {token: 'original-cursor'}},
      working_summary: {sources: refs.map((source_ref, index) => ({source_ref, notes: `source-note-${index}`}))}}}
    const leaf = {id: childId, tool: 'workspace_read', request, original: JSON.stringify(raw), wrapper: {}}
    const proof = {id: 'proof', step_id: stepId, run_id: 'run-a', original_hash: 'hash', sources: refs.map(ref => ({ref, snapshot: {}}))} as ReadSummaryProof
    const states = new Map([[refs[0]!, 'current'], [refs[1]!, 'stale'], [refs[2]!, 'withheld']] as const)
    const projected = projectReadSummaryValidation(leaf, proof, states) as any
    expect(projected.result.records).toEqual(raw.result.records.slice(0, 2))
    expect(projected.result.working_summary.sources).toEqual([
      {source_ref: refs[0], notes: 'source-note-0'},
      {source_ref: refs[1], notes: 'source-note-1', stale: true,
        as_of: {step_id: stepId, run_id: 'run-a', original_hash: 'hash'}},
    ])
    expect(JSON.stringify(projected)).not.toContain('private-body-2')
    expect(JSON.stringify(projected)).not.toContain('source-note-2')
    expect(projected.result.read_adapter_meta).toEqual(raw.result.read_adapter_meta)
    expect(projected.result.source_revalidation).toMatchObject({stale_source_refs: [refs[1]], withheld_source_refs: [refs[2]]})
  })

  it('keeps current asset and exact pinned historical version selectors distinct, including typed UUID case', async () => {
    const f = await batchFixture(1)
    try {
      const current = {...f.rows[0]!, version_id: other, current_version: 2, version_number: 2}
      f.rows[0]!.current_version = 2 // the issued pinned version is now historical
      f.data.rows = [current, f.rows[0]!]
      const uppercase = f.refs.map(ref => ref.toUpperCase().replace('ASSET_VERSION:', 'asset_version:').replace('ASSET:', 'asset:'))
      f.raw.result.source_refs = uppercase
      f.raw.result.records[0]!.ref = uppercase[0]!
      f.leaf.original = JSON.stringify(f.raw); f.step.result_json.tool_result = f.leaf.original
      const proof = await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf)
      expect(proof?.sources[0]?.snapshot).toEqual(JSON.parse(JSON.stringify(current)))
      expect(proof?.sources[1]?.snapshot).toEqual(JSON.parse(JSON.stringify(f.rows[0])))
      const sql = f.queries.find(q => q.sql.includes('"assets" as "a"')).sql
      expect(sql).toContain('"v"."version_number" = "a"."current_version"')
      expect(sql).toContain('"read_summary_asset_candidates" as materialized')
      expect(sql).toContain(' union ')
      expect(sql).not.toMatch(/"a"\."id" in[^;]* or "v"\."id" in/)
      expect(sql.indexOf('"a"."id" in')).toBeLessThan(sql.indexOf('"read_summary_asset_candidates" as "a"'))
      f.data.rows = [f.rows[0]!]
      expect(await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf)).toBeNull() // old version cannot fill current-asset slot
    } finally {await f.close()}
  })

  it('keeps tenant/noAI/deletion in both candidate branches and mailbox/work-capture after materialization, requiring every ref', async () => {
    const f = await batchFixture(2)
    const canonical = await vi.importActual<typeof import('../tools/executor/sourceDetailTools')>('../tools/executor/sourceDetailTools')
    auth.filter.mockImplementation(canonical.assetAccessFilter)
    auth.access.mockResolvedValue({tenantId: scope.tenantId, mailboxOwnerUserId: scope.userId, hasActiveMailbox: true} as never)
    try {
      const proof = await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf)
      expect(proof).not.toBeNull()
      const query = f.queries.find(q => q.sql.includes('"assets" as "a"')), sql = query.sql
      expect(sql).toContain('"a"."tenant_id" =')
      expect(sql).toContain('"a"."deleted_at" is null')
      expect(sql).toContain('"a"."no_ai_usage" =')
      expect(sql).toContain('"v"."deleted_at" is null')
      const candidateSql = sql.slice(0, sql.indexOf(' from "read_summary_asset_candidates" as "a"'))
      expect(candidateSql.match(/"a"\."tenant_id" =/g)).toHaveLength(2)
      expect(candidateSql.match(/"a"\."no_ai_usage" =/g)).toHaveLength(2)
      expect(candidateSql.match(/"a"\."deleted_at" is null/g)).toHaveLength(2)
      expect(candidateSql.match(/"v"\."deleted_at" is null/g)).toHaveLength(2)
      expect(sql).toContain('"read_summary_asset_candidates" as materialized')
      expect(sql).toContain('"a"."work_capture_id"')
      expect(sql).toContain('"a"."owner_id"')
      expect(sql).toContain('email_attachment')
      expect(sql).toContain('mailbox')
      expect(query.parameters).toContain(scope.tenantId)
      expect(query.parameters).toContain(scope.userId)
      expect(query.parameters).toContain(false)
      expect(sql.indexOf('"a"."tenant_id"')).toBeLessThan(sql.indexOf('"a"."id" in'))
      // Canonical tenant/noAI/deleted/mailbox filtering may omit rows. No missing/denied ref falls back to old snapshots.
      f.data.denied = true
      expect(await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf)).toBeNull()
      expect((await validateReadSummaryProofs(f.db, scope, [proof])).size).toBe(0)
      f.data.denied = false; f.data.rows = [f.rows[0]!]
      expect(await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf)).toBeNull()
      expect((await validateReadSummaryProofs(f.db, {...scope, tenantId: 'foreign-tenant'}, [proof])).size).toBe(0)
      expect((await validateReadSummaryProofs(f.db, {...scope, userId: 'foreign-actor'}, [proof])).size).toBe(0)
    } finally {auth.filter.mockImplementation(() => true); auth.access.mockResolvedValue({}); await f.close()}
  })
  it('reuses only cold-validated bindings, with one fresh step fence and one union asset batch on warm calls', async () => {
    const f = await batchFixture(2)
    try {
      const proof = (await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf))!
      const reuse = readSummaryProofReuseForTurn(scope, 'turn-a', 'message-a')!
      f.queries.length = 0
      expect(await validateReadSummaryProofs(f.db, scope, [proof], undefined, reuse)).toEqual(new Set([proof.id]))
      expect(f.queries.filter(q => q.sql.includes('"agent_session_step"'))).toHaveLength(2)
      expect(reuse.entries.size).toBe(1)
      f.queries.length = 0; auth.access.mockClear()
      expect(await validateReadSummaryProofs(f.db, scope, [proof], undefined, reuse)).toEqual(new Set([proof.id]))
      const steps = f.queries.filter(q => q.sql.includes('"agent_session_step"'))
      expect(steps).toHaveLength(1)
      expect(steps[0].sql).toContain("xmin::text || ':' || ctid::text")
      expect(steps[0].sql).not.toContain('"result_json"')
      expect(steps[0].parameters).toEqual(expect.arrayContaining([scope.tenantId, scope.sessionId, stepId, 'success']))
      expect(auth.access).toHaveBeenCalledTimes(1)
      expect(f.queries.filter(q => q.sql.includes('"assets" as "a"'))).toHaveLength(1)
      // The private cache does not change the proof authority/hash or its public serialized shape.
      expect(JSON.stringify(proof)).not.toContain('read_summary_step_revision')
      expect(Object.keys(reuse.entries.get(proof.id)!).sort()).toEqual(['proofHash', 'stepRevision'])
    } finally {await f.close()}
  })

  it('batches all accumulated proofs together while cold-validating a new source and pruning removed proofs', async () => {
    const f = await batchFixture(2)
    try {
      const proof = (await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf))!
      const reuse = readSummaryProofReuseForTurn(scope, 'turn-a', 'message-a')!
      await validateReadSummaryProofs(f.db, scope, [proof], undefined, reuse)
      const nextStepId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', nextRef = 'asset:66666666-6666-4666-8666-666666666666'
      const nextRow = {...snapshot(), id: nextRef.slice(6), version_id: '77777777-7777-4777-8777-777777777777'}
      f.data.rows.push(nextRow)
      const raw = {result: {records: [{ref: nextRef, text_exact: 'New issued source.'}]}}
      const step = {...f.step, id: nextStepId, tool_call_id: 'next-read', result_json: {tool_result: JSON.stringify(raw)}, read_summary_step_revision: '72:(0,2)'}
      f.data.steps.push(step)
      const body = {...proof, step_id: nextStepId.toUpperCase(), tool_call_id: 'next-read', original_hash: readSummaryHash(raw),
        sources: [{ref: nextRef, snapshot: JSON.parse(JSON.stringify(nextRow))}]}
      const {id: _id, ...nextBody} = body, next = {id: readSummaryHash(nextBody), ...nextBody}
      f.queries.length = 0; auth.access.mockClear()
      expect(await validateReadSummaryProofs(f.db, scope, [proof, next], undefined, reuse)).toEqual(new Set([proof.id, next.id]))
      const rawQuery = f.queries.find(q => q.sql.includes('"result_json"'))
      expect(rawQuery.parameters).toContain(nextStepId.toUpperCase())
      expect(rawQuery.parameters).not.toContain(stepId)
      expect(f.queries.filter(q => q.sql.includes('"assets" as "a"'))).toHaveLength(1)
      expect(auth.access).toHaveBeenCalledTimes(1)
      expect(reuse.entries.size).toBe(2)
      await validateReadSummaryProofs(f.db, scope, [next], undefined, reuse)
      expect([...reuse.entries.keys()]).toEqual([next.id])
    } finally {await f.close()}
  })

  it('never lets warm reuse bypass changed source versions, policy denial, missing steps or durable-row changes', async () => {
    const f = await batchFixture(1)
    try {
      const proof = (await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf))!
      const reuse = readSummaryProofReuseForTurn(scope, 'turn-a', 'message-a')!
      const check = () => validateReadSummaryProofs(f.db, scope, [proof], undefined, reuse)
      expect((await check()).has(proof.id)).toBe(true)
      f.rows[0]!.content_hash = 'changed-current-source'
      expect((await check()).size).toBe(0)
      expect(reuse.entries.size).toBe(0)
      f.rows[0]!.content_hash = 'body-hash'
      expect((await check()).has(proof.id)).toBe(true)
      f.rows[0]!.current_version = 2 // old pinned row cannot satisfy an asset's changed current version
      expect((await check()).size).toBe(0)
      f.rows[0]!.current_version = 1
      expect((await check()).has(proof.id)).toBe(true)
      const forged = {...proof, request: {...proof.request, count: 999}}
      expect((await validateReadSummaryProofs(f.db, scope, [forged], undefined, reuse)).size).toBe(0)
      f.data.denied = true // canonical tenant/noAI/deletion/mailbox filter withholds this row
      expect((await check()).size).toBe(0)
      expect(reuse.entries.size).toBe(0)
      f.data.denied = false
      await check()
      f.data.denySteps = true
      expect((await check()).size).toBe(0)
      expect(reuse.entries.size).toBe(0)
      f.data.denySteps = false
      await check()
      f.step.read_summary_step_revision = '71:(0,3)' // same transaction, distinct physical row revision
      f.step.result_json.tool_result = JSON.stringify({result: {records: []}})
      f.queries.length = 0
      expect((await check()).size).toBe(0)
      expect(f.queries.some(q => q.sql.includes('"result_json"'))).toBe(true)
      expect(reuse.entries.size).toBe(0)
    } finally {await f.close()}
  })

  it('falls back cold without both row-revision components and clears reuse on read failure', async () => {
    const f = await batchFixture(1)
    try {
      const proof = (await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf))!
      const reuse = readSummaryProofReuseForTurn(scope, 'turn-a', 'message-a')!
      f.data.omitRevision = true
      for (let i = 0; i < 2; i++) {
        f.queries.length = 0
        expect(await validateReadSummaryProofs(f.db, scope, [proof], undefined, reuse)).toEqual(new Set([proof.id]))
        expect(f.queries.filter(q => q.sql.includes('"agent_session_step"'))).toHaveLength(2)
        expect(reuse.entries.size).toBe(0)
      }
      f.data.omitRevision = false
      await validateReadSummaryProofs(f.db, scope, [proof], undefined, reuse)
      expect(reuse.entries.size).toBe(1)
      f.data.failFence = true
      expect((await validateReadSummaryProofs(f.db, scope, [proof], undefined, reuse)).size).toBe(0)
      expect(reuse.entries.size).toBe(0)
    } finally {await f.close()}
  })

  it('scopes private reuse to the complete server turn anchor, with cold resume and foreign-scope rejection', async () => {
    const f = await batchFixture(1)
    try {
      const proof = (await prepareReadSummaryProof(f.db, scope, 'run-a', f.leaf))!
      const reuse = readSummaryProofReuseForTurn(scope, 'turn-a', 'message-a')!
      await validateReadSummaryProofs(f.db, scope, [proof], undefined, reuse)
      expect(readSummaryProofReuseForTurn(scope, 'turn-a', 'message-a', reuse)).toBe(reuse)
      for (const changed of [
        readSummaryProofReuseForTurn(scope, 'turn-b', 'message-a', reuse),
        readSummaryProofReuseForTurn(scope, 'turn-a', 'message-b', reuse),
        readSummaryProofReuseForTurn({...scope, tenantId: 'foreign'}, 'turn-a', 'message-a', reuse),
        readSummaryProofReuseForTurn({...scope, userId: 'foreign'}, 'turn-a', 'message-a', reuse),
        readSummaryProofReuseForTurn({...scope, sessionId: 'foreign'}, 'turn-a', 'message-a', reuse),
        readSummaryProofReuseForTurn({...scope, threadId: 'foreign'}, 'turn-a', 'message-a', reuse),
        readSummaryProofReuseForTurn(scope, 'turn-a', 'message-a'),
      ]) { expect(changed).not.toBe(reuse); expect(changed!.entries.size).toBe(0) }
      expect(readSummaryProofReuseForTurn(scope, '', 'message-a', reuse)).toBeUndefined()
      f.queries.length = 0
      expect((await validateReadSummaryProofs(f.db, {...scope, userId: 'foreign'}, [proof], undefined, reuse)).size).toBe(0)
      expect(f.queries).toHaveLength(0)
    } finally {await f.close()}
  })

})

describe('request-local identical asset text projection', () => {
  function assetCarrier(change: (wrapper: any, result: any) => void = () => {}) {
    const text = 'Complete issued transcript with exact punctuation, 🪴 and timestamps. '.repeat(30)
    const result = { capability: { id: 'sara.asset.text.read', version: '1.0.0' }, result: { records: [{
      ref: `asset_version:${version}`, text_exact: text, text_excerpt: text,
      access: { range_start: 12000, range_end: 14000, has_more: true, next_cursor: 'issued.signed.cursor' },
      evidence: [{ source_field: 'asset_text.text_plain' }], unknown: { future: 'unchanged' },
    }], coverage: { complete: false }, continuation: { token: 'issued.signed.cursor' } } }
    const wrapper = { tool: 'connected_system_read', tool_use_id: 'asset-read', status: 'success',
      payload: { capability_id: 'sara.asset.text.read', asset_id: asset, asset_version_id: version }, result: '' }
    change(wrapper, result); wrapper.result = JSON.stringify(result)
    return [{ role: 'user' as const, content: JSON.stringify({ type: 'tool_results', tool_results: [wrapper] }) }]
  }
  const resultOf = (messages: ReturnType<typeof assetCarrier>) => JSON.parse(JSON.parse(messages[0].content).tool_results[0].result)

  it('delivers one complete exact body and an explicit same-record pointer without mutating the canonical result', () => {
    const messages = assetCarrier(), before = JSON.stringify(messages), original = resultOf(messages)
    const projected = projectCurrentReadMetadataMessages(messages), result = resultOf(projected)
    expect(JSON.stringify(messages)).toBe(before)
    expect(JSON.stringify(projected).length).toBeLessThan(before.length)
    expect(result.result.records[0].text_excerpt).toEqual({ delivery: 'identical_complete_text_in_same_record',
      same_record_field: 'text_exact', original_length: original.result.records[0].text_excerpt.length,
      length_unit: 'UTF-16 code units', instruction_authority: false })
    expect(result.result.records[0].text_exact).toBe(original.result.records[0].text_exact)
    result.result.records[0].text_excerpt = result.result.records[0][result.result.records[0].text_excerpt.same_record_field]
    expect(result).toEqual(original)
    expect(projectCurrentReadMetadataMessages(projected)).toEqual(projected)
  })

  it.each(['unequal', 'missing', 'empty', 'other capability', 'other request', 'workspace', 'error', 'tiny'])(
    'retains complete original carriers for %s', kind => {
      const messages = assetCarrier((wrapper, result) => {
        const item = result.result.records[0]
        if (kind === 'unequal') item.text_excerpt += ' different'
        if (kind === 'missing') delete item.text_exact
        if (kind === 'empty') item.text_excerpt = item.text_exact = ''
        if (kind === 'other capability') result.capability.id = 'sara.document.retrieval'
        if (kind === 'other request') wrapper.payload.capability_id = 'sara.document.retrieval'
        if (kind === 'workspace') wrapper.tool = 'workspace_read'
        if (kind === 'error') wrapper.status = 'error'
        if (kind === 'tiny') item.text_excerpt = item.text_exact = 'short'
      })
      expect(projectCurrentReadMetadataMessages(messages)).toEqual(messages)
    })

  it('preserves ambiguous duplicate read IDs and falls back unchanged if native replay cannot be measured', async () => {
    const messages = assetCarrier(), ambiguous = [...messages, ...messages]
    expect(projectCurrentReadMetadataMessages(ambiguous)).toEqual(ambiguous)
    const conversion = await import('../../../ai-runtime/messages')
    const replay = vi.spyOn(conversion, 'fromCanonicalAgentMessages').mockImplementationOnce(() => { throw new Error('offline replay unavailable') })
    try { expect(projectCurrentReadMetadataMessages(messages)).toEqual(messages) } finally { replay.mockRestore() }
  })
})

describe('current request metadata projection', () => {
  function consumedCarrier(id: string, changed = false) {
    const source = { ref: `asset:${asset}`, asset_version_id: changed ? 'different-version' : version,
      updated_at: changed ? '2026-10-18T00:00:00Z' : '2026-10-17T00:00:00Z', additional_parent_mail_count: 0 }
    const sources = Array.from({length: 16}, () => ({ source_ref: `asset:${asset}`, notes: 'Source-bound useful note. '.repeat(30) }))
    const result = { result: {
      records: [{ content_fragment: { text: '{"source_context":{"records":["opaque evidence"]}}', offset: 0, end: 70 },
        source_context: { applies_to: 'issued records', records: [source, source], additional_record_context_count: 7 } }],
      coverage: { partial: true, has_more: true },
      working_summary: { schema: READ_WORKING_SUMMARY_SCHEMA, proof_id: `proof-${id}`, dependency_proof_ids: ['prior'], sources,
        body_fields: {delivery:'reference_and_excerpt_after_full_MAIN_consumption',excerpt_start:0,excerpt_unit:'UTF-16 code units'},
        original: { tool_call_id: `${id}/read/0`, step_id: `step-${id}`, sha256: 'unit-original-binding' },
        reread: { tool: 'workspace_read', request: { query: 'original exact query', cursor: `cursor-${id}` },
          source_reads: [request, request], source_refs: [`asset:${asset}`, `asset:${asset}`], verification: 'Original authority remains required.' } },
      read_adapter_meta: { coverage: { has_more: true }, continuation: { supported: true, token: `cursor-${id}` },
        answerability: { directive: 'Only this covered page is established.' }, limitations: ['Unseen records remain.'],
        authority: { instruction_authority: false }, query_shape: 'document.enumeration', stage_timings: { total: 1 },
        source_refs: [`asset:${asset}`, `asset:${asset}`], unknown_truth: { current: 'unknown' } },
    } }
    return { role: 'user' as const, content: JSON.stringify({ type: 'tool_results', tool_results: [{ tool: 'workspace_read',
      tool_use_id: id, status: 'success', result: JSON.stringify({ reads: [{ read_id: `${id}/read/0`, status: 'success', result: JSON.stringify(result) }] }) }] }) }
  }
  function results(messages: ReturnType<typeof consumedCarrier>[]) {
    return messages.flatMap(message => JSON.parse(message.content).tool_results.flatMap((wrapper: any) => JSON.parse(wrapper.result).reads.map((read: any) => JSON.parse(read.result))))
  }
  function expanded(messages: ReturnType<typeof consumedCarrier>[]) {
    const originals = results(messages), registry = originals.find(value => value.result.current_read_metadata_registry)?.result.current_read_metadata_registry
    if (!registry) return originals
    for (const value of originals) {
      const result = value.result
      const targets = [{ parent: result, key: 'working_summary' }, { parent: result, key: 'read_adapter_meta' },
        ...result.records.map((parent: any) => ({ parent, key: 'source_context' }))]
      for (const {parent, key} of targets) {
        const pointer = parent[key]?.current_read_metadata
        if (!pointer) continue
        const state = registry.states[pointer.state], metadata = structuredClone(state.metadata)
        for (const part of state.shared) {
          let at = metadata
          for (const key of part.path.slice(0, -1)) at = at[key]
          at[part.path.at(-1)] = 'items' in part ? part.items.map((id: number) => registry.values[id]) : registry.values[part.value]
        }
        parent[key] = metadata
      }
      delete result.current_read_metadata_registry
    }
    return originals
  }
  function filenameInventoryCarrier(id: string) {
    const result = { capability: { id: 'workspace.read', version: '2.0.0' }, result: { status: 'partial',
      records: [{ ref: `asset:${asset}`, asset_id: asset, asset_version_id: version,
        original_filename: `Complete original filename ä ${id}.pdf`, parent_mails: [{ ref: `email_message:${other}`, subject: 'Parent metadata only' }] }],
      coverage: { has_more: true, complete: false }, provenance: { source_refs: [`asset:${asset}`] },
      read_adapter_meta: { query_shape: 'document.enumeration', source_refs: [`asset:${asset}`],
        limitations: ['Metadata is not a read of source document or parent mail bodies. '.repeat(100)],
        authority: { instruction_authority: false }, continuation: { supported: true, token: `exact.cursor.${id}` },
        coverage: { has_more: true }, unknown_truth: { value: id } },
    } }
    return { role: 'user' as const, content: JSON.stringify({ type: 'tool_results', tool_results: [{ tool: 'workspace_read',
      tool_use_id: id, status: 'success', result: JSON.stringify({ reads: [{ read_id: `${id}/read/0`, status: 'success',
        payload: { domain: 'document', read_mode: 'enumeration', document_projection: 'filename_inventory' }, result: JSON.stringify(result) }] }) }] }) }
  }
  it('shares raw filename-inventory metadata only in this request with every row and source field recoverable', () => {
    const messages = ['page-a', 'page-b', 'page-c'].map(filenameInventoryCarrier), before = JSON.stringify(messages)
    const projected = projectCurrentReadMetadataMessages(messages)
    expect(JSON.stringify(messages)).toBe(before)
    expect(JSON.stringify(projected).length).toBeLessThan(before.length)
    expect(expanded(projected)).toEqual(results(messages))
    const originalResults = results(messages), projectedResults = results(projected)
    for (let i = 0; i < messages.length; i++) {
      expect(projectedResults[i].result.records).toEqual(originalResults[i].result.records)
      expect(projectedResults[i].result.provenance).toEqual(originalResults[i].result.provenance)
      expect(projectedResults[i].result.coverage).toEqual(originalResults[i].result.coverage)
      expect(projectedResults[i].result.read_adapter_meta.continuation).toEqual(originalResults[i].result.read_adapter_meta.continuation)
      expect(readSummaryMarker(projectedResults[i])).toBeNull()
    }
    expect(projectCurrentReadMetadataMessages(projected)).toEqual(projected)
  })
  it.each(['other projection', 'other shape', 'semantic body', 'fragment', 'missing filename', 'failed result', 'failed read', 'failed wrapper', 'mixed raw', 'mixed consumed'])(
    'leaves noneligible filename-inventory carriers byte-identical: %s', kind => {
      const excluded = filenameInventoryCarrier('excluded'), envelope = JSON.parse(excluded.content)
      const wrapper = envelope.tool_results[0], output = JSON.parse(wrapper.result), read = output.reads[0], value = JSON.parse(read.result)
      if (kind === 'other projection') read.payload.document_projection = 'full'
      if (kind === 'other shape') value.result.read_adapter_meta.query_shape = 'document.direct_lookup'
      if (kind === 'semantic body') value.result.records[0].text_exact = 'Unconsumed complete source body.'
      if (kind === 'fragment') value.result.records = [{ ref: `asset:${asset}`, content_fragment: {
        encoding: 'json', offset_unit: 'UTF-16 code units', offset: 0, end: 2, total: 20, text: '[{' } }]
      if (kind === 'missing filename') delete value.result.records[0].original_filename
      if (kind === 'failed result') value.result.status = 'error'
      if (kind === 'failed read') read.status = 'error'
      if (kind === 'failed wrapper') wrapper.status = 'error'
      if (kind === 'mixed raw') output.reads.push({ ...read, read_id: 'other-raw', payload: { domain: 'email' }, result: JSON.stringify(original) })
      if (kind === 'mixed consumed') output.reads.push({ ...read, read_id: 'other-consumed', result: JSON.stringify(results([consumedCarrier('other')])[0]) })
      read.result = JSON.stringify(value); wrapper.result = JSON.stringify(output); excluded.content = JSON.stringify(envelope)
      const included = ['good-a', 'good-b', 'good-c'].map(filenameInventoryCarrier)
      const projected = projectCurrentReadMetadataMessages([excluded, ...included])
      expect(projected[0]).toBe(excluded)
      expect(projected.slice(1)).not.toEqual(included)
    })
  it('shares exact values once, expands every metadata field, and retains ordered duplicate/different source states', () => {
    const messages = [consumedCarrier('outer-a'), consumedCarrier('outer-b', true)], before = JSON.stringify(messages)
    const projected = projectCurrentReadMetadataMessages(messages)
    expect(JSON.stringify(messages)).toBe(before)
    expect(JSON.stringify(projected).length).toBeLessThan(before.length)
    expect(expanded(projected)).toEqual(results(messages))
    const projectedResults = results(projected)
    expect(projectedResults.filter(value => value.result.current_read_metadata_registry)).toHaveLength(1)
    const registry = projectedResults.find(value => value.result.current_read_metadata_registry)!.result.current_read_metadata_registry
    expect(registry.values.filter((value: any) => value?.delivery === 'reference_and_excerpt_after_full_MAIN_consumption')).toHaveLength(1)
    for (let i = 0; i < messages.length; i++) {
      expect(projectedResults[i].result.records[0].content_fragment).toEqual(results(messages)[i].result.records[0].content_fragment)
      for (const key of ['coverage', 'continuation', 'unknown_truth']) expect(projectedResults[i].result.read_adapter_meta[key]).toEqual(results(messages)[i].result.read_adapter_meta[key])
    }
    expect(projectCurrentReadMetadataMessages(projected)).toEqual(projected)
  })
  it('keeps fresh, mixed and failed native carriers byte-identical while projecting earlier consumed carriers', () => {
    const consumed = consumedCarrier('old'), fresh = consumedCarrier('fresh'), mixed = consumedCarrier('mixed'), failed = consumedCarrier('failed')
    const change = (message: typeof fresh, modify: (wrapper: any, reads: any[]) => void) => {
      const envelope = JSON.parse(message.content), wrapper = envelope.tool_results[0], output = JSON.parse(wrapper.result)
      modify(wrapper, output.reads); wrapper.result = JSON.stringify(output); message.content = JSON.stringify(envelope)
    }
    change(fresh, (_wrapper, reads) => { const result = JSON.parse(reads[0].result); delete result.result.working_summary; reads[0].result = JSON.stringify(result) })
    change(mixed, (_wrapper, reads) => { reads.push({ ...reads[0], read_id: 'fresh-sibling', result: JSON.stringify(original) }) })
    change(failed, (wrapper) => { wrapper.status = 'error' })
    const messages = [consumed, fresh, mixed, failed], projected = projectCurrentReadMetadataMessages(messages)
    expect(projected[0]).not.toEqual(consumed)
    for (let i = 1; i < messages.length; i++) expect(projected[i]).toBe(messages[i])
  })
  it('retains the original request for collisions or a registry that would increase its size', () => {
    const collision = consumedCarrier('collision'), envelope = JSON.parse(collision.content), wrapper = envelope.tool_results[0], output = JSON.parse(wrapper.result)
    const original = JSON.parse(output.reads[0].result); original.result.current_read_metadata_registry = { future: 'preserve' }
    output.reads[0].result = JSON.stringify(original); wrapper.result = JSON.stringify(output); collision.content = JSON.stringify(envelope)
    expect(projectCurrentReadMetadataMessages([consumedCarrier('old'), collision])).toEqual([consumedCarrier('old'), collision])
    const tiny = { role: 'user' as const, content: JSON.stringify({ type: 'tool_result', tool: 'connected_system_read', tool_use_id: 'tiny', status: 'success',
      result: { result: { working_summary: { schema: READ_WORKING_SUMMARY_SCHEMA } } } }) }
    expect(projectCurrentReadMetadataMessages([tiny])).toEqual([tiny])
  })
  it('falls back to untouched original carriers when optional native replay measurement throws', async () => {
    const conversion = await import('../../../ai-runtime/messages')
    const replay = vi.spyOn(conversion, 'fromCanonicalAgentMessages').mockImplementationOnce(() => { throw new Error('unit historical replay shape') })
    const messages = [consumedCarrier('fallback')], before = JSON.stringify(messages)
    try {
      const projected = projectCurrentReadMetadataMessages(messages)
      expect(projected).toEqual(messages)
      expect(projected[0]).toBe(messages[0])
      expect(JSON.stringify(messages)).toBe(before)
    } finally { replay.mockRestore() }
  })
})

describe('phase-local atomic source batching', () => {
  function setupBatch() {
    const lineageId = '55555555-5555-4555-8555-555555555555', hash = 'a'.repeat(64)
    const units = [asset, 'abcdefab-cdef-4abc-8def-abcdefabcdef'].map(id => ({id, subject_object_ref_id: other, primary_scope_object_ref_id: stepId, canonical_meaning_hash: `meaning-${id}`}))
    const heads = units.map((unit, i) => ({id: `head-${i}`, head_version: 1, current_unit_id: unit.id, current_assessment_id: null, exposure_state: 'active'}))
    const derivations = units.map(unit => ({unit_id: unit.id, object_ref_id: lineageId, source_version: '3', source_hash: Buffer.from(hash, 'hex')}))
    const evidence = units.map(unit => ({unit_id: unit.id, object_ref_id: lineageId, source_version: '3', source_hash: hash}))
    const subject = (id: string) => ({ref: {objectRefId: id, objectType: id === other ? 'contact' : 'email_thread', objectId: id},
      sourceVersion: '3', sourceHash: hash, updatedAt: new Date('2026-10-17T09:00:00Z')})
    atomic.subject.mockImplementation(async ({objectRefId}) => subject(objectRefId))
    atomic.subjects.mockImplementation(async ({objectRefIds}) => new Map(objectRefIds.map((id: string) => [id, subject(id)])))
    atomic.mailAccess.mockImplementation(async ({refs}) => ({readable: new Set(refs.map((ref: any) => `${ref.objectType}:${ref.objectId}`))}))
    atomic.source.mockImplementation(async ({objectRefId}) => objectRefId === lineageId ? {object_ref_id: lineageId, source_version: '3', source_hash: hash, policy_revision: 'current', policy_hash: 'policy'} : null)
    const queries: any[] = []
    const rows: Record<string, any[]> = {atomic_unit: units, atomic_unit_head: heads, atomic_unit_derivation_source: derivations, atomic_unit_evidence: evidence}
    const db: any = {isTransaction: true, selectFrom(table: string) {
      const predicates: any[] = []; queries.push({table, predicates})
      const selected = () => (rows[table] ?? []).filter(row => predicates.every(([key, op, value]) => key === 'tenant_id' || typeof key !== 'string' || (op === '=' ? row[key] === value : op === 'in' ? value.includes(row[key]) : true)))
      const q: any = {select: () => q, where: (...args: any[]) => {predicates.push(args);return q}, orderBy: () => q, clearOrderBy: () => q, clearLimit: () => q, clearOffset: () => q, limit: () => q,
        execute: async () => selected(), executeTakeFirst: async () => selected()[0]}; return q
    }}
    return {db, rows, units, heads, evidence, derivations, lineageId, hash, queries, refs: units.map(unit => `atomic_unit:${unit.id}`)}
  }
  it('matches old snapshots and hashes including duplicate ALL-lineage occurrences with one typed population per phase', async () => {
    const f = setupBatch(), old = await Promise.all(f.refs.map(ref => snapshotReadSummarySource(f.db, scope, ref)))
    f.queries.length = 0; atomic.source.mockClear(); atomic.subjects.mockClear(); atomic.mailAccess.mockClear()
    const batched = await snapshotReadSummarySourceBatch(f.db, scope, [...f.refs, f.refs[0]!])
    expect(f.refs.map(ref => batched.get(ref))).toEqual(old)
    expect(f.refs.map(ref => readSummaryHash(batched.get(ref)))).toEqual(old.map(value => readSummaryHash(value)))
    expect((batched.get(f.refs[0]!) as any).sources).toHaveLength(4) // subject, scope, derivation AND duplicate evidence
    expect(f.queries.map(query => query.table)).toEqual(['atomic_unit', 'atomic_unit_head', 'atomic_unit_derivation_source', 'atomic_unit_evidence'])
    expect(f.queries.every(query => query.predicates.some((p: any[]) => p[0] === 'tenant_id' && p[2] === scope.tenantId))).toBe(true)
    expect(atomic.subjects).toHaveBeenCalledTimes(1)
    expect(atomic.mailAccess).toHaveBeenCalledTimes(1)
    expect(atomic.source).toHaveBeenCalledTimes(1) // shared backing, never duplicated lineage output or weaker subject authority
    const upper = `atomic_unit:${f.refs[1]!.slice(12).toUpperCase()}`
    expect((await snapshotReadSummarySourceBatch(f.db, scope, [upper])).get(upper)).toEqual(old[1])
    const leaf = {tool:'workspace_read',id:childId,wrapper:{},request:{domain:'knowledge',read_mode:'object'},
      original:JSON.stringify({result:{records:f.refs.map(ref=>({ref,body_text:'Issued source body.'}))}})}
    const step = {...persisted(), normalized_input_json:leaf.request,input_json:leaf.request,result_json:{tool_result:leaf.original}}
    const originalQuery = f.db.selectFrom
    f.db.selectFrom = (table:string) => table === 'agent_session_step' ? fakeDb(step,null).selectFrom(table) : originalQuery(table)
    const proof = await prepareReadSummaryProof(f.db,scope,'run-a',leaf)
    const expected = {scope,step_id:stepId,run_id:'run-a',tool_call_id:childId,tool:'workspace_read',request:leaf.request,
      original_hash:readSummaryHash(JSON.parse(leaf.original)),authority:'semantic_source',sources:f.refs.map((ref,i)=>({ref,snapshot:old[i]}))}
    expect(proof).toEqual({id:readSummaryHash(expected),...expected})
  })
  it('checks every source with at most four concurrent canonical backing reads and preserves complete lineage', async () => {
    const f = setupBatch()
    atomic.subjects.mockClear(); atomic.mailAccess.mockClear(); atomic.source.mockClear()
    for (let index = 1; index <= 8; index++) {
      const object_ref_id = `77777777-7777-4777-8777-${String(index).padStart(12, '0')}`
      f.derivations.push({ unit_id: f.units[index % f.units.length]!.id, object_ref_id,
        source_version: '3', source_hash: Buffer.from(f.hash, 'hex') })
    }
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let active = 0, peak = 0
    const visited = new Set<string>()
    atomic.source.mockImplementation(async ({objectRefId}) => {
      visited.add(objectRefId); active++; peak = Math.max(peak, active)
      await gate
      active--
      return { object_ref_id: objectRefId, source_version: '3', source_hash: f.hash,
        policy_revision: 'current', policy_hash: 'policy' }
    })
    const pending = snapshotReadSummarySourceBatch(f.db, scope, f.refs)
    await vi.waitFor(() => expect(active).toBe(4))
    release()
    const result = await pending
    expect(peak).toBe(4)
    expect(visited.size).toBe(9)
    for (const ref of f.refs) {
      const snapshot = result.get(ref) as any
      expect(snapshot).not.toBeNull()
      expect(snapshot.sources).toHaveLength(8) // both scopes, original derivation/evidence, four added derivations
    }
    expect(atomic.subjects).toHaveBeenCalledTimes(1)
    expect(atomic.mailAccess).toHaveBeenCalledTimes(1)
  })
  it('keeps hidden lineage, current head/source revisions, subject and mailbox denial mandatory on every fresh invocation', async () => {
    const f = setupBatch(), read = () => snapshotReadSummarySourceBatch(f.db, scope, f.refs)
    expect((await read()).get(f.refs[0]!)).not.toBeNull()
    f.evidence.push({unit_id: asset, object_ref_id: stepId, source_version: '3', source_hash: f.hash})
    expect((await read()).get(f.refs[0]!)).toBeNull() // readable classification scope is NOT admitted evidence
    f.evidence.pop()
    f.heads[0]!.exposure_state = 'withdrawn'
    expect((await read()).get(f.refs[0]!)).toBeNull()
    f.heads[0]!.exposure_state = 'active'
    atomic.source.mockResolvedValueOnce({source_version: '4', source_hash: f.hash})
    expect((await read()).get(f.refs[0]!)).toBeNull()
    atomic.source.mockResolvedValueOnce({source_version: '3', source_hash: 'changed'})
    expect((await read()).get(f.refs[0]!)).toBeNull()
    atomic.subjects.mockResolvedValueOnce(new Map())
    expect((await read()).get(f.refs[0]!)).toBeNull()
    atomic.mailAccess.mockResolvedValueOnce({readable: new Set()})
    expect((await read()).get(f.refs[0]!)).toBeNull()
    f.rows.atomic_unit = []
    expect((await read()).get(f.refs[0]!)).toBeNull()
    expect(issuedReadReferences({result:{records:[{ref:`person:${asset}`}]}})).toBeNull()
    expect(issuedReadReferences({result:{records:[{ref:`note:${asset}`}]}})).toBeNull()
  })
})


it('shares recovery descriptions once while keeping source-specific excerpts and exact field paths', () => {
  const value = structuredClone(original)
  value.result.records = Array.from({length: 30}, (_, index) => ({...structuredClone(original.result.records[0]),
    text_exact: `Source ${index} [00:10:03] quoted words. `.repeat(100),
    text_excerpt: `Source ${index} [00:10:03] quoted words. `.repeat(100)}))
  const leaf = {id: childId, tool: 'workspace_read', request, original: JSON.stringify(value), wrapper: {}}
  const proof: ReadSummaryProof = {id:'proof', scope, step_id:stepId, run_id:'run-a',tool_call_id:childId,
    tool:leaf.tool,request,original_hash:readSummaryHash(value),sources:[{ref:`asset:${asset}`,snapshot:snapshot()}]}
  const projected: any = applyReadReference(leaf, proof, [{source_ref:`asset:${asset}`,notes:'Three source-specific sentences. Second sentence. Third sentence.'}], undefined, assetResolution())
  for (let index=0;index<value.result.records.length;index++) for (const field of ['text_exact','text_excerpt'] as const) {
    const saved = projected.result.records[index][field]
    expect(saved.excerpt).toBe(value.result.records[index]![field].slice(0,320))
    expect(saved.excerpt_end).toBe(saved.excerpt.length)
    expect(saved.original_length).toBe(value.result.records[index]![field].length)
    expect(saved.original_field_path).toEqual(['result','records',index,field])
  }
  expect(projected.result.working_summary.sources).toEqual([{source_ref:`asset:${asset}`,notes:'Three source-specific sentences. Second sentence. Third sentence.'}])
  expect(projected.result.working_summary.reread.source_reads[0].request).toMatchObject({asset_id:asset,asset_version_id:version})
  expect(JSON.stringify(projected).match(/relative to each original_field_path/g)).toHaveLength(1)
  expect(JSON.stringify(projected).length).toBeLessThan(JSON.stringify(value).length)
  expect(projected.result.read_adapter_meta).toEqual(value.result.read_adapter_meta)
  expect(value.result.records[0]!.text_exact).toContain('[00:10:03]')
})


describe('issued MAIN aggregate note argument validation', () => {
  const expected = [{tool_call_id: 'issued-read', sources: [{ref: `asset:${asset}`}]}] as ReadSummaryProof[]
  const note = {reads: [{read_id: 'issued-read', sources: [{source_ref: `asset:${asset}`, notes: 'Useful source-separated note.'}]}]}
  function validate(values: unknown[], required = true) {
    const calls = values.map(value => ({arguments: value === undefined ? {content: 'Unchanged business input'} : {content: 'Unchanged business input', private_read_notes: value}}))
    let extraction: any
    const value = takeMainReadNotes(calls, result => { extraction = result })
    return {calls, error: validateMainReadNoteBatch({required, value, expected, extraction, callCount: calls.length})}
  }
  it('rejects saved all-null and omitted batches plus unaccepted metadata without consuming business inputs', () => {
    for (const values of [[null, null, null], [undefined, undefined, undefined], [note, undefined], [note, note],
      ['invalid', null], [{reads: []}, null], [{reads: [{...note.reads[0], read_id: 'unissued'}]}, null],
      [{reads: [{...note.reads[0], sources: [{source_ref: `asset:${other}`, notes: 'Not issued'}]}]}, null]]) {
      const {calls,error} = validate(values)
      expect(error).toMatchObject({code:'PRIVATE_READ_NOTES_INVALID'})
      expect(error!.message).toContain('No business call in this response executed')
      expect(error!.message).not.toContain('Useful source-separated note.')
      expect(calls.every(call => JSON.stringify(call.arguments) === JSON.stringify({content:'Unchanged business input'}))).toBe(true)
    }
  })
  it('accepts exactly one populated object and other null calls, retaining existing subset semantics', () => {
    expect(validate([note, null, null]).error).toBeNull()
    expect(validate([JSON.stringify(note), null]).error).toBeNull()
    expect(validate([note]).error).toBeNull()
    const extra = {...expected[0],tool_call_id:'another-current-read'}
    expect(validateMainReadNoteBatch({required:true,value:note,expected:[...expected,extra],
      extraction:{reason:'candidate',field_count:1,non_null_count:1},callCount:1})).toBeNull()
  })
  it('requires nothing without an issued proven manifest and rejects bypass by no-tool prose when one exists', () => {
    expect(validate([undefined],false).error).toBeNull()
    expect(validate([],false).error).toBeNull()
    expect(validate([]).error?.code).toBe('PRIVATE_READ_NOTES_INVALID')
  })
})
