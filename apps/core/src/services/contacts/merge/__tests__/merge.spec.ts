import { createHmac } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../../../../config/database'
import { ContactMergeService, mergeIntentHash, resolveFields } from '../service'
import { mergeActor, mergePrincipalActor, orderedGroup, signPreview, verifyPreview, type PreviewClaim } from '../types'
import type { MergePlan } from '../preview'

const a = '00000000-0000-4000-8000-000000000101'
const b = '00000000-0000-4000-8000-000000000102'

describe('W05-A2 merge guards', () => {
  it.each(['admin', 'user', 'viewer', 'guest', null])('keeps the HTTP and principal merge role policy identical for %s', (tenantRole) => {
    const principal = { tenantId: tenant, principalId: actor, tenantRole }
    const request = { tenantId: tenant, user: { id: actor, tenant_role: tenantRole },
      tenantRole } as unknown as FastifyRequest
    for (const write of [false, true]) {
      if (tenantRole === 'admin' || tenantRole === 'user' || (!write && tenantRole === 'viewer')) {
        expect(mergePrincipalActor(principal, write)).toEqual({ tenantId: tenant, userId: actor })
        expect(mergeActor(request, write)).toEqual(mergePrincipalActor(principal, write))
      } else {
        expect(() => mergePrincipalActor(principal, write)).toThrowError('forbidden')
        expect(() => mergeActor(request, write)).toThrowError('forbidden')
      }
    }
  })

  it('rejects missing identity and viewer confirmation before touching the database', async () => {
    const service = new ContactMergeService({} as Kysely<Database>)
    const principal = { tenantId: tenant, principalId: actor, tenantRole: 'user',
      actorContext: { actorType: 'user' as const, actorId: actor, source: 'canonical-agent', traceId: 'chat-step' } }
    await expect(service.previewForPrincipal({ ...principal, principalId: '' }, a, [b]))
      .rejects.toThrowError('unauthorized')
    await expect(service.confirmForPrincipal({ ...principal, tenantRole: 'viewer' }, 'request', []))
      .rejects.toThrowError('forbidden')
  })

  it('W05-A2-T01 uses the same lock order for opposing source/target selections', () => {
    expect(orderedGroup(a, [b])).toEqual([a, b])
    expect(orderedGroup(b, [a])).toEqual([a, b])
  })

  it('W05-A2-T05 rejects a field conflict until the actor chooses an existing value', () => {
    const target = { id: a, first_name: 'Ada', last_name: 'Lovelace', contacts: {} }
    const source = { id: b, first_name: 'Grace', last_name: 'Hopper', contacts: {} }
    const plan = {
      target_contact: target,
      source_contacts: [source],
      field_conflicts: [
        {
          field: 'first_name',
          values: [
            { contact_id: a, value: 'Ada' },
            { contact_id: b, value: 'Grace' },
          ],
        },
      ],
    } as unknown as MergePlan
    expect(() => resolveFields(plan, {})).toThrowError('unresolved_conflict')
    expect(() => resolveFields(plan, { first_name: 'unknown' })).toThrowError('unresolved_conflict')
    expect(resolveFields(plan, { first_name: b }).first_name).toBe('Grace')
  })

  it('hashes sorted caller intent independently of the preview token', () => {
    const first = {
      target_contact_id: a,
      source_contact_ids: [b],
      field_choices: { last_name: a, first_name: b },
      preview_token: 'one',
    }
    const second = {
      ...first,
      field_choices: { first_name: b, last_name: a },
      preview_token: 'two',
    }
    expect(mergeIntentHash([first])).toBe(mergeIntentHash([second]))
    expect(mergeIntentHash([first])).not.toBe(
      mergeIntentHash([{ ...second, target_contact_id: b }])
    )
  })

  it('returns an identical legacy receipt after the source has been redirected', async () => {
    const statements: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () =>
      ({
        executeQuery: async (query: CompiledQuery) => {
          statements.push(query)
          if (query.sql.includes('contact_merge_operation'))
            return {
              rows: [
                {
                  id: '00000000-0000-4000-8000-000000000201',
                  request_hash: mergeIntentHash([
                    { target_contact_id: a, source_contact_ids: [b], field_choices: {} },
                  ]),
                  result: {
                    state: 'complete',
                    groups: [
                      {
                        state: 'applied',
                        target_contact_id: a,
                        source_contact_ids: [b],
                        redirect_ids: [b],
                      },
                    ],
                  },
                },
              ],
            }
          if (query.sql.includes('"contact"')) return { rows: [{ id: a, tenant_id: tenant }] }
          return { rows: [] }
        },
        // eslint-disable-next-line require-yield
        streamQuery: async function* () {
          throw new Error('not used')
        },
      }) as never
    const db = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    const request = {
      tenantId: tenant,
      user: { id: actor, tenant_role: 'user' },
      tenantRole: 'user',
    } as unknown as FastifyRequest
    const service = new ContactMergeService(db)
    expect((await service.mergeLegacy(request, b, a)).id).toBe(a)
    expect((await service.mergeLegacy(request, b, a)).id).toBe(a)
    expect(
      statements.filter((statement) => statement.sql.includes('contact_merge_operation'))
    ).toHaveLength(2)
    expect(
      statements.some((statement) => /from public\.contact(?![_a-z])/.test(statement.sql))
    ).toBe(false)
    const replay = await service.confirmForPrincipal({ tenantId: tenant, principalId: actor,
      tenantRole: 'user', actorContext: { actorType: 'user', actorId: actor,
        source: 'canonical-agent', traceId: 'chat-step' } }, `legacy:${b}:${a}`, [{
      target_contact_id: a, source_contact_ids: [b], field_choices: {}, preview_token: 'expired',
    }])
    expect(replay.state).toBe('complete')
    expect(replay.groups[0]).toMatchObject({ state: 'applied', target_contact_id: a })
    const receipt = statements.filter((statement) => statement.sql.includes('contact_merge_operation'))
    expect(receipt).toHaveLength(4)
    expect(receipt.at(-1)!.parameters).toEqual([tenant, actor, `legacy:${b}:${a}`])
    await db.destroy()
  })
})

const tenant = '00000000-0000-4000-8000-000000000001'
const actor = '00000000-0000-4000-8000-000000000011'


describe('merge preview signing uses the existing API and worker secret contract', () => {
  const dedicated = 'fixture-dedicated-merge-key-material-32'
  const jwt = 'fixture-legacy-jwt-key-material-over32'
  const supabase = 'fixture-supabase-jwt-key-material-over32'
  const claim = (): PreviewClaim => ({ v: 1, tenantId: tenant, userId: actor,
    targetId: a, sourceIds: [b], versions: { [a]: 7, [b]: 3 },
    digest: 'fixture-plan-digest', expiresAt: Date.now() + 600_000 })

  function signingEnvironment(merge: string | undefined, legacy: string | undefined, canonical: string | undefined) {
    for (const [name, value] of [
      ['CONTACTS_MERGE_SECRET', merge], ['JWT_SECRET', legacy], ['SUPABASE_JWT_SECRET', canonical],
    ] as const) {
      vi.stubEnv(name, value ?? '')
      if (value === undefined) delete process.env[name]
    }
  }

  afterEach(() => vi.unstubAllEnvs())

  it.each([
    [dedicated, jwt, supabase, dedicated],
    [undefined, jwt, supabase, jwt],
    [undefined, jwt, undefined, jwt],
    [undefined, undefined, supabase, supabase],
  ])('preserves configured signing-key precedence (%s, %s)', (merge, legacy, canonical, expected) => {
    signingEnvironment(merge, legacy, canonical)
    const input = claim()
    const token = signPreview(input)
    const [body, signature] = token.split('.')
    expect(signature).toBe(createHmac('sha256', expected!).update(body!).digest('base64url'))
    expect(verifyPreview(token, tenant, actor)).toEqual(input)
  })

  it.each([
    [undefined, undefined, undefined],
    [undefined, undefined, 'short'],
    ['', jwt, supabase],
    ['short', jwt, supabase],
    [undefined, '', supabase],
    [undefined, 'short', supabase],
  ])('fails closed on missing or invalid explicitly preferred signing material (%s, %s)', (merge, legacy, canonical) => {
    signingEnvironment(merge, legacy, canonical)
    expect(() => signPreview(claim())).toThrowError('unavailable')
  })

  it('keeps tenant, principal, signature and expiry checks with the deployed Supabase-only environment shape', () => {
    signingEnvironment(undefined, undefined, supabase)
    const input = claim()
    const token = signPreview(input)
    expect(() => verifyPreview(token, b, actor)).toThrowError('stale_preview')
    expect(() => verifyPreview(token, tenant, b)).toThrowError('stale_preview')
    const [body, signature] = token.split('.')
    const changed = Buffer.from(JSON.stringify({ ...input, targetId: b })).toString('base64url')
    expect(() => verifyPreview(`${changed}.${signature}`, tenant, actor)).toThrowError('stale_preview')
    expect(() => verifyPreview(`${body}.${signature}x`, tenant, actor)).toThrowError('stale_preview')
    const expired = signPreview({ ...input, expiresAt: Date.now() - 1 })
    expect(() => verifyPreview(expired, tenant, actor)).toThrowError('stale_preview')
  })

  it('signs real UI and principal previews with the same existing key and exact canonical plan bindings', async () => {
    signingEnvironment(undefined, undefined, supabase)
    const rows = [
      { id: a, tenant_id: tenant, first_name: 'Ada', last_name: 'Example', contacts: { email: 'ada.primary@example.test', emails: [{ label: 'Secondary', value: 'ada.secondary@example.test' }] }, tags: {}, metadata: {}, record_version: 7 },
      { id: b, tenant_id: tenant, first_name: 'Ada', last_name: 'Example', contacts: { email: 'ada.other@example.test' }, tags: {}, metadata: {}, record_version: 3 },
    ]
    const statements: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
      statements.push(query)
      if (query.sql.includes('select id, tenant_id, first_name')) return { rows }
      if (query.sql.includes('select p.id, p.deleted_at')) return { rows: rows.map(row => ({ id: row.id, trashed: false, merged: false })) }
      return { rows: [] }
    } }) as never
    const db = new Kysely<Database>({ dialect: {
      createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: instance => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    } })
    try {
      const service = new ContactMergeService(db)
      const principal = { tenantId: tenant, principalId: actor, tenantRole: 'user',
        actorContext: { actorType: 'user' as const, actorId: actor, source: 'canonical-agent', traceId: 'fixture-preview-step' } }
      const request = { tenantId: tenant, tenantRole: 'user', user: { id: actor, tenant_role: 'user' } } as unknown as FastifyRequest
      const chatPreview = await service.previewForPrincipal(principal, a, [b])
      const uiPreview = await service.preview(request, a, [b])
      for (const preview of [chatPreview, uiPreview]) {
        expect(verifyPreview(preview.preview_token, tenant, actor)).toMatchObject({
          v: 1, tenantId: tenant, userId: actor, targetId: a, sourceIds: [b],
          versions: { [a]: 7, [b]: 3 }, digest: preview.digest,
        })
        expect(preview.target_contact.contacts).toEqual(rows[0]!.contacts)
        expect(preview.source_contacts[0]!.contacts).toEqual(rows[1]!.contacts)
        expect(preview.field_conflicts).toEqual([{ field: 'contacts.email', values: [
          { contact_id: a, value: 'ada.primary@example.test' }, { contact_id: b, value: 'ada.other@example.test' },
        ] }])
      }
      expect(chatPreview.digest).toBe(uiPreview.digest)
      expect(statements.every(query => /^\s*select/i.test(query.sql))).toBe(true)
    } finally {
      await db.destroy()
    }
  })
})
