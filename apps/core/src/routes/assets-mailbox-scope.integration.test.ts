import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import { Kysely, sql } from 'kysely'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Database } from '../config/database'
import {
  cleanupTenant,
  createEmailMessage,
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
  id,
} from '../tests/heartbeat/test-fixtures'

// The signed download URL needs a signing secret of at least 32 characters. A non-secret test value
// is used only when the integration environment carries none.
vi.hoisted(() => {
  if (!process.env.JWT_SECRET && !process.env.SUPABASE_JWT_SECRET) {
    process.env.JWT_SECRET = 'assets-mailbox-scope-test-signing-value-not-a-secret'
  }
})

// Only authentication is replaced, and like the real hook the mock enters the database tenant
// context: the scheduled lane runs Core as the restricted sara_app role under FORCE RLS, where a
// request without that context reads no tenant row at all.
vi.mock('../middleware/auth', async (importOriginal) => {
  const { enterDatabaseTenantContext } = await import('../services/DatabaseTenantContext')
  return {
    ...(await importOriginal<typeof import('../middleware/auth')>()),
    requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
      const tenantId = request.headers['x-test-tenant-id']
      const userId = request.headers['x-test-user-id']
      if (typeof tenantId !== 'string' || typeof userId !== 'string') return
      request.tenantId = tenantId
      request.user = { id: userId, email: 'test@example.invalid', tenant_id: tenantId }
      enterDatabaseTenantContext({
        tenantId,
        userId,
        tenantRole: 'user',
        isPlatformAdmin: false,
      })
    },
  }
})

import { assetRoutes } from './assets'
import { assetService } from '../services/AssetService'
import { WorkspaceDocumentReadGateway } from '../services/read-adapters/WorkspaceDocumentReadGateway'

/**
 * #1294, DAM slice: an asset ingested from an email attachment belongs to the member whose mailbox
 * received the parent email. On every user-facing DAM route the owner sees it with an explicit
 * private marker; a colleague -- with an active mailbox of their own -- gets exactly the answer an
 * asset that does not exist gets, cannot change or delete it, and never sees it listed. Workspace
 * assets keep tenant scope. The chat document read (workspace_read document) is scoped the same way.
 */
describe('DAM asset routes — attachment owner scope via the parent email mailbox', () => {
  const tenantId = id()
  const ownerUserId = id()
  const colleagueUserId = id()
  const noMailboxUserId = id()
  const secretToken = `term-sheet-${id().slice(0, 8)}`
  const workspaceToken = `handbook-${id().slice(0, 8)}`
  let db: Kysely<Database>
  let app: FastifyInstance
  let ownerAccountId: string
  let ownerMessageId: string

  // Identified through email_attachment.asset_id only (identification record 1).
  const attachmentAssetId = id()
  // Identified through asset_sources with a parent email only (identification record 2).
  const sourcedAssetId = id()
  // A second attachment each for the colleague's refused mutations and the owner's own mutations,
  // so no test depends on another's order.
  const mutationAttachmentAssetId = id()
  const ownerMutationAttachmentAssetId = id()
  // An uploaded workspace document with no mail provenance.
  const workspaceAssetId = id()
  const allAssetIds = [
    attachmentAssetId,
    sourcedAssetId,
    mutationAttachmentAssetId,
    ownerMutationAttachmentAssetId,
    workspaceAssetId,
  ]

  function jsonb(value: unknown) {
    return sql`${JSON.stringify(value)}::jsonb`
  }

  /** The error code, in the production envelope (`server.ts`) or Fastify's default one. */
  function errorCode(body: { code?: string; error?: { code?: string } | string }) {
    return typeof body.error === 'object' ? body.error?.code : body.code
  }

  function headersFor(userId: string) {
    return { 'x-test-tenant-id': tenantId, 'x-test-user-id': userId }
  }

  // The account's trigger refreshes the contact overview and accepts the change only inside the tenant.
  async function setMailboxStatus(status: 'active' | 'revoked' | 'paused' | 'error') {
    await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(trx)
      const result = await trx
        .updateTable('integration_account')
        .set({ status } as any)
        .where('id', '=', ownerAccountId)
        .executeTakeFirst()
      expect(result.numUpdatedRows).toBe(1n)
    })
  }

  async function insertAsset(assetId: string, title: string, text: string, versions = 1) {
    await db
      .insertInto('assets')
      .values({
        id: assetId,
        tenant_id: tenantId,
        owner_id: ownerUserId,
        title,
        description: null,
        original_filename: `${title}.pdf`,
        mime: 'application/pdf',
        size_bytes: 120,
        read_only: false,
        no_ai_usage: false,
        current_version: versions,
        status: 'ready',
      } as any)
      .execute()
    for (let versionNumber = 1; versionNumber <= versions; versionNumber += 1) {
      const versionId = id()
      await db
        .insertInto('asset_versions')
        .values({
          id: versionId,
          asset_id: assetId,
          version_number: versionNumber,
          storage_bucket: 'assets',
          storage_path: `tests/${assetId}/v${versionNumber}.pdf`,
          filename: `${title}.pdf`,
          mime: 'application/pdf',
          size_bytes: 120,
          checksum: null,
          metadata: jsonb({}),
          status: 'ready',
          created_by: ownerUserId,
        } as any)
        .execute()
      await db
        .insertInto('asset_text')
        .values({
          asset_version_id: versionId,
          text_plain: text,
          text_source: 'pdf_native',
          confidence: 1,
        } as any)
        .execute()
    }
  }

  async function linkAsEmailAttachment(assetId: string) {
    const version = await db
      .selectFrom('asset_versions')
      .select('id')
      .where('asset_id', '=', assetId)
      .orderBy('version_number', 'desc')
      .executeTakeFirstOrThrow()
    await db
      .insertInto('email_attachment')
      .values({
        id: id(),
        tenant_id: tenantId,
        user_id: ownerUserId,
        email_message_id: ownerMessageId,
        source_provider: 'imap',
        source_account_id: ownerAccountId,
        source_object_id: `attachment-${assetId}`,
        filename: 'attachment.pdf',
        mime_type: 'application/pdf',
        size_bytes: 120,
        asset_id: assetId,
        asset_version_id: version.id,
        dam_ingest_status: 'ready',
        is_inline: false,
        disposition: 'attachment',
        raw: jsonb({}),
      } as any)
      .execute()
  }

  async function assetState(assetId: string) {
    return db
      .selectFrom('assets')
      .select(['title', 'no_ai_usage', 'deleted_at', 'current_version'])
      .where('id', '=', assetId)
      .executeTakeFirstOrThrow()
  }

  async function inject(
    method: 'GET' | 'PATCH' | 'DELETE' | 'POST',
    url: string,
    userId: string,
    payload?: Record<string, unknown>
  ) {
    return app.inject({
      method,
      url,
      headers: {
        ...headersFor(userId),
        ...(payload ? { 'content-type': 'application/json' } : {}),
      },
      ...(payload ? { payload } : {}),
    })
  }

  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
    ownerAccountId = await createIntegrationAccount(db, { tenantId, userId: ownerUserId })
    // The colleague has an active mailbox of their own: invisibility must not depend on having none.
    await createIntegrationAccount(db, { tenantId, userId: colleagueUserId })
    ownerMessageId = await createEmailMessage(db, {
      tenantId,
      userId: ownerUserId,
      accountId: ownerAccountId,
    })

    await insertAsset(attachmentAssetId, 'attachment-term-sheet', `Confidential ${secretToken}.`)
    await linkAsEmailAttachment(attachmentAssetId)

    await insertAsset(sourcedAssetId, 'sourced-attachment', `Sourced ${secretToken}.`)
    await db
      .insertInto('asset_sources')
      .values({
        id: id(),
        asset_id: sourcedAssetId,
        source_provider: 'imap',
        source_account_id: ownerAccountId,
        source_object_id: `provider-attachment-${sourcedAssetId}`,
        source_parent_type: 'email_message',
        source_parent_id: ownerMessageId,
      } as any)
      .execute()

    await insertAsset(
      mutationAttachmentAssetId,
      'mutation-attachment',
      `Mutation ${secretToken}.`,
      2
    )
    await linkAsEmailAttachment(mutationAttachmentAssetId)
    await insertAsset(ownerMutationAttachmentAssetId, 'owner-mutation-attachment', 'Owner only.')
    await linkAsEmailAttachment(ownerMutationAttachmentAssetId)

    await insertAsset(workspaceAssetId, 'workspace-handbook', `Workspace ${workspaceToken}.`)

    app = Fastify()
    await app.register(assetRoutes)
    await app.ready()
  })

  afterAll(async () => {
    await app?.close()
    // Knowledge refresh and invalidation are queued fire-and-forget by the mutations under test.
    await new Promise((resolve) => setTimeout(resolve, 500))
    await db.deleteFrom('ai_knowledge_job').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('asset_audit_log').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('email_attachment').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('asset_sources').where('asset_id', 'in', allAssetIds).execute()
    await db.deleteFrom('assets').where('id', 'in', allAssetIds).execute()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('shows the owner their attachment assets with the explicit private marker', async () => {
    for (const assetId of [attachmentAssetId, sourcedAssetId]) {
      const detail = await inject('GET', `/api/assets/${assetId}`, ownerUserId)
      expect(detail.statusCode).toBe(200)
      expect(detail.json().visibility).toMatchObject({
        scope: 'private_mail_attachment',
        label: 'Private mail attachment',
        shareable: false,
      })
      expect(detail.json().current_text.text_plain).toContain(secretToken)
      expect(detail.json()).not.toHaveProperty('is_mail_attachment')

      const download = await inject('GET', `/api/assets/${assetId}/download`, ownerUserId)
      expect(download.statusCode).toBe(200)
      expect(download.json().asset_id).toBe(assetId)
    }

    const list = await inject('GET', '/api/assets?limit=100', ownerUserId)
    expect(list.statusCode).toBe(200)
    const items = list.json().items as Array<{ id: string; visibility?: { scope: string } }>
    const byId = new Map(items.map((item) => [item.id, item]))
    expect(byId.get(attachmentAssetId)?.visibility?.scope).toBe('private_mail_attachment')
    expect(byId.get(sourcedAssetId)?.visibility?.scope).toBe('private_mail_attachment')
    // A workspace asset carries no marker: its response is unchanged.
    expect(byId.get(workspaceAssetId)).toBeDefined()
    expect(byId.get(workspaceAssetId)).not.toHaveProperty('visibility')
  })

  it('answers a colleague exactly like an asset that does not exist, on every read route', async () => {
    const missingAssetId = id()
    for (const assetId of [attachmentAssetId, sourcedAssetId]) {
      for (const suffix of ['', '/download']) {
        const foreign = await inject('GET', `/api/assets/${assetId}${suffix}`, colleagueUserId)
        const missing = await inject(
          'GET',
          `/api/assets/${missingAssetId}${suffix}`,
          colleagueUserId
        )
        expect(foreign.statusCode, `${suffix || 'detail'} for ${assetId}`).toBe(404)
        expect(foreign.statusCode).toBe(missing.statusCode)
        expect(foreign.json()).toEqual(missing.json())
        expect(foreign.body).not.toContain(secretToken)
      }
    }
  })

  it('omits another member attachments from the colleague list before paging, search included', async () => {
    const pageIds: string[] = []
    let cursor: string | null = null
    // A page size of 1 walks the whole keyset: a hidden row would otherwise surface as a short page
    // or a cursor that points at it.
    do {
      const url: string = `/api/assets?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
      const page = await inject('GET', url, colleagueUserId)
      expect(page.statusCode).toBe(200)
      const body = page.json() as { items: Array<{ id: string }>; next_cursor: string | null }
      if (body.next_cursor) expect(body.items).toHaveLength(1)
      pageIds.push(...body.items.map((item) => item.id))
      cursor = body.next_cursor
    } while (cursor)

    expect(pageIds).toEqual([workspaceAssetId])

    const search = await inject(
      'GET',
      `/api/assets?search=${encodeURIComponent(secretToken)}`,
      colleagueUserId
    )
    expect(search.statusCode).toBe(200)
    expect(search.json().items).toEqual([])

    const ownerSearch = await inject(
      'GET',
      `/api/assets?search=${encodeURIComponent(secretToken)}`,
      ownerUserId
    )
    expect(
      ownerSearch
        .json()
        .items.map((item: { id: string }) => item.id)
        .sort()
    ).toEqual([attachmentAssetId, sourcedAssetId, mutationAttachmentAssetId].sort())
  })

  it('refuses every colleague mutation with the not-found answer and changes nothing', async () => {
    const missingAssetId = id()
    const before = await assetState(mutationAttachmentAssetId)
    const attempts: Array<[method: 'PATCH' | 'DELETE' | 'POST', suffix: string, payload?: object]> =
      [
        ['PATCH', '', { title: 'colleague overwrite', no_ai_usage: true, entity_links: [] }],
        ['DELETE', '', undefined],
        ['DELETE', '/version/1', undefined],
        ['POST', '/version', { filename: 'replacement.pdf', mime: 'application/pdf', size: 10 }],
      ]

    for (const [method, suffix, payload] of attempts) {
      const foreign = await inject(
        method,
        `/api/assets/${mutationAttachmentAssetId}${suffix}`,
        colleagueUserId,
        payload as Record<string, unknown> | undefined
      )
      const missing = await inject(
        method,
        `/api/assets/${missingAssetId}${suffix}`,
        colleagueUserId,
        payload as Record<string, unknown> | undefined
      )
      expect(foreign.statusCode, `${method} ${suffix}`).toBe(404)
      expect(errorCode(foreign.json())).toBe('NOT_FOUND')
      expect(foreign.json()).toEqual(missing.json())
    }

    const versionRow = await db
      .selectFrom('asset_versions')
      .select('id')
      .where('asset_id', '=', mutationAttachmentAssetId)
      .where('version_number', '=', 1)
      .executeTakeFirstOrThrow()
    const foreignFinalize = await inject('POST', '/api/assets/finalize-upload', colleagueUserId, {
      asset_id: mutationAttachmentAssetId,
      asset_version_id: versionRow.id,
      actual_size: 120,
    })
    const missingFinalize = await inject('POST', '/api/assets/finalize-upload', colleagueUserId, {
      asset_id: missingAssetId,
      asset_version_id: id(),
      actual_size: 120,
    })
    expect(foreignFinalize.statusCode).toBeGreaterThanOrEqual(400)
    expect(foreignFinalize.statusCode).toBe(missingFinalize.statusCode)
    expect(foreignFinalize.json()).toEqual(missingFinalize.json())

    expect(await assetState(mutationAttachmentAssetId)).toEqual(before)
    const liveVersions = await db
      .selectFrom('asset_versions')
      .select(['version_number', 'status'])
      .where('asset_id', '=', mutationAttachmentAssetId)
      .where('deleted_at', 'is', null)
      .orderBy('version_number')
      .execute()
    expect(liveVersions.map((row) => row.version_number)).toEqual([1, 2])
    expect(liveVersions.every((row) => row.status === 'ready')).toBe(true)
    const colleagueAudit = await db
      .selectFrom('asset_audit_log')
      .select('action')
      .where('asset_id', '=', mutationAttachmentAssetId)
      .where('actor_id', '=', colleagueUserId)
      .execute()
    expect(colleagueAudit).toEqual([])
  })

  it('lets the owner change and delete their own attachment, marker included', async () => {
    const patched = await inject(
      'PATCH',
      `/api/assets/${ownerMutationAttachmentAssetId}`,
      ownerUserId,
      {
        title: 'owner renamed',
      }
    )
    expect(patched.statusCode).toBe(200)
    expect(patched.json().title).toBe('owner renamed')
    expect(patched.json().visibility.scope).toBe('private_mail_attachment')

    // The version insert is an INSERT ... SELECT from the owner-scoped asset. Storage is not part of
    // this proof: the bucket check is skipped and the signed upload URL may fail afterwards, but the
    // scoped insert and the asset update must have landed.
    ;(assetService as unknown as { bucketEnsured: boolean }).bucketEnsured = true
    await inject('POST', `/api/assets/${ownerMutationAttachmentAssetId}/version`, ownerUserId, {
      filename: 'owner-replacement.pdf',
      mime: 'application/pdf',
      size: 10,
    })
    const added = await db
      .selectFrom('asset_versions')
      .select(['version_number', 'status', 'created_by'])
      .where('asset_id', '=', ownerMutationAttachmentAssetId)
      .where('deleted_at', 'is', null)
      .orderBy('version_number')
      .execute()
    expect(added).toEqual([
      expect.objectContaining({ version_number: 1 }),
      { version_number: 2, status: 'uploading', created_by: ownerUserId },
    ])
    expect((await assetState(ownerMutationAttachmentAssetId)).current_version).toBe(2)

    const versionDeleted = await inject(
      'DELETE',
      `/api/assets/${ownerMutationAttachmentAssetId}/version/2`,
      ownerUserId
    )
    expect(versionDeleted.statusCode).toBe(200)
    expect(versionDeleted.json().current_version).toBe(1)

    const deleted = await inject(
      'DELETE',
      `/api/assets/${ownerMutationAttachmentAssetId}`,
      ownerUserId
    )
    expect(deleted.statusCode).toBe(204)
    expect((await assetState(ownerMutationAttachmentAssetId)).deleted_at).not.toBeNull()
  })

  it('keeps workspace assets readable and editable by every member', async () => {
    const detail = await inject('GET', `/api/assets/${workspaceAssetId}`, colleagueUserId)
    expect(detail.statusCode).toBe(200)
    expect(detail.json()).not.toHaveProperty('visibility')
    expect(detail.json().current_text.text_plain).toContain(workspaceToken)

    const download = await inject(
      'GET',
      `/api/assets/${workspaceAssetId}/download`,
      colleagueUserId
    )
    expect(download.statusCode).toBe(200)

    const patched = await inject('PATCH', `/api/assets/${workspaceAssetId}`, colleagueUserId, {
      description: 'edited by a colleague',
    })
    expect(patched.statusCode).toBe(200)
    expect(patched.json().description).toBe('edited by a colleague')
  })

  it('reads no attachment asset for a user without, or with only a revoked, mailbox (negative check)', async () => {
    for (const userId of [noMailboxUserId]) {
      const detail = await inject('GET', `/api/assets/${attachmentAssetId}`, userId)
      expect(detail.statusCode).toBe(404)
      const list = await inject('GET', '/api/assets?limit=100', userId)
      expect(list.json().items.map((item: { id: string }) => item.id)).toEqual([workspaceAssetId])
    }

    await setMailboxStatus('revoked')
    try {
      const revoked = await inject('GET', `/api/assets/${attachmentAssetId}`, ownerUserId)
      expect(revoked.statusCode).toBe(404)
      expect(errorCode(revoked.json())).toBe('NOT_FOUND')
    } finally {
      await setMailboxStatus('active')
    }
  })

  it('keeps the owner their attachments while the mailbox is in error or paused, on these routes only', async () => {
    const gateway = new WorkspaceDocumentReadGateway(db)
    for (const status of ['paused', 'error'] as const) {
      await setMailboxStatus(status)
      try {
        const detail = await inject('GET', `/api/assets/${attachmentAssetId}`, ownerUserId)
        expect(detail.statusCode, status).toBe(200)
        expect(detail.json().visibility.scope, status).toBe('private_mail_attachment')
        const download = await inject('GET', `/api/assets/${sourcedAssetId}/download`, ownerUserId)
        expect(download.statusCode, status).toBe(200)
        const list = await inject('GET', '/api/assets?limit=100', ownerUserId)
        expect(
          list.json().items.map((item: { id: string }) => item.id),
          status
        ).toEqual(expect.arrayContaining([attachmentAssetId, sourcedAssetId]))

        // A colleague still gets exactly the not-found answer.
        const foreign = await inject('GET', `/api/assets/${attachmentAssetId}`, colleagueUserId)
        const missing = await inject('GET', `/api/assets/${id()}`, colleagueUserId)
        expect(foreign.statusCode, status).toBe(404)
        expect(foreign.json()).toEqual(missing.json())

        // Model-facing reads keep the 'active'-only rule: the chat document read does not.
        const chat = await gateway.recency({
          domain: 'document',
          tenantId,
          userId: ownerUserId,
          answerContract: 'list',
          readMode: 'recency',
          count: 100,
        } as any)
        expect(
          chat.records.map((record) => record.ref),
          status
        ).not.toContain(`asset:${attachmentAssetId}`)
      } finally {
        await setMailboxStatus('active')
      }
    }
  })

  it('scopes the chat document read (workspace_read document) the same way', async () => {
    const gateway = new WorkspaceDocumentReadGateway(db)
    const read = (userId: string, recordRef?: string) =>
      recordRef
        ? gateway.detail({
            domain: 'document',
            tenantId,
            userId,
            answerContract: 'fact',
            readMode: 'detail',
            recordRef,
            count: 1,
          } as any)
        : gateway.recency({
            domain: 'document',
            tenantId,
            userId,
            answerContract: 'list',
            readMode: 'recency',
            count: 100,
          } as any)

    const ownerList = await read(ownerUserId)
    const ownerRefs = ownerList.records.map((record) => record.ref)
    expect(ownerRefs).toEqual(
      expect.arrayContaining([`asset:${attachmentAssetId}`, `asset:${workspaceAssetId}`])
    )
    const ownerAttachment = ownerList.records.find(
      (record) => record.ref === `asset:${attachmentAssetId}`
    )
    expect(ownerAttachment?.visibility).toMatchObject({ scope: 'private_mail_attachment' })
    expect(
      ownerList.records.find((record) => record.ref === `asset:${workspaceAssetId}`)
    ).not.toHaveProperty('visibility')

    const colleagueList = await read(colleagueUserId)
    expect(colleagueList.records.map((record) => record.ref)).toEqual([`asset:${workspaceAssetId}`])
    // Hidden attachments are neither listed nor counted.
    expect(colleagueList.examined_count).toBe(1)

    const ownerDetail = await read(ownerUserId, `asset:${attachmentAssetId}`)
    expect(ownerDetail.records[0]?.visibility).toMatchObject({ scope: 'private_mail_attachment' })

    const foreign = read(colleagueUserId, `asset:${attachmentAssetId}`)
    await expect(foreign).rejects.toMatchObject({
      name: 'ReadAdapterRequestError',
      code: 'not_found',
    })
    // Byte-for-byte the refusal an id that does not exist gets.
    const refusal = (recordRef: string) =>
      read(colleagueUserId, recordRef).then(
        () => 'resolved',
        (error: Error) => error.message
      )
    expect(await refusal(`asset:${attachmentAssetId}`)).toBe(await refusal(`asset:${id()}`))
  })
})
