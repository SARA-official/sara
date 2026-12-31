import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  catchUpReleasedEmailAttachments,
  isEmailIndexAttachmentReleased,
  releasedEmailAttachments,
} from './EmailIndexAttachmentRelease'

const prepare = vi.hoisted(() => vi.fn())
vi.mock('../AssetService', () => ({
  AssetService: class {
    prepareEmailAttachmentIngest = prepare
  },
}))
const tenant = '00000000-0000-4000-8000-000000000001',
  user = '00000000-0000-4000-8000-000000000002'
const scope = { tenantId: tenant, userId: user },
  cutoff = new Date('2026-09-29T08:20:00Z')
const row = {
  id: '00000000-0000-4000-8000-000000000003',
  email_message_id: '00000000-0000-4000-8000-000000000004',
  filename: 'signal.txt',
  mime_type: 'text/plain',
  size_bytes: 20,
  source_provider: 'imap',
  source_account_id: user,
  source_object_id: 'part-1',
  provider_message_id: 'mail-1',
  provider_attachment_id: 'part-1',
  release_source_hash: 'a'.repeat(64),
}
const owner = <T>(fn: () => T) =>
  runWithDatabaseTenantContext({ ...scope, tenantRole: 'worker' }, fn)
const databases: Kysely<any>[] = []
function fixture() {
  const state = { probe: false, enabled: true, locked: true, rows: [row], queries: [] as CompiledQuery[] }
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (q: CompiledQuery) => {
        state.queries.push(q)
        if (q.sql.includes('from "user_settings"'))
          return {
            rows: [
              {
                value: {
                  enabled: state.enabled,
                  folders: ['00000000-0000-4000-8000-000000000020'],
                  max_per_day: 20,
                },
              },
            ],
          }
        if (q.sql.includes("AND approval_origin='probe' LIMIT 1")) return { rows: state.probe ? [{}] : [] }
        if (q.sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked: state.locked }] }
        if (q.sql.includes('email_index_attachment_release_v1')) return { rows: state.rows }
        return { rows: [] }
      },
      streamQuery: async function* () {
        yield { rows: [] }
      },
    }) as never
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  databases.push(db)
  return { db, state }
}
afterEach(async () => {
  prepare.mockReset()
  for (const db of databases.splice(0)) await db.destroy()
})

describe('signal-only attachment catch-up', () => {
  it('keeps discovery OFF by default setting and serializes admitted work without another provider path', async () => {
    const { db, state } = fixture()
    state.enabled = false
    expect(await owner(() => catchUpReleasedEmailAttachments(db, scope, cutoff))).toMatchObject({
      selected: 0,
      queued: 0,
    })
    expect(state.queries.some((q) => q.sql.includes('email_index_attachment_release_v1'))).toBe(
      false
    )
    state.enabled = true
    state.locked = false
    expect(await owner(() => catchUpReleasedEmailAttachments(db, scope, cutoff))).toMatchObject({
      selected: 0,
      queued: 0,
    })
    expect(prepare).not.toHaveBeenCalled()
    state.locked = true
    expect(await owner(() => catchUpReleasedEmailAttachments(db, scope, cutoff))).toEqual({
      selected: 1,
      queued: 1,
      failed: 0,
      withheld: 0,
    })
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        email_attachment_id: row.id,
        index_release_source_hash: row.release_source_hash,
        source_provider: 'imap',
        provider_attachment_id: 'part-1',
      })
    )
  })
  it('continues catch-up with settings OFF only for an existing probe, through the same guarded query', async () => {
    const { db, state } = fixture()
    state.enabled = false
    state.probe = true
    expect(await owner(() => catchUpReleasedEmailAttachments(db, scope, cutoff))).toMatchObject({ selected: 1, queued: 1 })
    const query = state.queries.find(q => q.sql.includes('email_index_attachment_release_v1'))!
    for (const guard of ["index_approval.approval_origin='probe'", 'index_current.source_hash=index_approval.source_hash',
      '"mail_verdict"."admission"', 'policy.no_ai_usage', 'sensitivity', 'attachment.tenant_id', 'attachment.user_id']) {
      expect(query.sql).toContain(guard)
    }
  })
  it('keeps a revoked item withheld and backs off ordinary admission failures for five minutes', async () => {
    const { db, state } = fixture()
    prepare.mockRejectedValueOnce({ code: 'EMAIL_INDEX_RELEASE_REVOKED' })
    expect(await owner(() => catchUpReleasedEmailAttachments(db, scope, cutoff))).toMatchObject({
      withheld: 1,
      failed: 0,
    })
    prepare.mockRejectedValueOnce(new Error('quota exceeded'))
    expect(await owner(() => catchUpReleasedEmailAttachments(db, scope, cutoff))).toMatchObject({
      failed: 1,
      queued: 0,
    })
    expect(
      state.queries.some(
        (q) =>
          q.sql.startsWith('update "email_attachment"') &&
          q.parameters.includes(tenant) &&
          q.parameters.includes(user) &&
          q.parameters.includes(row.id)
      )
    ).toBe(true)
    expect(releasedEmailAttachments(scope, cutoff).compile(db).sql).toContain(
      "interval '5 minutes'"
    )
  })
  it('requires exact source hash, source pointer and owner; a worker can bind only to the actual owner', async () => {
    const { db, state } = fixture()
    expect(
      await owner(() =>
        isEmailIndexAttachmentReleased(db, scope, row.id, row.release_source_hash, cutoff, row)
      )
    ).toBe(true)
    expect(
      await owner(() =>
        isEmailIndexAttachmentReleased(db, scope, row.id, row.release_source_hash, cutoff, {
          ...row,
          provider_attachment_id: 'changed',
        })
      )
    ).toBe(false)
    expect(
      await isEmailIndexAttachmentReleased(db, scope, row.id, row.release_source_hash, cutoff)
    ).toBe(false)
    expect(
      await runWithDatabaseTenantContext({ ...scope, userId: tenant }, () =>
        isEmailIndexAttachmentReleased(db, scope, row.id, row.release_source_hash, cutoff)
      )
    ).toBe(false)
    expect(
      await runWithDatabaseTenantContext({ tenantRole: 'worker' }, () =>
        isEmailIndexAttachmentReleased(db, scope, row.id, row.release_source_hash, cutoff)
      )
    ).toBe(true)
    state.rows = []
    expect(
      await owner(() =>
        isEmailIndexAttachmentReleased(db, scope, row.id, row.release_source_hash, cutoff)
      )
    ).toBe(false)
  })
  it('compiles all existing source fences and correlates the approval to its exact current source hash', () => {
    const { db } = fixture()
    const q = releasedEmailAttachments(scope, cutoff, {
      id: row.id,
      expectedHash: row.release_source_hash,
    }).compile(db)
    for (const token of [
      '"mail_verdict"."admission"',
      'source_hash=index_approval.source_hash',
      'index_approval.source_hash="approval"."source_hash"',
      'release_setting',
      'release_folder',
      'max_per_day',
      'source.user_id=attachment.user_id',
      'm.user_id=attachment.user_id',
      'm.provider_message_id=source.provider_message_id',
      'attachment.deleted_at IS NULL',
      "attachment.sync_state='active'",
      'asset.no_ai_usage',
      'policy.no_ai_usage',
      'sensitivity',
      'email_sender_policy',
      'email_sender_domain_policy',
      'account.status',
      'attachment.asset_id IS NULL',
    ])
      expect(q.sql).toContain(token)
    expect(q.parameters).toEqual(
      expect.arrayContaining([tenant, user, row.id, row.release_source_hash])
    )
  })
})
