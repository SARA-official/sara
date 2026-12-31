import { describe, expect, it } from 'vitest'
import { encodeReadOffsetCursor, decodeReadOffsetCursor, readCursorBinding, ReadCursorStaleError } from '../../../../services/read-adapters/ReadAdapter'
import {
  hydrateReferenceStore,
  mergePrincipalMailRead,
  rememberKnowledgePageCursor,
  resolveKnowledgePageCursor,
  rememberWebSource,
  rememberWorkspaceSource,
  selectLatestRuntimeReferenceEntry,
  serializeReferenceStore,
  CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA,
  type CanonicalAgentToolReferenceStore,
} from './references'

function createStore(): CanonicalAgentToolReferenceStore {
  return {
    calendarEventRefsById: new Map(),
    calendarEventIdsByRef: new Map(),
    calendarRefsById: new Map(),
    calendarIdsByRef: new Map(),
    calendarSeriesRefsByKey: new Map(),
    calendarSeriesKeysByRef: new Map(),
    webSources: [],
    workspaceSources: [],
    currentTurnWebSources: [],
    currentTurnWorkspaceSources: [],
    latestEvidenceResearch: null,
  }
}

describe('Canonical-agent runtime reference snapshots', () => {
  it('does not treat an empty reader id as a known conflicting principal', () => {
    const store = createStore()
    mergePrincipalMailRead(store, { authUserId: '   ' })
    mergePrincipalMailRead(store, { authUserId: 'known-reader' })
    expect(store.principalMailRead).toEqual({ authUserId: 'known-reader', legacyUnconfirmed: true })
  })

  it('deduplicates and bounds in-memory workspace references', () => {
    const input = { referenceStore: createStore() } as any

    for (let index = 0; index < 120; index += 1) {
      rememberWorkspaceSource(input, {
        title: `Source ${index}`,
        kind: 'email',
        entity_id: `message-${index}`,
        description: 'd'.repeat(1_000),
        evidence_ids: Array.from({ length: 30 }, (_, evidenceIndex) => `ev-${evidenceIndex}`),
        tool: 'evidence_research_start',
      })
    }
    rememberWorkspaceSource(input, {
      title: 'Source 119',
      kind: 'email',
      entity_id: 'message-119',
      tool: 'evidence_research_start',
    })

    expect(input.referenceStore.workspaceSources).toHaveLength(96)
    expect(input.referenceStore.workspaceSources[0].entity_id).toBe('message-24')
    expect(input.referenceStore.workspaceSources.at(-1).evidence_ids).toHaveLength(12)
    expect(input.referenceStore.workspaceSources.at(-1).description).toHaveLength(320)
  })

  it('preserves workspace_read as the source tool when references are hydrated', () => {
    const input = { referenceStore: createStore() } as any
    const sourceRef = 'email_message:message-1'
    rememberWorkspaceSource(input, {
      title: 'Project update',
      kind: 'email_message',
      entity_type: 'email_message',
      entity_id: sourceRef,
      evidence_ids: [sourceRef],
      tool: 'workspace_read',
      purpose: 'result',
    })

    const hydrated = createStore()
    hydrateReferenceStore(hydrated, [serializeReferenceStore(input.referenceStore)])

    expect(hydrated.workspaceSources).toEqual([
      expect.objectContaining({
        entity_id: sourceRef,
        evidence_ids: [sourceRef],
        tool: 'workspace_read',
        purpose: 'result',
      }),
    ])
  })

  it('serializes one bounded canonical snapshot without copying report Markdown', () => {
    const store = createStore()
    store.principalMailRead = {
      authUserId: null, legacyUnconfirmed: true, conflictingReaders: true,
      legacyReReadAt: '2026-10-24T06:24:00.000Z',
    }
    for (let index = 0; index < 2_000; index += 1) {
      const ref = `event-${index}-${'r'.repeat(200)}`
      const id = `event-id-${index}-${'i'.repeat(1_000)}`
      store.calendarEventIdsByRef.set(ref, id)
      store.calendarEventRefsById.set(id, ref)
    }
    store.workspaceSources = Array.from({ length: 200 }, (_, index) => ({
      title: `Workspace source ${index}`,
      url: `https://example.com/${index}/${'x'.repeat(1_000)}`,
      kind: 'document',
      entity_id: `asset-${index}`,
      evidence_ids: Array.from(
        { length: 20 },
        (_, evidenceIndex) => `evidence-${index}-${evidenceIndex}-${'y'.repeat(100)}`
      ),
      description: 'description'.repeat(100),
      tool: 'evidence_research_start' as const,
    }))
    store.latestEvidenceResearch = {
      title: 'Large evidence dossier',
      report_markdown: '# Report\n'.repeat(100_000),
      short_conclusion: 'Conclusion',
      sources: store.workspaceSources,
    }

    const snapshot = serializeReferenceStore(store)
    const serialized = JSON.stringify(snapshot)

    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(65_000)
    expect(snapshot).toMatchObject({
      schema: CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA,
      snapshot_kind: 'canonical',
      latest_evidence_research: {
        title: 'Large evidence dossier',
        report_storage: 'originating_tool_result',
      },
    })
    expect(serialized).not.toContain('report_markdown')
    expect(snapshot.principal_mail_read).toEqual({
      auth_user_id: null, unconfirmed_legacy_mail: true, conflicting_readers: true,
      legacy_reread_at: '2026-10-24T06:24:00.000Z',
    })
    const restored = createStore()
    hydrateReferenceStore(restored, [snapshot])
    expect(restored.principalMailRead).toEqual(store.principalMailRead)
  })

  it.each([false, true])('keeps a known reader when unknown legacy evidence comes first=%s', (unknownFirst) => {
    const store = createStore()
    const known = { principal_mail_read: { auth_user_id: 'known-foreign-reader' } }
    const unknown = { principal_mail_read: { auth_user_id: null } }
    hydrateReferenceStore(store, unknownFirst ? [unknown, known] : [known, unknown])
    expect(store.principalMailRead).toEqual({ authUserId: 'known-foreign-reader', legacyUnconfirmed: true })
  })

  it('never converts wholly unnamed legacy evidence into the current reader', () => {
    const store = createStore()
    hydrateReferenceStore(store, [{ principal_mail_read: {} }, { principal_mail_read: { auth_user_id: null } }])
    expect(store.principalMailRead).toEqual({ authUserId: null, legacyUnconfirmed: true })
  })

  it('keeps distinct known readers conflicting through later merges and recovery', () => {
    const store = createStore()
    hydrateReferenceStore(store, [
      { principal_mail_read: { auth_user_id: 'reader-one' } },
      { principal_mail_read: { auth_user_id: 'reader-two' } },
      { principal_mail_read: { auth_user_id: 'reader-one' } },
    ])
    expect(store.principalMailRead).toMatchObject({ authUserId: null, conflictingReaders: true })
    const recovered = createStore()
    hydrateReferenceStore(recovered, [serializeReferenceStore(store),
      { principal_mail_read: { auth_user_id: 'reader-two' } }])
    expect(recovered.principalMailRead).toMatchObject({ authUserId: null, conflictingReaders: true })
  })

  it('round-trips the legacy reread marker and preserves its latest valid timestamp', () => {
    const store = createStore()
    mergePrincipalMailRead(store, { authUserId: null, legacyUnconfirmed: true,
      legacyReReadAt: '2026-10-24T06:24:00.000Z' })
    mergePrincipalMailRead(store, { authUserId: 'known-reader', legacyReReadAt: 'not-a-date' })
    mergePrincipalMailRead(store, { authUserId: 'known-reader', legacyReReadAt: '2026-10-23T06:24:00.000Z' })
    const snapshot = serializeReferenceStore(store)
    expect(snapshot.principal_mail_read).toEqual({ auth_user_id: 'known-reader',
      unconfirmed_legacy_mail: true, legacy_reread_at: '2026-10-24T06:24:00.000Z' })
    const restored = createStore()
    hydrateReferenceStore(restored, [snapshot])
    expect(restored.principalMailRead).toEqual(store.principalMailRead)
  })

  it('retains reader evidence even on an unchanged pointer without replaying its sources', () => {
    const store = createStore()
    hydrateReferenceStore(store, [{ schema: CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA,
      snapshot_kind: 'unchanged', principal_mail_read: { auth_user_id: 'known-foreign-reader' },
      workspace_sources: [{title: 'Do not replay', kind: 'email'}] }])
    expect(store.principalMailRead).toEqual({authUserId: 'known-foreign-reader'})
    expect(store.workspaceSources).toEqual([])
  })

  it('selects only the newest canonical snapshot and skips unchanged pointers', () => {
    const legacy = { workspace_sources: [{ title: 'Legacy', kind: 'email' }] }
    const canonical = {
      schema: CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA,
      snapshot_kind: 'canonical',
      canonical_snapshot_hash: 'hash-one',
      workspace_sources: [{ title: 'Canonical', kind: 'email' }],
    }
    const pointer = {
      schema: CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA,
      snapshot_kind: 'unchanged',
      canonical_snapshot_hash: 'hash-one',
    }

    expect(selectLatestRuntimeReferenceEntry([legacy, canonical, pointer])).toEqual([canonical])
    expect(selectLatestRuntimeReferenceEntry([legacy, { workspace_sources: [] }])).toEqual([
      { workspace_sources: [] },
    ])
  })

  it('does not multiply a canonical snapshot across repeated unchanged turns', () => {
    const canonical = {
      schema: CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA,
      snapshot_kind: 'canonical',
      canonical_snapshot_hash: 'hash-one',
      workspace_sources: [{ title: 'Canonical', kind: 'email', entity_id: 'message-1' }],
    }
    const repeatedPointers = Array.from({ length: 500 }, () => ({
      schema: CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA,
      snapshot_kind: 'unchanged',
      canonical_snapshot_hash: 'hash-one',
    }))

    expect(selectLatestRuntimeReferenceEntry([canonical, ...repeatedPointers])).toEqual([canonical])
    const store = createStore()
    hydrateReferenceStore(
      store,
      selectLatestRuntimeReferenceEntry([canonical, ...repeatedPointers])
    )
    expect(store.workspaceSources).toHaveLength(1)
  })

  it('hydrates legacy snapshots without multiplying duplicate references', () => {
    const store = createStore()
    const legacy = {
      web_sources: [
        {
          title: 'Page',
          url: 'https://example.com/page',
          source: 'Example',
          tool: 'web_page_read',
        },
      ],
      workspace_sources: [
        {
          title: 'Invoice',
          kind: 'invoice',
          entity_id: 'invoice-1',
          tool: 'connected_system_read',
        },
      ],
      latest_evidence_research: {
        title: 'Legacy dossier',
        report_markdown: '# Legacy report',
        sources: [],
      },
    }

    hydrateReferenceStore(store, [legacy, legacy])

    expect(store.webSources).toHaveLength(1)
    expect(store.workspaceSources).toEqual([
      expect.objectContaining({
        title: 'Invoice',
        entity_id: 'invoice-1',
        tool: 'connected_system_read',
      }),
    ])
    expect(store.latestEvidenceResearch?.report_markdown).toBe('# Legacy report')
    expect(store.currentTurnWebSources).toEqual([])
    expect(store.currentTurnWorkspaceSources).toEqual([])
  })

  it('tracks re-observed sources for only the current turn without serializing that view', () => {
    const store = createStore()
    const input = { referenceStore: store } as any
    hydrateReferenceStore(store, [
      {
        web_sources: [
          {
            title: 'Historical page',
            url: 'https://example.com/history',
            source: 'Example',
            tool: 'web_page_read',
          },
        ],
        workspace_sources: [
          {
            title: 'Historical invoice',
            kind: 'invoice',
            entity_id: 'invoice-1',
            tool: 'connected_system_read',
          },
        ],
      },
    ])

    expect(store.currentTurnWebSources).toEqual([])
    expect(store.currentTurnWorkspaceSources).toEqual([])

    rememberWebSource(input, {
      title: 'Historical page read again',
      url: 'https://example.com/history',
      source: 'Example',
      tool: 'web_page_read',
      evidence_level: 'page_content',
    })
    rememberWorkspaceSource(input, {
      title: 'Historical invoice',
      kind: 'invoice',
      entity_id: 'invoice-1',
      tool: 'connected_system_read',
    })

    expect(store.currentTurnWebSources).toEqual([
      expect.objectContaining({
        url: 'https://example.com/history',
        evidence_level: 'page_content',
      }),
    ])
    expect(store.currentTurnWorkspaceSources).toEqual([
      expect.objectContaining({ entity_id: 'invoice-1' }),
    ])
    expect(JSON.stringify(serializeReferenceStore(store))).not.toContain('currentTurn')
  })
})


describe('exact knowledge page receipt aliases', () => {
  const brokerRunId = '12345678-1234-4234-8234-123456789abc'
  const scope = { tenantId: 'tenant', actorId: 'actor', runId: 'run' }
  const token = 'synthetic.signed-page-token.exact-bytes='
  const inputFor = (store: CanonicalAgentToolReferenceStore) => ({ tenantId: scope.tenantId,
    userId: scope.actorId, runtime: { runId: scope.runId, toolCallId: 'outer:leaf:1' }, referenceStore: store } as any)
  const receipt = (query_shape = 'knowledge.object_page') => ({ broker_run_id: brokerRunId,
    result: { status: 'partial', read_adapter_meta: { query_shape, limitations: ['Original coverage limitation.'], coverage: { has_more: true },
      continuation: { supported: true, token } } } })

  it('copies only an issued page token exactly, preserving all authority through restore', () => {
    const store = createStore()
    const issued = receipt()
    const before = structuredClone(issued)
    rememberKnowledgePageCursor(inputFor(store), issued)
    expect(issued.result.read_adapter_meta.limitations).toEqual([
      expect.stringContaining(`knowledge_cursor=${brokerRunId}`), ...before.result.read_adapter_meta.limitations,
    ])
    expect(issued.result.read_adapter_meta.limitations[0]).toContain('knowledge.object_page')
    expect(issued.result.read_adapter_meta.limitations[0]).toContain('returned-row DETAIL only')
    expect(issued.result.read_adapter_meta.continuation).toEqual(before.result.read_adapter_meta.continuation)
    expect(issued.result.read_adapter_meta.coverage).toEqual(before.result.read_adapter_meta.coverage)
    expect(resolveKnowledgePageCursor(store, scope, brokerRunId)).toEqual({ kind: 'resolved', token })
    const snapshot = serializeReferenceStore(store)
    const restored = createStore()
    hydrateReferenceStore(restored, [snapshot])
    expect(resolveKnowledgePageCursor(restored, scope, brokerRunId)).toEqual({ kind: 'resolved', token })
    for (const key of ['tenantId', 'actorId', 'runId']) {
      expect(resolveKnowledgePageCursor(restored, { ...scope, [key]: 'foreign' }, brokerRunId)).toEqual({ kind: 'unavailable' })
    }
    expect(resolveKnowledgePageCursor(restored, scope, '12345678-1234-4234-8234-ffffffffffff')).toEqual({ kind: 'unavailable' })
    expect(resolveKnowledgePageCursor(restored, scope, token + 'tampered')).toEqual({ kind: 'raw' })
  })

  it('keeps the original HMAC, selector and revision guards after exact alias resolution', () => {
    const store = createStore()
    const now = Date.parse('2026-09-25T08:00:00.000Z')
    const claims = { scope: { tenantId: scope.tenantId, actorId: scope.actorId }, adapter: 'knowledge' as const,
      shape: 'knowledge.object_page', binding: readCursorBinding(['synthetic selected subject']), revision: 'revision-1', now }
    const signed = encodeReadOffsetCursor({ ...claims, position: { offset: 57, character: 0 } })
    const issued = receipt()
    issued.result.read_adapter_meta.continuation.token = signed
    rememberKnowledgePageCursor(inputFor(store), issued)
    const resolved = resolveKnowledgePageCursor(store, scope, brokerRunId)
    expect(resolved.kind).toBe('resolved')
    if (resolved.kind !== 'resolved') throw new Error('expected exact receipt')
    expect(decodeReadOffsetCursor({ ...claims, token: resolved.token, field: 'knowledge_cursor' })).toEqual({ offset: 57, character: 0 })
    expect(() => decodeReadOffsetCursor({ ...claims, binding: readCursorBinding(['another selector']), token: resolved.token, field: 'knowledge_cursor' })).toThrow(ReadCursorStaleError)
    expect(() => decodeReadOffsetCursor({ ...claims, revision: 'revision-2', token: resolved.token, field: 'knowledge_cursor' })).toThrow(ReadCursorStaleError)
    const [version, body, signature] = signed.split('.')
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    payload.s = 'knowledge.atomic_record'
    const tampered = `${version}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${signature}`
    expect(resolveKnowledgePageCursor(store, scope, tampered)).toEqual({ kind: 'raw' })
    expect(() => decodeReadOffsetCursor({ ...claims, token: tampered, field: 'knowledge_cursor' })).toThrow(ReadCursorStaleError)
  })

  it('never registers detail cursors, failed receipts or incomplete authority', () => {
    const store = createStore()
    for (const shape of ['knowledge.atomic_record', 'knowledge.historical_record']) {
      rememberKnowledgePageCursor(inputFor(store), receipt(shape))
    }
    rememberKnowledgePageCursor({ ...inputFor(store), userId: null }, receipt())
    rememberKnowledgePageCursor(inputFor(store), { ...receipt(), result: { ...receipt().result, status: 'error' } })
    expect(resolveKnowledgePageCursor(store, scope, brokerRunId)).toEqual({ kind: 'unavailable' })
    const bad = { ...receipt().result, token }
    hydrateReferenceStore(store, [{ ...serializeReferenceStore(store), knowledge_page_cursors: [bad] }])
    expect(resolveKnowledgePageCursor(store, scope, brokerRunId)).toEqual({ kind: 'unavailable' })
  })

  it('drops only whole oversized entries with an explicit count and refuses the unavailable alias', () => {
    const store = createStore()
    const output = receipt()
    output.result.read_adapter_meta.continuation.token = 'x'.repeat(70_000)
    rememberKnowledgePageCursor(inputFor(store), output)
    const snapshot = serializeReferenceStore(store)
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(65_000)
    expect(snapshot.knowledge_page_cursors).toEqual([])
    expect(snapshot.knowledge_page_cursors_omitted).toBe(1)
    const restored = createStore()
    hydrateReferenceStore(restored, [snapshot])
    expect(resolveKnowledgePageCursor(restored, scope, brokerRunId)).toEqual({ kind: 'unavailable' })
    // Live references and the original full tool result remain unchanged.
    expect(resolveKnowledgePageCursor(store, scope, brokerRunId)).toEqual({ kind: 'resolved', token: 'x'.repeat(70_000) })
  })
})


describe('contact mail evidence in the existing runtime registry', () => {
  it('retains exact issued source generation, actor/contact/thread/run and page scope across recovery', () => {
    const store = createStore()
    const ref = {ref: 'email_message:30000000-0000-4000-8000-000000000001#8:' + 'a'.repeat(64),
      tenantId: '00000000-0000-4000-8000-000000000001', actorId: '10000000-0000-4000-8000-000000000001',
      contactId: '50000000-0000-4000-8000-000000000001', threadId: 'thread', runId: 'run',
      recipientAddresses: ['kurt@example.invalid'], source: {mailId: '30000000-0000-4000-8000-000000000001',
        objectRefId: '40000000-0000-4000-8000-000000000001', sourceHash: 'a'.repeat(64), sourceVersion: '8',
        updatedAt: '2026-10-17T12:00:00.000Z'}}
    store.contactMailEvidence = new Map([[ref.ref, ref]])
    const restored = createStore()
    hydrateReferenceStore(restored, [serializeReferenceStore(store)])
    expect(restored.contactMailEvidence?.get(ref.ref)).toEqual(ref)
    const invalid = createStore()
    hydrateReferenceStore(invalid, [{...serializeReferenceStore(store), contact_mail_evidence: [{...ref, source: {...ref.source, sourceHash: 'invalid'}}]}])
    expect(invalid.contactMailEvidence?.size ?? 0).toBe(0)
  })
  it('discloses registry reference eviction and a recoverable current-evidence read under the existing snapshot budget', () => {
    const store = createStore()
    store.contactMailEvidence = new Map()
    for (let i = 0; i < 100; i++) {
      const ref = {ref: 'email_message:' + i, tenantId: '00000000-0000-4000-8000-000000000001',
        actorId: '10000000-0000-4000-8000-000000000001', contactId: '50000000-0000-4000-8000-000000000001',
        threadId: 'thread', runId: 'run', recipientAddresses: ['kurt@example.invalid'.repeat(80)],
        cursor: {id: '30000000-0000-4000-8000-000000000001', effective_at: '2026-10-17T12:00:00.000Z'}}
      store.contactMailEvidence.set(ref.ref, ref)
    }
    const snapshot = serializeReferenceStore(store)
    expect(snapshot.contact_mail_evidence_omitted).toBeGreaterThan(0)
    expect((snapshot.contact_mail_evidence as unknown[]).length + Number(snapshot.contact_mail_evidence_omitted)).toBe(100)
    expect(snapshot.contact_mail_evidence_recovery).toContain('selections=[] and no cursor')
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(65000)
  })

})

it('stores readable type labels rather than raw references while preserving citation identity', () => {
  const input = { referenceStore: createStore() } as any
  const ref = 'person:00000000-0000-4000-8000-000000000123'
  rememberWorkspaceSource(input, { title: ref, kind: 'person', entity_type: 'person', entity_id: ref,
    evidence_ids: [ref], tool: 'workspace_read', purpose: 'result' })
  expect(input.referenceStore.currentTurnWorkspaceSources).toEqual([
    expect.objectContaining({ title: 'Person', entity_id: ref, evidence_ids: [ref] }),
  ])
  expect(input.referenceStore.workspaceSources).toHaveLength(1)
})
