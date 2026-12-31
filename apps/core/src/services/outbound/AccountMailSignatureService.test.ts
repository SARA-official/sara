import { describe, expect, it } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { AccountMailSignatureService, accountMailSignatureKey } from './AccountMailSignatureService'

const actor = { tenantId: '00000000-0000-4000-8000-000000000001', userId: '10000000-0000-4000-8000-000000000001' }
const google = '20000000-0000-4000-8000-000000000001', microsoft = '20000000-0000-4000-8000-000000000002'
const within = <T>(work: () => T) => runWithDatabaseTenantContext({ ...actor, tenantRole: 'user' }, work)
function fixture() {
  const stored = new Map<string, any>()
  let legacy = 'TEST Grüße & <literal> € 😀\n' + 'x'.repeat(3000)
  const owned = new Set([google, microsoft])
  const f = createRecordingKysely(index => {
    const q = f.queries[index]!, key = q.parameters.find(p => typeof p === 'string' && p.startsWith('outbound.account-signature.v1:')) as string
    if (q.sql.includes('from "integration_account"')) return owned.has(q.parameters[2] as string) ? [{ id: q.parameters[2] }] : []
    if (q.sql.includes('from "user_settings"')) return stored.has(key) ? [{ value: stored.get(key) }] : []
    if (q.sql.includes('FROM public.user_profiles')) return [{ default_signature_template: legacy }]
    if (q.sql.startsWith('insert into "user_settings"') || q.sql.startsWith('update "user_settings"')) {
      const value = q.parameters.find(p => p && typeof p === 'object' && (p as any).schema === 'sara.account-mail-signature.v1')
      stored.set(key, structuredClone(value))
    }
    return []
  })
  return { ...f, service: new AccountMailSignatureService(f.db), stored, owned,
    legacy: () => legacy, changeLegacy: () => { legacy = 'TEST changed legacy' } }
}

describe('TEST 8.39 personal account signatures', () => {
  it('inherits the entire live profile text, with no profile rewrite or 2000-character cap', async () => {
    const f = fixture()
    try { await within(async () => {
      const inherited = await f.service.get(actor, google)
      expect(inherited).toMatchObject({ account_id: google, revision: 1, inherited_from_profile: true, body_text: f.legacy() })
      expect(inherited.body_html).toContain('&lt;literal&gt;')
      expect(inherited.body_text.length).toBeGreaterThan(3000)
      expect(inherited).not.toHaveProperty('legacy_profile_text')
      f.changeLegacy()
      expect(await f.service.get(actor, google)).toMatchObject({ revision: 1, inherited_from_profile: true, body_text: f.legacy(), body_html: '<p>TEST changed legacy</p>' })
      expect(f.stored.get(accountMailSignatureKey(google)).revision).toBe(1)
      expect(f.queries.some(q => /^update.*user_profiles/i.test(q.sql))).toBe(false)
    }) } finally { await f.db.destroy() }
  })
  it('uses the live profile when an old explicit account row is empty, without rewriting its revision', async () => {
    const f = fixture()
    try { await within(async () => {
      await f.service.get(actor, google)
      await f.service.put(actor, google, { expected_revision: 1, body_html: '' })
      f.changeLegacy()
      expect(await f.service.get(actor, google)).toMatchObject({ revision: 2, inherited_from_profile: true, body_text: f.legacy(), body_html: '<p>TEST changed legacy</p>' })
      expect(f.stored.get(accountMailSignatureKey(google))).toMatchObject({ revision: 2, inherited_from_profile: false, body_html: '', body_text: '' })
    }) } finally { await f.db.destroy() }
  })
  it('keeps Google and Microsoft values independent and sanitizes each edit', async () => {
    const f = fixture()
    try { await within(async () => {
      for (const accountId of [google, microsoft]) await f.service.get(actor, accountId)
      await f.service.put(actor, google, { expected_revision: 1, body_html: '<p><strong>TEST Sig G</strong><script>unsafe</script></p>' })
      await f.service.put(actor, microsoft, { expected_revision: 1, body_html: '<p><em>TEST Sig M</em> <a href="https://example.test/">Site</a></p>' })
      f.changeLegacy()
      expect(await f.service.get(actor, google)).toMatchObject({ revision: 2, inherited_from_profile: false, body_html: '<p><strong>TEST Sig G</strong></p>', body_text: 'TEST Sig G' })
      expect(await f.service.get(actor, microsoft)).toMatchObject({ revision: 2, body_text: 'TEST Sig M Site (https://example.test/)' })
      expect(f.stored.get(accountMailSignatureKey(google)).legacy_profile_text.length).toBeGreaterThan(3000)
    }) } finally { await f.db.destroy() }
  })
  it('refuses a stale editor version and allows an explicit empty signature', async () => {
    const f = fixture()
    try { await within(async () => {
      await f.service.get(actor, google)
      await f.service.put(actor, google, { expected_revision: 1, body_html: '<p>TEST latest</p>' })
      await expect(f.service.put(actor, google, { expected_revision: 1, body_html: '<p>TEST stale</p>' }))
        .rejects.toMatchObject({ code: 'ACCOUNT_SIGNATURE_VERSION_CONFLICT', statusCode: 409, currentRevision: 2 })
      expect((await f.service.get(actor, google)).body_text).toBe('TEST latest')
      expect(await f.service.put(actor, google, { expected_revision: 2, body_html: '' })).toMatchObject({ body_html: '', body_text: '', revision: 3 })
    }) } finally { await f.db.destroy() }
  })
  it('does not read or seed settings for another user/tenant account', async () => {
    const f = fixture()
    try { await within(async () => {
      f.owned.delete(google)
      await expect(f.service.get(actor, google)).rejects.toMatchObject({ code: 'ACCOUNT_SIGNATURE_NOT_FOUND' })
      expect(f.queries).toHaveLength(1)
      expect(f.queries[0]!.parameters.slice(0, 3)).toEqual([actor.tenantId, actor.userId, google])
      expect(f.queries[0]!.sql).toContain('for update')
    }) } finally { await f.db.destroy() }
  })
  it('rejects mismatched actor context before SQL', async () => {
    const f = fixture()
    try { await within(async () => {
      await expect(f.service.get({ ...actor, tenantId: google }, google)).rejects.toMatchObject({ code: 'ACCOUNT_SIGNATURE_SCOPE_DENIED' })
      expect(f.queries).toHaveLength(0)
    }) } finally { await f.db.destroy() }
  })
  it('never lets a canonical model operation edit the stored account signature', async () => {
    const f = fixture()
    try { await runWithDatabaseTenantContext({ ...actor, canonicalAgentOperation: {} as never }, async () => {
      await expect(f.service.put(actor, google, { expected_revision: 1, body_html: '<p>TEST model edit</p>' }))
        .rejects.toMatchObject({ code: 'ACCOUNT_SIGNATURE_REQUIRES_HUMAN' })
      expect(f.queries).toHaveLength(0)
    }) } finally { await f.db.destroy() }
  })
})
