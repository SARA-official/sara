import { Kysely, PostgresDialect } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { env } from '../../../../config/env'
import { runWithDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import { KnowledgePreferenceService } from '../../../../services/atomic-units/KnowledgePreferenceService'
import { KnowledgeWorkingNoteService } from '../../../../services/atomic-units/KnowledgeWorkingNoteService'
import { searchService } from '../../../../services/SearchService'
import { createChatConnectorResourceReader, loadChatUserContextPackage, loadChatUserContextCapabilitySnapshot,
  loadChatUserContextMemoryComponent, prewarmChatUserContextPackage } from './ChatUserContextPackage'
import * as rules from './ChatMemoryRuleContext'
import { buildChatMemoryContextBlock, loadChatMemoryContextData, projectLoadedChatMemorySources } from './chatMemoryContextBlock'
import { loadCapabilityGraphCacheRevision } from '../../../../toolbroker/capabilities/CapabilityGraphCacheRevision'
import type { CapabilityGraphConnectorResourceReader } from '../../../../toolbroker/capabilities/CapabilityGraphService'
import { withStepTimings } from '../../runtime/stepTimings'

const state = vi.hoisted(() => ({ revision: 'one', preference: 'Put results first', note: 'Verify references',
  preferenceReads: 0, noteReads: 0, localeReads: 0, catalogReads: 0, graphReads: 0, graphRequests: 0, healthReads: 0,
  traceResources: false, resourceReads: 0,
  graphFailure: 'none' as 'none' | 'null' | 'throw', overlayDenied: false,
  graphCache: new WeakMap<object, Map<string, { revision: string; value: any; expiresAt: number }>>(),
  partial: false, denied: false, until: null as string | null, staleAt: null as string | null, graphStaleAt: null as string | null }))
vi.mock('../../../../ai-runtime/RuntimeConfigurationRevision', () => ({
  loadRuntimeConfigurationRevision: vi.fn(async (_db, _tenant, scope) => {
    expect(['chat_user_context', 'chat_constants', 'capability_graph']).toContain(scope)
    return state.revision
  }),
}))
vi.mock('../../../../services/atomic-units/KnowledgePreferenceService', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../services/atomic-units/KnowledgePreferenceService')>(),
  KnowledgePreferenceService: class {
    async readCurrent() {
      state.preferenceReads++
      if (state.denied) throw new Error('PREFERENCE_SUBJECT_UNAVAILABLE')
      return { preferences: !state.until || Date.parse(state.until) > Date.now() ? [{ unit_id: 'preference',
        sentence: state.preference, label_key: 'user.communication_preference', observed_at: '2026-10-01T00:00:00Z',
        valid_until: state.until, lineage: { sources: ['source-message'] } }] : [],
        weekly_priorities: [], complete: true, omitted_count: 0, limitations: [] }
    }
  },
}))
vi.mock('../../../../services/atomic-units/KnowledgeWorkingNoteService', () => ({
  KnowledgeWorkingNoteService: class {
    async readCurrent() {
      state.noteReads++
      return { notes: [{ unit_id: 'note', sentence: state.note, reason: 'accuracy', lineage: {} }],
        complete: !state.partial, omitted_count: state.partial ? 2 : 0,
        limitations: state.partial ? ['SOURCE_COVERAGE_UNKNOWN'] : [] }
    }
  },
}))
vi.mock('../../../../services/SearchService', () => ({ searchService: {
  resolveSearchLocale: async () => { state.localeReads++; return { country: 'AT', language: 'de' } },
} }))
vi.mock('./context', () => ({ loadUconnectorConnectionCatalog: async (
  db: Kysely<any>, tenantId: string, reader?: CapabilityGraphConnectorResourceReader
) => {
  state.catalogReads++
  if (state.traceResources) {
    const loaded = await reader?.({ db, tenantId, connectionIds: ['crm'] })
    expect(loaded?.get('crm')).toEqual({ status: 'loaded', resources: [] })
  }
  return { status: 'loaded', connections: [{ id: 'crm', current_resource_keys: ['contacts'],
    resources: [], health: { stale_at: state.staleAt } }] }
} }))
vi.mock('../../../../services/uconnector/UniversalConnectorService', () => ({
  UniversalConnectorService: class {
    async listResourceStructures(_tenantId: string, connectionIds: readonly string[]) {
      state.resourceReads++
      return new Map(connectionIds.map(id => [id, { status: 'loaded', resources: [] }]))
    }
    async listConnections() {
      state.healthReads++
      if (state.overlayDenied) throw new Error('CURRENT_CONNECTOR_STATUS_UNAVAILABLE')
      const stale = !!state.staleAt && Date.parse(state.staleAt) <= Date.now()
      return [{ id: 'crm', status: 'connected', overall_status: stale ? 'verification_stale' : 'connected',
        status_message: null, write_access: { enabled: false, revision: 1 },
        health: { auth_state: 'verified', verified_at: null, checked_at: null,
          stale_at: state.staleAt, safe_message: stale ? 'Verification is stale' : null } }]
    }
  },
}))
vi.mock('../../../../toolbroker/capabilities/CapabilityGraphSnapshotService', async importOriginal => {
  const actual = await importOriginal<any>()
  return { ...actual, CapabilityGraphSnapshotService: class {
    constructor(private readonly db: Kysely<any>) {}
    async getCurrentSnapshot(tenantId: string, diagnostics: { cache_hit?: boolean } = {},
      reader?: CapabilityGraphConnectorResourceReader) {
      state.graphRequests++
      // Model canonical per-demand validation separately from actual graph source loading.
      if (state.graphFailure === 'null') { diagnostics.cache_hit = true; return null }
      if (state.graphFailure === 'throw') { diagnostics.cache_hit = false; throw new Error('GRAPH_UNAVAILABLE') }
      let entries = state.graphCache.get(this.db)
      if (!entries) state.graphCache.set(this.db, entries = new Map())
      const cached = entries.get(tenantId)
      if (cached && cached.revision === state.revision && cached.expiresAt > Date.now() &&
          actual.hasCurrentSnapshotConnectorBindings(cached.value.snapshot)) {
        diagnostics.cache_hit = true
        return structuredClone(cached.value)
      }
      diagnostics.cache_hit = false
      state.graphReads++
      if (state.traceResources) {
        const cacheRevision = await loadCapabilityGraphCacheRevision(this.db, tenantId)
        const loaded = await reader?.({ db: this.db, tenantId, connectionIds: ['crm'], cacheRevision })
        expect(loaded?.get('crm')).toEqual({ status: 'loaded', resources: [] })
      }
      const value = { verified_at: new Date(Date.now()).toISOString(), snapshot: { capabilities: state.graphStaleAt
        ? [{ available: Date.parse(state.graphStaleAt) > Date.now(), card: { risk: 'read_only' },
            resource: { id: 'contacts' }, binding_evidence: {
              adapter_manifest_version: '1', adapter_manifest_hash: '1'.repeat(64), normalized_schema_version: '1',
              resource_schema_hash: '2'.repeat(64), credential_revision: 1, credential_verified_revision: 1,
              credential_verified_at: new Date(0).toISOString(), credential_stale_at: state.graphStaleAt,
            } }] : [] },
        reference: { id: 'base-graph' }, graph: {}, manifest: {}, materialization: { state: 'complete' } }
      entries.set(tenantId, { revision: state.revision, value: structuredClone(value),
        expiresAt: Date.now() + env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS })
      return value
    }
  } }
})

const actor = { tenantId: 'tenant', userId: 'owner' }
const previousTtl = env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS
function database() {
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: {} as any }) })
  vi.spyOn(db, 'connection').mockReturnValue({ execute: async (work: any) => work(db) } as any)
  const transaction = { setIsolationLevel: vi.fn(), setAccessMode: vi.fn(), execute: async (work: any) => work(db) }
  transaction.setIsolationLevel.mockReturnValue(transaction)
  transaction.setAccessMode.mockReturnValue(transaction)
  vi.spyOn(db, 'transaction').mockReturnValue(transaction as any)
  return db
}
const asOwner = <T>(operation: () => T) => runWithDatabaseTenantContext({ ...actor,
  tenantRole: 'user', isPlatformAdmin: false }, operation)
beforeEach(() => {
  Object.assign(state, { revision: 'one', preference: 'Put results first', note: 'Verify references',
    preferenceReads: 0, noteReads: 0, localeReads: 0, catalogReads: 0, graphReads: 0, graphRequests: 0, healthReads: 0,
    traceResources: false, resourceReads: 0,
    graphFailure: 'none', overlayDenied: false, graphCache: new WeakMap(),
    partial: false, denied: false, until: null, staleAt: null, graphStaleAt: null })
  env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS = 86400000
})
afterEach(() => { vi.restoreAllMocks(); env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS = previousTtl })

describe('canonical Chat user package shared by real prewarm and context', () => {
  it('lets locale enter a one-slot memory read last and keeps cold, warm and partial block output in order', async () => {
    const db = database()
    const scoped = { isTransaction: true } as typeof db
    let tail: Promise<unknown> = Promise.resolve()
    let held = false
    const transaction = { setIsolationLevel: vi.fn(), setAccessMode: vi.fn(), execute: async (work: (trx: typeof db) => Promise<unknown>) => {
      const next = tail.then(async () => {
        expect(held).toBe(false)
        held = true
        try { return await work(scoped) } finally { held = false }
      })
      tail = next.catch(() => undefined)
      return next
    } }
    transaction.setIsolationLevel.mockReturnValue(transaction)
    transaction.setAccessMode.mockReturnValue(transaction)
    vi.mocked(db.transaction).mockReturnValue(transaction as any)
    const scope = { ...actor, threadId: 'thread' }
    const entered: string[] = []
    const observe = (part: string) => {
      expect(held).toBe(true)
      entered.push(part)
    }
    const preferences = KnowledgePreferenceService.prototype.readCurrent
    vi.spyOn(KnowledgePreferenceService.prototype, 'readCurrent').mockImplementation(function (this: KnowledgePreferenceService, input) {
      observe('preferences')
      return preferences.call(this, input)
    })
    const notes = KnowledgeWorkingNoteService.prototype.readCurrent
    vi.spyOn(KnowledgeWorkingNoteService.prototype, 'readCurrent').mockImplementation(function (this: KnowledgeWorkingNoteService, input) {
      observe('workingNotes')
      return notes.call(this, input)
    })
    vi.spyOn(rules, 'loadChatMemoryRuleContext').mockImplementation(connection => rules.withChatMemoryReadSnapshot(connection, async () => {
      observe('rules')
      return { complete: true, rules: [], facts: [] } as Awaited<ReturnType<typeof rules.loadChatMemoryRuleContext>>
    }))
    vi.spyOn(rules, 'hasReadableChatMemoryTarget').mockResolvedValue(true)
    vi.spyOn(rules, 'projectChatMemorySources').mockResolvedValue(rules.unavailableChatMemorySources)
    let localeUnavailable = false
    const locale = vi.spyOn(searchService, 'resolveSearchLocale').mockImplementation(async (_requested, _actor, connection) => {
      observe('searchLocale')
      expect(connection).toBe(scoped)
      if (localeUnavailable) throw new Error('Locale source unavailable')
      return { country: 'AT', language: 'de', ui_language: 'de-AT', country_source: 'workspace', language_source: 'workspace' }
    })
    const render = (loaded: Awaited<ReturnType<typeof loadChatMemoryContextData>>) =>
      buildChatMemoryContextBlock(loaded, { source: { tenant_id: actor.tenantId, actor_user_id: actor.userId,
        thread_id: scope.threadId, turn_id: 'turn', source_message_id: 'message' } })
    await asOwner(async () => {
      const direct = await loadChatMemoryContextData(db, scope)
      expect(entered).toEqual(['preferences', 'workingNotes', 'rules', 'searchLocale'])
      expect([direct.preferences, direct.workingNotes, direct.rules, direct.searchLocale].map(result => result.status))
        .toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'])
      expect(Object.keys(render(direct).compactMemory.coverage).slice(0, 4))
        .toEqual(['rules', 'preferences', 'priorities', 'notes'])
      expect(render(direct).compactMemory.search_locale).toMatchObject({ country: 'AT', language: 'de' })
      const readPackageLocale = (loadIfMissing = true) => loadChatUserContextMemoryComponent(db, {
        ...actor, component: 'searchLocale', loadIfMissing,
      })
      const withLocale = async (data: typeof direct, value: NonNullable<Awaited<ReturnType<typeof readPackageLocale>>>) =>
        render(await projectLoadedChatMemorySources(db, { ...data, searchLocale: value }))
      expect(await readPackageLocale(false)).toBeUndefined()
      const miss = (await readPackageLocale())!
      const hit = (await readPackageLocale(false))!
      expect(await withLocale(direct, miss)).toEqual(render(direct))
      expect(await withLocale(direct, hit)).toEqual(render(direct))
      expect(locale).toHaveBeenCalledTimes(2)
      expect(state.preferenceReads).toBe(1)
      expect(state.noteReads).toBe(1)

      state.revision = 'locale-unavailable'
      localeUnavailable = true
      const partial = await loadChatMemoryContextData(db, scope)
      const rejected = (await readPackageLocale())!
      expect(rejected).toEqual({ status: 'rejected', reason: 'SEARCH_LOCALE_CONTEXT_UNAVAILABLE' })
      expect(await withLocale(partial, rejected)).toEqual(render(partial))
      expect(render(partial).compactMemory.search_locale).toEqual({ status: 'unavailable' })
      expect(await readPackageLocale(false)).toBeUndefined()
    })
  })

  it('shares one resource read on a cold package and issues none on a warm package', async () => {
    const db = database()
    state.traceResources = true
    const cold = await asOwner(() => loadChatUserContextPackage(db, actor))
    const warm = await asOwner(() => loadChatUserContextPackage(db, actor))
    expect(warm).toEqual(cold)
    expect(cold.connectorCatalog?.status).toBe('loaded')
    expect(cold.capabilitySnapshot?.reference.id).toBe('base-graph')
    expect(state.catalogReads).toBe(1)
    expect(state.graphReads).toBe(1)
    expect(state.resourceReads).toBe(1)
    expect(Object.keys(cold).sort()).toEqual(
      ['capabilitySnapshot', 'connectorCatalog', 'preferences', 'searchLocale', 'workingNotes'])
  })

  it('shares within the same actor, DB, revision and complete connection set only', async () => {
    const db = database()
    const otherDb = database()
    const scope = { db, tenantId: actor.tenantId, connectionIds: ['crm', 'calendar'] }
    await asOwner(async () => {
      const read = createChatConnectorResourceReader(db, actor)!
      const pinned = await read(scope)
      expect(pinned?.size).toBe(2)
      const cacheRevision = await loadCapabilityGraphCacheRevision(db, actor.tenantId)
      expect(await read({ ...scope, connectionIds: ['calendar', 'crm'], cacheRevision })).toBe(pinned)
      expect(await read({ ...scope, db: otherDb, cacheRevision })).toBeUndefined()
      expect(await read({ ...scope, tenantId: 'foreign-tenant', cacheRevision })).toBeUndefined()
      expect(await read({ ...scope, connectionIds: ['crm'], cacheRevision })).toBeUndefined()
      await runWithDatabaseTenantContext({ ...actor, userId: 'another-actor', tenantRole: 'user' },
        async () => expect(await read({ ...scope, cacheRevision })).toBeUndefined())
      state.revision = 'two'
      const newerRevision = await loadCapabilityGraphCacheRevision(db, actor.tenantId)
      expect(await read({ ...scope, cacheRevision: newerRevision })).toBeUndefined()
      expect(state.resourceReads).toBe(1)
    })
  })

  it('uses the exact warmed entry and isolates callers without storing functions, errors or request state', async () => {
    const db = database()
    expect(await asOwner(() => loadChatUserContextPackage(db, { ...actor, loadIfMissing: false }))).toEqual({
      preferences: undefined, workingNotes: undefined, searchLocale: undefined,
      connectorCatalog: undefined, capabilitySnapshot: undefined,
    })
    expect(state.localeReads).toBe(0); expect(state.catalogReads).toBe(0)
    expect(state.graphRequests).toBe(0); expect(state.healthReads).toBe(0)
    expect(state.preferenceReads).toBe(0); expect(state.noteReads).toBe(0)
    await asOwner(() => prewarmChatUserContextPackage(db, actor))
    expect(await asOwner(() => loadChatUserContextPackage(db, { ...actor, loadIfMissing: false }))).toBeTruthy()
    const first = await asOwner(() => loadChatUserContextPackage(db, actor))
    expect(first.preferences).toMatchObject({ status: 'fulfilled', value: { preferences: [{ sentence: state.preference }] } })
    if (first.preferences?.status === 'fulfilled') (first.preferences.value.preferences as any)[0].sentence = 'Caller mutation'
    const next = await asOwner(() => loadChatUserContextPackage(db, actor))
    expect(next.preferences).toMatchObject({ value: { preferences: [{ sentence: state.preference }] } })
    expect(state.preferenceReads).toBe(1); expect(state.noteReads).toBe(1)
    expect(state.catalogReads).toBe(1); expect(state.graphReads).toBe(1)
    expect(state.graphRequests).toBe(3); expect(state.healthReads).toBe(4)
    expect(JSON.parse(JSON.stringify(next))).toEqual(next)
    expect(next).not.toHaveProperty('threadId'); expect(next).not.toHaveProperty('turnId')
  })

  it('rebuilds independent DB/process copies after preference or memory changes', async () => {
    const first = database(), second = database()
    await asOwner(() => prewarmChatUserContextPackage(first, actor))
    await asOwner(() => prewarmChatUserContextPackage(second, actor))
    state.preference = 'Use precise dates'; state.note = 'New remembered sentence'; state.revision = 'changed'
    for (const db of [first, second]) {
      const value = await asOwner(() => loadChatUserContextPackage(db, actor))
      expect(value.preferences).toMatchObject({ value: { preferences: [{ sentence: state.preference }] } })
      expect(value.workingNotes).toMatchObject({ value: { notes: [{ sentence: state.note }] } })
    }
    expect(state.preferenceReads).toBe(4)
  })

  it('retains complete available items and explicit limitations in reusable partial canonical reads', async () => {
    const db = database(); state.partial = true
    const first = await asOwner(() => loadChatUserContextPackage(db, actor))
    const second = await asOwner(() => loadChatUserContextPackage(db, actor))
    expect(second).toEqual(first)
    expect(second.workingNotes).toMatchObject({ value: { notes: [{ sentence: state.note }],
      complete: false, omitted_count: 2, limitations: ['SOURCE_COVERAGE_UNKNOWN'] } })
    expect(state.noteReads).toBe(1)
  })

  it('rejects wrong/missing actors before reading private sources and separates role contexts', async () => {
    const db = database()
    await expect(loadChatUserContextPackage(db, actor)).rejects.toThrow('CHAT_USER_CONTEXT_ACTOR_MISMATCH')
    await expect(runWithDatabaseTenantContext({ tenantId: actor.tenantId, userId: 'other' }, () =>
      loadChatUserContextPackage(db, actor))).rejects.toThrow('CHAT_USER_CONTEXT_ACTOR_MISMATCH')
    await expect(runWithDatabaseTenantContext({ tenantId: 'other', userId: actor.userId }, () =>
      loadChatUserContextPackage(db, actor))).rejects.toThrow('CHAT_USER_CONTEXT_ACTOR_MISMATCH')
    expect(state.preferenceReads).toBe(0)
    await asOwner(() => prewarmChatUserContextPackage(db, actor))
    await runWithDatabaseTenantContext({ ...actor, tenantRole: 'admin' }, () => loadChatUserContextPackage(db, actor))
    expect(state.preferenceReads).toBe(2)
  })

  it('does not reuse a revoked source or unavailable verification as a successful old package', async () => {
    const db = database()
    await asOwner(() => prewarmChatUserContextPackage(db, actor))
    state.denied = true; state.revision = 'privacy-revoked'
    const denied = await asOwner(() => loadChatUserContextPackage(db, actor))
    expect(denied.preferences).toEqual({ status: 'rejected', reason: 'PREFERENCE_CONTEXT_UNAVAILABLE' })
    state.denied = false
    const beforeRetry = { notes: state.noteReads, locale: state.localeReads, catalog: state.catalogReads }
    expect((await asOwner(() => loadChatUserContextPackage(db, actor))).preferences?.status).toBe('fulfilled')
    expect(state.noteReads).toBe(beforeRetry.notes); expect(state.localeReads).toBe(beforeRetry.locale)
    expect(state.catalogReads).toBe(beforeRetry.catalog)
    expect(state.preferenceReads).toBe(3)
  })

  it('reuses the canonical graph binding guard when a credential proof expires before the shared TTL', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    state.graphStaleAt = new Date(1100).toISOString()
    const db = database()
    await asOwner(() => prewarmChatUserContextPackage(db, actor))
    await asOwner(() => loadChatUserContextPackage(db, actor))
    expect(state.graphReads).toBe(1)
    clock.mockReturnValue(1100)
    await asOwner(() => loadChatUserContextPackage(db, actor))
    expect(state.graphReads).toBe(2)
    expect(state.graphRequests).toBe(3)
  })

  it('expires a preference and overlays current connector health without reloading sibling DATA', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    state.until = new Date(1100).toISOString(); state.staleAt = new Date(1200).toISOString()
    const db = database()
    await asOwner(() => prewarmChatUserContextPackage(db, actor))
    clock.mockReturnValue(1100)
    expect((await asOwner(() => loadChatUserContextPackage(db, actor))).preferences)
      .toMatchObject({ value: { preferences: [] } })
    expect(state.preferenceReads).toBe(2)
    clock.mockReturnValue(1200)
    const stale = await asOwner(() => loadChatUserContextPackage(db, actor))
    expect(stale.connectorCatalog).toMatchObject({ status: 'loaded', connections: [{
      status: 'verification_stale', status_message: 'Verification is stale', health: { stale_at: state.staleAt },
    }] })
    expect(state.catalogReads).toBe(1); expect(state.healthReads).toBe(3)
    expect(state.noteReads).toBe(1); expect(state.localeReads).toBe(1)
  })

  it.each(['null', 'throw'] as const)('keeps the four-DATA hit independent of a %s graph result', async failure => {
    const db = database()
    await asOwner(() => prewarmChatUserContextPackage(db, actor))
    state.graphFailure = failure
    const timings: Record<string, number> = {}
    const value = await asOwner(() => withStepTimings(timings, () => loadChatUserContextPackage(db, actor)))
    expect(value.preferences?.status).toBe('fulfilled')
    expect(value.workingNotes?.status).toBe('fulfilled')
    expect(value.searchLocale?.status).toBe('fulfilled')
    expect(value.connectorCatalog?.status).toBe('loaded')
    expect(value.capabilitySnapshot).toBeNull()
    expect(timings['context.package.data_hit']).toBe(1)
    expect(timings['context.package.requested_parts']).toBe(5)
    expect(timings['context.package.hit']).toBe(0)
    expect(timings['context.user_package_cache_hit']).toBe(0)
    expect(timings['context.package.capabilitySnapshot_unknown']).toBe(1)
    expect(timings['context.package.capabilitySnapshot_hit'] ?? 0).toBe(0)
    expect(state.preferenceReads).toBe(1); expect(state.noteReads).toBe(1)
    expect(state.localeReads).toBe(1); expect(state.catalogReads).toBe(1)
    // The actual context path requests graph after a probe, with no later assembly to repair DATA metrics.
    const demandTimings: Record<string, number> = {}
    await asOwner(() => withStepTimings(demandTimings, async () => {
      const probe = await loadChatUserContextPackage(db, { ...actor, loadIfMissing: false })
      expect(probe.capabilitySnapshot).toBeUndefined()
      expect(demandTimings['context.package.data_hit']).toBe(1)
      expect(demandTimings['context.package.requested_parts']).toBe(4)
      expect(demandTimings['context.package.hit']).toBeUndefined()
      expect(await loadChatUserContextCapabilitySnapshot(db, actor)).toBeNull()
    }))
    expect(demandTimings['context.package.data_hit']).toBe(1)
    expect(demandTimings['context.package.requested_parts']).toBe(5)
    expect(demandTimings['context.package.hit']).toBe(0)
    expect(demandTimings['context.user_package_cache_hit']).toBe(0)
    expect(demandTimings['context.package.capabilitySnapshot_unknown']).toBe(1)
  })

  it('does not turn a failed live health overlay into a DATA or combined package hit', async () => {
    const db = database()
    await asOwner(() => prewarmChatUserContextPackage(db, actor))
    state.overlayDenied = true
    const timings: Record<string, number> = {}
    const value = await asOwner(() => withStepTimings(timings, () => loadChatUserContextPackage(db, actor)))
    expect(value.connectorCatalog).toEqual({ status: 'failed', reason: 'load_failed', connections: [] })
    expect(timings['context.package.data_hit']).toBe(0)
    expect(timings['context.package.hit']).toBe(0)
    expect(timings['context.user_package_cache_hit']).toBe(0)
    expect(timings['context.package.connectorCatalog_unknown']).toBe(1)
    expect(state.catalogReads).toBe(1)
    state.overlayDenied = false
    expect((await asOwner(() => loadChatUserContextPackage(db, actor))).connectorCatalog?.status).toBe('loaded')
    expect(state.catalogReads).toBe(1)
  })

})
