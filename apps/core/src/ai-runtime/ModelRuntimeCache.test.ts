import { Kysely, PostgresDialect } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import { env } from '../config/env'
import { ModelRuntimeCache } from './ModelRuntimeCache'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'

function database() {
  // No query is executed: the stamp reader below supplies the shared authoritative revision.
  return new Kysely<any>({ dialect: new PostgresDialect({ pool: {} as any }) })
}

const tenant = 'tenant-a'

describe('process-local model runtime configuration cache', () => {
  it('checks the current stamp on each hit, reuses work and returns isolated values', async () => {
    const revision = vi.fn(async () => 'one')
    const cache = new ModelRuntimeCache(revision)
    const db = database()
    const load = vi.fn(async () => ({ apiKey: 'test-only', nested: { model: 'first' } }))
    const read = () => cache.read({ db, tenantId: tenant, domain: 'runtime', key: ['user-a', 'chat.primary'], load })
    const first = await read()
    first.nested.model = 'caller-mutated'
    expect((await read()).nested.model).toBe('first')
    expect(load).toHaveBeenCalledTimes(1)
    expect(revision).toHaveBeenCalledTimes(3) // cold before/after; hit before
  })

  it('invalidates independent process copies on a shared configuration change', async () => {
    let current = 'one'
    const revision = async () => current
    const cache1 = new ModelRuntimeCache(revision), cache2 = new ModelRuntimeCache(revision)
    const db = database()
    const load = vi.fn(async () => ({ model: current }))
    const input = { db, tenantId: tenant, domain: 'profile' as const, key: 'chat.primary', load }
    expect((await cache1.read(input)).model).toBe('one')
    expect((await cache2.read(input)).model).toBe('one')
    current = 'two'
    expect((await cache1.read(input)).model).toBe('two')
    expect((await cache2.read(input)).model).toBe('two')
    expect(load).toHaveBeenCalledTimes(4)
  })

  it('never serves a stale secret after a failed stamp read', async () => {
    const revision = vi.fn(async () => 'one')
    const cache = new ModelRuntimeCache(revision)
    const input = { db: database(), tenantId: tenant, domain: 'credential' as const, key: 'provider-a', load: vi.fn(async () => 'test-key') }
    await cache.read(input)
    revision.mockRejectedValueOnce(new Error('DB_UNAVAILABLE'))
    await expect(cache.read(input)).rejects.toThrow('DB_UNAVAILABLE')
    expect(input.load).toHaveBeenCalledTimes(1)
  })

  it('does not install a result resolved while configuration changed', async () => {
    let revision = 'one'
    const cache = new ModelRuntimeCache(async () => revision)
    const load = vi.fn(async () => { revision = 'two'; return 'old-resolution' })
    const input = { db: database(), tenantId: tenant, domain: 'runtime' as const, key: 'chat', load }
    await cache.read(input)
    await cache.read(input)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('separates tenant, authenticated actor, binding inputs and database authority', async () => {
    const cache = new ModelRuntimeCache(async () => 'one')
    const db = database()
    const load = vi.fn(async () => 'resolved')
    const input = { db, tenantId: tenant, domain: 'profile' as const, key: ['chat.primary', 'source-a'], load }
    const readActor = (userId: string) => runWithDatabaseTenantContext({ tenantId: tenant, userId }, () => cache.read(input))
    await readActor('actor-a'); await readActor('actor-a'); await readActor('actor-b')
    await cache.read({ ...input, tenantId: 'tenant-b' })
    await cache.read({ ...input, key: ['chat.primary', 'source-b'] })
    await cache.read({ ...input, db: database() })
    expect(load).toHaveBeenCalledTimes(5)
  })

  it('never uses a cached authorization result for a mismatched tenant context', async () => {
    const revision = vi.fn(async () => 'one')
    const cache = new ModelRuntimeCache(revision)
    const load = vi.fn(async () => 'allowed')
    const input = { db: database(), tenantId: tenant, domain: 'credential' as const, key: 'provider', load }
    await cache.read(input)
    load.mockRejectedValueOnce(new Error('RLS_DENIED'))
    await expect(runWithDatabaseTenantContext({ tenantId: 'tenant-b' }, () => cache.read(input))).rejects.toThrow('RLS_DENIED')
    expect(revision).toHaveBeenCalledTimes(2)
  })

  it('checks policy expiry even without a configuration update', async () => {
    let now = 0
    const cache = new ModelRuntimeCache(async () => 'one')
    const load = vi.fn(async () => ({ expires: now + 10 }))
    const input = { db: database(), tenantId: tenant, domain: 'endpoint' as const, key: '/embeddings', load,
      valid: (value: { expires: number }) => value.expires > now }
    await cache.read(input); now = 11; await cache.read(input)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('uses the shared environment TTL and supports disabling the cache for rollback', async () => {
    const previous = env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS = 60_000
      const cache = new ModelRuntimeCache(async () => 'one')
      const load = vi.fn(async () => 'resolved')
      const input = { db: database(), tenantId: tenant, domain: 'profile' as const, key: 'chat', load }
      await cache.read(input)
      clock.mockReturnValue(60_999); await cache.read(input)
      expect(load).toHaveBeenCalledTimes(1)
      clock.mockReturnValue(61_000); await cache.read(input)
      expect(load).toHaveBeenCalledTimes(2)
      env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS = 0
      await cache.read(input); await cache.read(input)
      expect(load).toHaveBeenCalledTimes(4)
    } finally { clock.mockRestore(); env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS = previous }
  })

  it('gives a slow successful loader the configured reuse lifetime from publication',async()=>{
    const previous=env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS
    const clock=vi.spyOn(Date,'now').mockReturnValue(1000)
    try{
      env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS=1000
      const cache=new ModelRuntimeCache(async()=> 'one'),load=vi.fn(async()=>{clock.mockReturnValue(Date.now()+1500);return {model:'resolved'}})
      const input={db:database(),tenantId:tenant,domain:'profile' as const,key:'slow',load}
      await cache.read(input);clock.mockReturnValue(2501);await cache.read(input)
      expect(load).toHaveBeenCalledTimes(1)
      clock.mockReturnValue(3500);await cache.read(input);expect(load).toHaveBeenCalledTimes(2)
    }finally{clock.mockRestore();env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS=previous}
  })

  it('reuses eight tenants and 21 profile keys despite new per-tick resolver/operation objects',async()=>{
    const debug=vi.spyOn(console,'debug').mockImplementation(()=>{})
    const cache=new ModelRuntimeCache(async()=> 'one'),db=database(),load=vi.fn(async()=>({model:'resolved'}))
    for(let tick=0;tick<2;tick++)for(let t=0;t<8;t++)for(let k=0;k<21;k++){
      const tenantId='tenant-'+t,userId='actor-'+t
      await runWithDatabaseTenantContext({tenantId,userId,tenantRole:'admin',isPlatformAdmin:false,
        canonicalAgentOperation:{tenantId,userId,agentId:'agent',sessionId:'session-'+tick,runId:'run-'+tick,threadId:null,turnId:null,leaseOwner:null,leaseGeneration:null}},()=>
        cache.read({db,tenantId,domain:'profile',key:['resolve',{initializeDefaults:false},tenantId,'runtime-'+k,userId,undefined,undefined],load}))
    }
    expect(load).toHaveBeenCalledTimes(168)
    debug.mockRestore()
  })

  it('coalesces concurrent cold loads but revalidates every waiting consumer', async () => {
    const cache = new ModelRuntimeCache(async () => 'one')
    const load = vi.fn(async () => { await Promise.resolve(); return { model: 'shared-data' } })
    const valid = vi.fn(async () => true)
    const input = { db: database(), tenantId: tenant, domain: 'runtime' as const, key: 'parallel', load, valid }
    const [first, second] = await Promise.all([cache.read(input), cache.read(input)])
    expect(load).toHaveBeenCalledTimes(1)
    expect(valid).toHaveBeenCalledTimes(1)
    expect(first).toEqual(second)
    expect(first).not.toBe(second) // Small mutable results remain isolated.
  })

  it('removes rejected flights so a later caller can load again', async () => {
    const cache = new ModelRuntimeCache(async () => 'one')
    const load = vi.fn(async (): Promise<string> => { await Promise.resolve(); throw new Error('LOAD_FAILED') })
    const input = { db: database(), tenantId: tenant, domain: 'profile' as const, key: 'failed', load }
    const results = await Promise.allSettled([cache.read(input), cache.read(input)])
    expect(results.map(result => result.status)).toEqual(['rejected', 'rejected'])
    expect(load).toHaveBeenCalledTimes(1)
    load.mockImplementationOnce(async () => 'recovered')
    expect(await cache.read(input)).toBe('recovered')
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('shares deeply frozen plain context DATA without freezing loader-owned objects', async () => {
    const cache = new ModelRuntimeCache(async () => 'one')
    const source = { preferences: [{ text: 'complete' }] }
    const input = { db: database(), tenantId: tenant, domain: 'chat_user_context' as const,
      key: 'package', load: async () => source }
    const first = await cache.read(input), second = await cache.read(input)
    expect(first).toBe(second)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.preferences)).toBe(true)
    expect(Object.isFrozen(first.preferences[0])).toBe(true)
    expect(Object.isFrozen(source)).toBe(false)
    source.preferences[0].text = 'caller-owned'
    expect(first.preferences[0].text).toBe('complete')
  })

  it('keeps Date-containing context DATA isolated because freezing cannot protect Date internals', async () => {
    const cache = new ModelRuntimeCache(async () => 'one')
    const input = { db: database(), tenantId: tenant, domain: 'chat_user_context' as const,
      key: 'dated-package', load: async () => ({ at: new Date(1000) }) }
    const first = await cache.read(input)
    first.at.setTime(2000)
    expect((await cache.read(input)).at.getTime()).toBe(1000)
  })

  it('does not reuse the first consumer authority for a coalesced waiter', async () => {
    const cache = new ModelRuntimeCache(async () => 'one')
    const db = database()
    const input = { db, tenantId: tenant, domain: 'credential' as const, key: 'same-data' }
    const first = cache.read({ ...input, load: async () => { await Promise.resolve(); return 'secret' } })
    const denied = cache.read({ ...input, valid: async () => false,
      load: async (): Promise<string> => { throw new Error('RLS_DENIED') } })
    const results = await Promise.allSettled([first, denied])
    expect(results[0]).toEqual({ status: 'fulfilled', value: 'secret' })
    expect(results[1]).toMatchObject({ status: 'rejected', reason: { message: 'RLS_DENIED' } })
  })

})
