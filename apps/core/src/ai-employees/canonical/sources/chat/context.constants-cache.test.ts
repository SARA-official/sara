import { Kysely, PostgresDialect } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { env } from '../../../../config/env'
import { TenantSettingsService } from '../../../../services/TenantSettingsService'
import { TenantEffectiveAISettingsResolver } from '../../../../services/TenantEffectiveAISettingsResolver'
import { loadChatBehavior } from '../../chatBehavior'
import { loadOrPinSourceTurnOwnerPrompt } from '../../sharedVoice'
import { loadUconnectorConnectionSummaries } from './context'

const state = vi.hoisted(() => ({ revision: 'one', owner: 'Owner A', staleAt: null as string | null,
  connections: true, reads: 0, resourceReads: 0, promptReads: 0 }))
vi.mock('../../../../ai-runtime/RuntimeConfigurationRevision', () => ({
  loadRuntimeConfigurationRevision: vi.fn(async (_db, _tenant, scope) => {
    expect(scope).toBe('chat_constants')
    return state.revision
  }),
}))
vi.mock('../../../../services/PromptService', () => ({ getPromptService: () => ({
  getActiveSystemPrompt: vi.fn(async (_tenant, profileId) => {
    state.promptReads++
    return { id: 'prompt', profile_id: profileId ?? 'default', version: 1, content: state.owner }
  }),
}) }))
vi.mock('../../../../services/uconnector/UniversalConnectorService', () => ({
  UniversalConnectorService: class {
    async listConnections() {
      state.reads++
      return !state.connections ? [] : [{ id: 'connector', display_name: 'CRM', base_url: 'https://crm.test',
        status: 'connected', overall_status: state.staleAt && Date.parse(state.staleAt) <= Date.now()
          ? 'verification_stale' : 'connected', health: { stale_at: state.staleAt, auth_state: 'verified' } }]
    }
    async listResourceStructures() {
      state.resourceReads++
      return new Map([['connector', { status: 'loaded', resources:
        Array.from({ length: 34 }, (_, i) => ({ connection_id: 'connector',
          resource_key: `resource-${i}`, display_name: `Resource ${i}`, operations_json: [] })) }]])
    }
  },
}))

function database() {
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: {} as any }) })
  let count = 1, countReads = 0
  vi.spyOn(db, 'selectFrom').mockImplementation(((table: string) => {
    const q: any = new Proxy({}, { get(_target, key) {
      if (key === 'execute') return async () => {
        if (table === 'uconnector_record') {
          countReads++
          return [{ connection_id: 'connector', resource_key: 'resource-0', record_count: count },
            { connection_id: 'connector', resource_key: 'resource-33', record_count: count },
            { connection_id: 'connector', resource_key: 'obsolete', record_count: 1000 }]
        }
        return []
      }
      return () => q
    } })
    return q
  }) as any)
  return { db, setCount: (value: number) => { count = value }, countReads: () => countReads }
}

const previousTtl = env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS
afterEach(() => { env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS = previousTtl })

beforeEach(() => {
  vi.restoreAllMocks()
  Object.assign(state, { revision: 'one', owner: 'Owner A', staleAt: null, connections: true,
    reads: 0, resourceReads: 0, promptReads: 0 })
  env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS = 86400000
})

describe('5.18 shared revision-checked Chat constants', () => {
  it('reuses settings/personality, observes changes and keys the selected profile separately', async () => {
    const { db } = database()
    const behaviorRead = vi.spyOn(TenantSettingsService.prototype, 'getSettingRecord')
      .mockImplementation(async () => ({ value: { instruction: state.owner }, revision: 1 }) as any)
    const runtimeRead = vi.spyOn(TenantSettingsService.prototype, 'getSetting')
      .mockImplementation(async () => ({ auxiliary_fallback_model: state.owner }) as any)
    const resolver = TenantEffectiveAISettingsResolver.forDatabase(db)
    for (let i = 0; i < 2; i++) {
      expect((await loadChatBehavior('tenant', db)).instruction.effective_text).toBe('Owner A')
      expect((await resolver.resolveAIRuntimeSettings('tenant')).auxiliaryFallbackModel).toBe('Owner A')
      expect(await loadOrPinSourceTurnOwnerPrompt(db, { tenantId: 'tenant' })).toContain('Owner A')
    }
    expect(behaviorRead).toHaveBeenCalledTimes(1)
    expect(runtimeRead).toHaveBeenCalledTimes(1)
    expect(state.promptReads).toBe(1)
    await loadOrPinSourceTurnOwnerPrompt(db, { tenantId: 'tenant' }, 'selected')
    expect(state.promptReads).toBe(3)
    state.owner = 'Owner B'; state.revision = 'two'
    expect((await loadChatBehavior('tenant', db)).instruction.effective_text).toBe('Owner B')
    expect((await resolver.resolveAIRuntimeSettings('tenant')).auxiliaryFallbackModel).toBe('Owner B')
    expect(await loadOrPinSourceTurnOwnerPrompt(db, { tenantId: 'tenant' })).toContain('Owner B')
    expect(behaviorRead).toHaveBeenCalledTimes(2)
    expect(runtimeRead).toHaveBeenCalledTimes(2)
  })

  it('never caches injected readers or confuses their values with database defaults', async () => {
    const { db } = database()
    const settings: any = { getSettingRecord: vi.fn(async () => ({ value: { instruction: state.owner }, revision: 1 })) }
    const runtime: any = { getSetting: vi.fn(async () => ({ auxiliary_fallback_model: state.owner })) }
    const resolver = new TenantEffectiveAISettingsResolver(runtime)
    await loadChatBehavior('tenant', db, settings); await resolver.resolveAIRuntimeSettings('tenant')
    state.owner = 'Changed injected value'
    expect((await loadChatBehavior('tenant', db, settings)).instruction.effective_text).toBe(state.owner)
    expect((await resolver.resolveAIRuntimeSettings('tenant')).auxiliaryFallbackModel).toBe(state.owner)
    expect(settings.getSettingRecord).toHaveBeenCalledTimes(2)
    expect(runtime.getSetting).toHaveBeenCalledTimes(2)
  })

  it('caches only catalog config, keeps counts live and counts all current resources beyond the preview', async () => {
    const fixture = database()
    const first = await loadUconnectorConnectionSummaries(fixture.db, 'tenant')
    expect(first.connections[0]).toMatchObject({ synced_record_count: 2, resource_count: 34 })
    expect(first.connections[0].resources).toHaveLength(30)
    expect(first.connections[0]).not.toHaveProperty('current_resource_keys')
    fixture.setCount(7)
    const second = await loadUconnectorConnectionSummaries(fixture.db, 'tenant')
    expect(second.connections[0].synced_record_count).toBe(14)
    expect(second.connections[0].resources[0].synced_record_count).toBe(7)
    expect(state.reads).toBe(1); expect(state.resourceReads).toBe(1)
    expect(fixture.countReads()).toBe(2)
    state.connections = false; state.revision = 'revoked'
    expect((await loadUconnectorConnectionSummaries(fixture.db, 'tenant')).connections).toEqual([])
    expect(state.reads).toBe(2)
    expect(fixture.countReads()).toBe(2)
  })

  it('rebuilds canonical health at time expiry even when the source revision is unchanged', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      state.staleAt = new Date(1100).toISOString()
      const { db } = database()
      expect((await loadUconnectorConnectionSummaries(db, 'tenant')).connections[0].status).toBe('connected')
      clock.mockReturnValue(1100)
      expect((await loadUconnectorConnectionSummaries(db, 'tenant')).connections[0].status).toBe('verification_stale')
      await loadUconnectorConnectionSummaries(db, 'tenant')
      expect(state.reads).toBe(2)
    } finally { clock.mockRestore() }
  })
})
