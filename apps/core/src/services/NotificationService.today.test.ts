import { afterEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { NotificationService } from './NotificationService'

const tenant = '00000000-0000-4000-8000-000000000001'
const user = '84485db2-0c69-411a-bb35-39eeb31349f1'
const recipients = [{ tenant_id: tenant, user_id: user }]
afterEach(() => vi.restoreAllMocks())
function fixture(input: { rows?: typeof recipients; existing?: boolean; conflict?: boolean; carrier?: boolean; pipelineChanged?: boolean } = {}) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('FROM user_profiles')) return {rows:[{id:user,...recipients[0]}]}
    if (query.sql.startsWith('update "lagebild_section"')) return { rows: input.carrier === false ? [] : [{ user_id: user }] }
    if (query.sql.startsWith('insert into "user_notification"')) {
      if(input.pipelineChanged!==undefined)return {rows:input.pipelineChanged?recipients:[]}
      if (input.conflict) throw Object.assign(new Error('concurrent insert'), { code: '23505' })
      return { rows: [], numAffectedRows: 1n }
    }
    if (query.sql.startsWith('update "user_notification"') || query.sql.includes('UPDATE user_notification')) {
      if (!query.sql.includes('returning') && !query.sql.includes('RETURNING'))
        return { rows: [], numAffectedRows: input.existing ? 1n : 0n }
      return { rows: input.rows ?? recipients, numAffectedRows: BigInt((input.rows ?? recipients).length) }
    }
    return { rows: [] }
  } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler() } })
  const service = new NotificationService(db)
  return { service, queries, close: () => db.destroy(), dirty: () => queries.filter(q => q.sql.startsWith('update "lagebild_section"')) }
}
const info = { tenantId: tenant, userId: user, userProfileId: null, type: 'sara.info', severity: 'info',
  title: 'TEST 10.78 1218', body: null, href: '/today', entityType: null, entityId: null, dedupeKey: 'test-today' }

describe('Today invalidation from existing notification writes', () => {
  it.each(['insert', 'update', 'conflict'] as const)('marks only the exact recipient after successful common %s', async mode => {
    const f = fixture({ existing: mode === 'update', conflict: mode === 'conflict' })
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    await (f.service as any).upsert(info)
    expect(f.dirty()).toHaveLength(1)
    const q = f.dirty()[0]!
    expect(q.parameters).toEqual([tenant, user, 'today'])
    expect(q.sql).toContain('coalesce(stale_since, now())')
    expect(q.sql).toContain('dirty_version + 1')
    expect(q.sql).not.toContain('payload')
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith({ event: 'today_mark_dirty', reason: 'user_notification', tenant_id: tenant, user_id: user })
    await f.close()
  })
  it.each([false,true])('dirties Today only when pipeline UPSERT returns a semantic change (%s)',async changed=>{
    const f=fixture({pipelineChanged:changed})
    vi.spyOn(console,'info').mockImplementation(()=>{})
    await f.service.syncPipelineFindings({scope:'workspace',environment:'demo',tenantId:tenant,
      findings:[{code:'pipeline',key:'TEST 21.10',title:'TEST',body:'TEST'}],measuredCodes:[]})
    expect(f.dirty()).toHaveLength(changed?1:0)
    const insert=f.queries.find(q=>q.sql.startsWith('insert into "user_notification"'))!
    for(const condition of ['user_notification.resolved_at IS NOT NULL','user_notification.title IS DISTINCT FROM excluded.title',
      'user_notification.body IS DISTINCT FROM excluded.body','user_notification.severity IS DISTINCT FROM excluded.severity'])expect(insert.sql).toContain(condition)
    expect(insert.parameters).toContain(tenant);expect(insert.parameters).toContain(user)
    await f.close()
  })
  it.each(['resolveTaskQuestionNotifications', 'resolveTaskReviewNotifications', 'resolveIntegrationIssue'] as const)('does not dirty anything for an unmatched %s', async method => {
    const f = fixture({ rows: [] })
    const input = { tenantId: tenant, askId: 'ask', taskId: 'task', accountId: 'account' }
    await (f.service[method] as any)(input)
    expect(f.dirty()).toHaveLength(0)
    await f.close()
  })
  it('deduplicates returned recipients and never uses the answerer as notification owner', async () => {
    const second = { tenant_id: tenant, user_id: '00000000-0000-4000-8000-000000000002' }
    const f = fixture({ rows: [...recipients, ...recipients, second] })
    vi.spyOn(console, 'info').mockImplementation(() => {})
    await f.service.resolveTaskQuestionNotifications({ tenantId: tenant, askId: 'ask' })
    expect(f.dirty()).toHaveLength(1)
    expect(f.dirty()[0]!.parameters).toEqual([tenant, user, second.user_id, 'today'])
    const source = f.queries[0]!
    expect(source.sql).toContain('"tenant_id" =')
    expect(source.sql).toContain('"resolved_at" is null')
    expect(source.sql).toContain('returning "tenant_id", "user_id"')
    await f.close()
  })
  it.each(['resolveFinishedConditions', 'resolveRecoveredProviderIssues'] as const)('keeps read-side reconciliation %s quiet when no rows complete', async method => {
    const f = fixture({ rows: [] })
    await f.service[method](tenant)
    expect(f.dirty()).toHaveLength(0)
    expect(f.queries[0]!.sql).toContain('RETURNING n.tenant_id, n.user_id')
    await f.close()
  })
  it('invalidates dismiss/read changes without mutating notification state a second time', async () => {
    const f = fixture()
    vi.spyOn(console, 'info').mockImplementation(() => {})
    await f.service.dismiss(tenant, user, 'notice')
    await f.service.markRead(tenant, user, 'notice')
    expect(f.dirty()).toHaveLength(2)
    expect(f.queries.filter(q => q.sql.startsWith('update "user_notification"'))).toHaveLength(2)
    await f.close()
  })
  it('does not create a missing carrier or claim a dirty log without a changed carrier row', async () => {
    const f = fixture({ existing: true, carrier: false })
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    await (f.service as any).upsert(info)
    expect(f.dirty()).toHaveLength(1)
    expect(f.queries.some(q => q.sql.startsWith('insert into "lagebild_section"'))).toBe(false)
    expect(log).not.toHaveBeenCalled()
    await f.close()
  })
  it('marks the final unread reset after a terminal import, without turning toast-only progress into another invalidation', async () => {
    const f = fixture({ existing: true })
    vi.spyOn(console, 'info').mockImplementation(() => {})
    await f.service.recordMailImportActivity({ tenantId: tenant, userId: user, accountId: 'account', jobId: 'job', phase: 'running' })
    expect(f.dirty()).toHaveLength(1)
    await f.service.recordMailImportActivity({ tenantId: tenant, userId: user, accountId: 'account', jobId: 'job', phase: 'finished' })
    expect(f.dirty()).toHaveLength(3)
    await f.close()
  })
  it('suppresses delivery without writing notifications or dirtying Today', async () => {
    const f = fixture()
    await (f.service as any).upsert({ ...info, origin: 'lane_test' })
    expect(f.queries).toHaveLength(0)
    await f.close()
  })
  it('does not invalidate a Today carrier for toast-only acknowledgement', async () => {
    const f = fixture()
    await f.service.markToastShown(tenant, user, ['notice'])
    expect(f.dirty()).toHaveLength(0)
    await f.close()
  })
})
