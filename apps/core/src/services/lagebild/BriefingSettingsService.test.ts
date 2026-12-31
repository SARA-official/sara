import { beforeEach, describe, expect, it, vi } from 'vitest'
const actorContext = vi.hoisted(() => ({current: null as {tenantId: string; userId: string} | null}))
vi.mock('../DatabaseTenantContext', () => ({getDatabaseTenantContext: () => actorContext.current}))
vi.mock('../../config/database', () => ({ getDatabase: vi.fn() }))
const bindingMutations = vi.hoisted(() => ({createBinding: vi.fn(async () => ({})), updateBinding: vi.fn(async () => ({})), deleteBinding: vi.fn(async () => undefined)}))
vi.mock('../../ai-runtime/profiles/RuntimeProfileService', () => ({ RuntimeProfileService: class { createBinding = bindingMutations.createBinding; updateBinding = bindingMutations.updateBinding; deleteBinding = bindingMutations.deleteBinding } }))
vi.mock('../../ai-runtime/profiles/RuntimeProfileResolver', () => ({ compareRuntimeBindingsWithinScope: (a: any, b: any) => a.priority - b.priority }))
vi.mock('./BriefingStarterService', () => ({ BRIEFING_STARTER_INSTRUCTION: 'Starter default' }))
vi.mock('../BoardService', () => ({ BoardService: class { async list() { return [{ id: '00000000-0000-4000-8000-000000000008', name: 'Own board' }] } } }))
vi.mock('../MailIdentityService', () => ({ loadMailSourceIdentities: vi.fn(async () => []) }))
import { BRIEFING_SECTION_IDS, BriefingSettingsService, briefingSettingsUpdateSchema, normalizeBriefingSettings } from './BriefingSettingsService'

const scope = { tenantId: '00000000-0000-4000-8000-000000000001', userId: '00000000-0000-4000-8000-000000000002' }
beforeEach(() => { actorContext.current = {...scope} })
function database(initial: Record<string, any> = {}, profiles: any[] = [], bindings: any[] = []) {
  let preferences = structuredClone(initial)
  const mutations: Array<{table: string; value: any}> = []
  const predicates: Array<{table: string; field: string; value: unknown}> = []
  const db: any = {
    transaction: () => ({ execute: (callback: any) => callback(db) }),
    selectFrom: (table: string) => query(table, 'select'),
    insertInto: (table: string) => query(table, 'insert'),
    updateTable: (table: string) => query(table, 'update'),
  }
  function query(table: string, operation: string) {
    let value: any
    const builder: any = {
      select: () => builder, selectAll: () => builder, forUpdate: () => builder,
      where: (field: string, _operator: string, selected: unknown) => { predicates.push({table, field, value: selected}); return builder },
      orderBy: () => builder, values: (input: any) => { value = input; return builder },
      set: (input: any) => { value = input; return builder }, onConflict: () => builder,
      executeTakeFirst: async () => table === 'ai_runtime_profile' ? profiles[0] : ({additional_preferences: structuredClone(preferences)}),
      executeTakeFirstOrThrow: async () => ({additional_preferences: structuredClone(preferences)}),
      execute: async () => {
        if (operation !== 'select') {
          mutations.push({table, value})
          if (table === 'user_preferences' && operation === 'update') preferences = structuredClone(value.additional_preferences)
        }
        return table === 'ai_runtime_profile' ? profiles : table === 'ai_runtime_profile_binding' ? bindings : []
      },
    }
    return builder
  }
  return {db, mutations, predicates, preferences: () => preferences}
}

describe('Briefing settings contract', () => {
  it('denies absent or foreign actors before any database access in all public operations', async () => {
    const access = vi.fn(() => { throw new Error('Unexpected database access') })
    const service = new BriefingSettingsService(new Proxy({}, {get: access}) as any)
    for (const actor of [null, {...scope, tenantId: 'foreign-tenant'}, {...scope, userId: 'foreign-user'}]) {
      actorContext.current = actor
      await expect(service.read(scope)).rejects.toMatchObject({statusCode: 403, code: 'FORBIDDEN'})
      await expect(service.load(scope)).rejects.toMatchObject({statusCode: 403, code: 'FORBIDDEN'})
      await expect(service.update(scope, {expected_version: 0, patch: {}}, 'denied')).rejects.toMatchObject({statusCode: 403, code: 'FORBIDDEN'})
    }
    expect(access).not.toHaveBeenCalled()
  })

  it('preserves a saved null model override even when a canonical user binding supplies the effective profile', async () => {
    const binding = {id: 'binding', runtime_key: 'lagebild.hint_semantics', scope_type: 'user', scope_id: scope.userId, profile_id: '00000000-0000-4000-8000-000000000004', condition: {}, priority: 100, is_active: true}
    const fixture = database({briefing: {[scope.tenantId]: {version: 2, wording_profile_id: null}}}, [], [binding])
    const service = new BriefingSettingsService(fixture.db)
    expect((await service.load(scope)).wording_profile_id).toBeNull()
    const next = await service.update(scope, {expected_version: 2, patch: {horizon_days: 3}}, 'inherit')
    expect(next.wording_profile_id).toBeNull()
    expect(fixture.preferences().briefing[scope.tenantId].wording_profile_id).toBeNull()
  })

  it('keeps defaults and explicit zero horizon/empty sources distinct', () => {
    const defaults = normalizeBriefingSettings({})
    expect(defaults.horizon_days).toBe(7)
    expect(defaults.refresh_minutes).toBe(15)
    expect(defaults.order).toEqual([...BRIEFING_SECTION_IDS])
    expect(defaults.sources.calendars).toBeNull()
    expect(normalizeBriefingSettings({horizon_days: 0, sources: {calendars: []}})).toMatchObject({horizon_days: 0, sources: {calendars: [], mailboxes: null}})
    expect(normalizeBriefingSettings({}, {hint_types: {overlap: false}}).hint_types.overlap).toBe(false)
  })

  it('rejects invalid horizon, duplicate order and unrecognized patch fields', () => {
    for (const patch of [{horizon_days: 32}, {refresh_minutes: 0}, {order: Array(7).fill('calendar')}, {sources: {calendars: ['not-a-uuid']}}, {tenantId: scope.tenantId}, {prompts: {composition: {text: 'wrong shape'}}}]) {
      expect(briefingSettingsUpdateSchema.safeParse({expected_version: 0, patch}).success).toBe(false)
    }
  })

  it('reads without writes and scopes profile metadata to the tenant and preferences to user', async () => {
    const fixture = database({briefing: {[scope.tenantId]: {version: 4, horizon_days: 3}}})
    const result = await new BriefingSettingsService(fixture.db).load(scope)
    expect(result).toMatchObject({version: 4, horizon_days: 3})
    expect(fixture.mutations).toEqual([])
    expect(fixture.predicates).toEqual(expect.arrayContaining([
      {table: 'user_preferences', field: 'user_id', value: scope.userId},
      {table: 'ai_runtime_profile', field: 'tenant_id', value: scope.tenantId},
      {table: 'ai_runtime_profile_binding', field: 'tenant_id', value: scope.tenantId},
    ]))
  })

  it('refuses stale versions before changing settings or audit', async () => {
    const fixture = database({briefing: {[scope.tenantId]: {version: 2}}})
    await expect(new BriefingSettingsService(fixture.db).update(scope, {expected_version: 1, patch: {horizon_days: 3}}, 'request')).rejects.toMatchObject({statusCode: 409, code: 'VERSION_CONFLICT'})
    expect(fixture.mutations.filter(item => item.table !== 'user_preferences' || item.value.updated_at)).toEqual([])
  })

  it('preserves unrelated tenants/preferences, records complete prompt history and inherits after reset', async () => {
    const other = '00000000-0000-4000-8000-000000000003'
    const fixture = database({locale: {time_zone: 'Europe/Vienna'}, briefing: {[other]: {version: 12, horizon_days: 31}}})
    const service = new BriefingSettingsService(fixture.db)
    await service.update(scope, {expected_version: 0, patch: {horizon_days: 3, prompts: {composition: 'First'}}}, 'one')
    await service.update(scope, {expected_version: 1, patch: {prompts: {composition: 'Second'}}}, 'two')
    const result = await service.update(scope, {expected_version: 2, patch: {prompts: {composition: null}}}, 'three')
    expect(result.prompts.composition).toMatchObject({text: null, version: 3, history: [{version: 1, text: 'First'}, {version: 2, text: 'Second'}, {version: 3, text: null}]})
    expect(result.prompts.composition.effective_text).not.toBe('Second')
    expect(fixture.preferences()).toMatchObject({locale: {time_zone: 'Europe/Vienna'}, briefing: {[other]: {version: 12, horizon_days: 31}, [scope.tenantId]: {version: 3, horizon_days: 3}}})
    expect(fixture.preferences().briefing[scope.tenantId].prompts.composition).not.toHaveProperty('effective_text')
    const audit = fixture.mutations.filter(item => item.table === 'settings_mutation_event')
    expect(audit).toHaveLength(3)
    expect(audit[2].value).toMatchObject({tenant_id: scope.tenantId, actor_user_id: scope.userId, scope: 'user', revision: 3, request_id: 'three'})
  })

  it('exposes registered wording metadata without runtime flags and rejects native judgment profiles', async () => {
    const profile = {id: '00000000-0000-4000-8000-000000000004', profile_key: 'lagebild.hint_semantics', label: 'Briefing', provider: 'tokenplan', model: 'tokenplan/qwen3.8-flash', protocol: 'openai_chat_completions', is_enabled: true, runtime_flags: {instructions: 'Profile composition default', secret: 'must stay internal'}}
    const fixture = database({}, [profile])
    const result = await new BriefingSettingsService(fixture.db).read(scope)
    expect(result.defaults.prompts.composition.effective_text).toBe('Profile composition default')
    expect(result.model_options).toEqual([{id: profile.id, label: profile.label, provider: profile.provider, model: profile.model, protocol: profile.protocol}])
    expect(JSON.stringify(result)).not.toContain('must stay internal')
    expect(fixture.mutations).toEqual([])
    const native = database({}, [{...profile, provider: 'typesafe', model: 'jev-latest', protocol: 'typesafe_systemone'}])
    await expect(new BriefingSettingsService(native.db).update(scope, {expected_version: 0, patch: {wording_profile_id: profile.id}}, 'native')).rejects.toMatchObject({statusCode: 400})
  })

  it('clears only this user runtime key unconditional bindings through the canonical service', async () => {
    bindingMutations.deleteBinding.mockClear()
    const unconditional = {id: 'binding', runtime_key: 'lagebild.hint_semantics', scope_type: 'user', scope_id: scope.userId, profile_id: 'profile', condition: {}, priority: 100, is_active: true}
    const conditional = {...unconditional, id: 'conditional', condition: {source_type: 'other'}}
    const fixture = database({}, [], [unconditional, conditional])
    const next = await new BriefingSettingsService(fixture.db).update(scope, {expected_version: 0, patch: {wording_profile_id: null}}, 'clear')
    expect(next.wording_profile_id).toBeNull()
    expect(fixture.preferences().briefing[scope.tenantId].wording_profile_id).toBeNull()
    expect(bindingMutations.deleteBinding).toHaveBeenCalledTimes(1)
    expect(bindingMutations.deleteBinding).toHaveBeenCalledWith(scope.tenantId, 'binding')
    expect(fixture.predicates).toEqual(expect.arrayContaining([
      {table: 'ai_runtime_profile_binding', field: 'runtime_key', value: 'lagebild.hint_semantics'},
      {table: 'ai_runtime_profile_binding', field: 'scope_type', value: 'user'},
      {table: 'ai_runtime_profile_binding', field: 'scope_id', value: scope.userId},
    ]))
  })

  it('rejects a calendar ID absent from the authorized options', async () => {
    const fixture = database()
    await expect(new BriefingSettingsService(fixture.db).update(scope, {expected_version: 0, patch: {sources: {calendars: ['00000000-0000-4000-8000-000000000009']}}}, 'request')).rejects.toMatchObject({statusCode: 400, code: 'VALIDATION_ERROR'})
    expect(fixture.mutations.some(item => item.table === 'settings_mutation_event')).toBe(false)
    expect(fixture.predicates).toEqual(expect.arrayContaining([
      {table: 'external_container', field: 'tenant_id', value: scope.tenantId},
      {table: 'external_container', field: 'user_id', value: scope.userId},
    ]))
  })
})
