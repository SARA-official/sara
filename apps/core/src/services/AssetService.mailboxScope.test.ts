import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'
import { AssetNotFoundError, AssetService, assetService } from './AssetService'
import { DeliveryAcceptanceService } from './DeliveryAcceptanceService'
import { CompanySetupService } from './CompanySetupService'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import type { PreparedObjectMailboxAccess } from './prepared-metadata/PreparedObjectReadService'

/**
 * #1294, DAM slice, statement level: every user-facing AssetService lookup carries the mailbox
 * scope inside the statement that resolves the asset, and a lookup the scope empties is the same
 * `AssetNotFoundError` a missing asset raises -- before any write. The end-to-end two-pole proof
 * against real rows is `routes/assets-mailbox-scope.integration.test.ts`.
 */

const TENANT = '00000000-0000-4000-8000-00000000000a'
const OWNER = '00000000-0000-4000-8000-00000000000b'
const ASSET = '00000000-0000-4000-8000-00000000000c'
const OTHER_ASSET = '00000000-0000-4000-8000-00000000000d'

const ACCESS: PreparedObjectMailboxAccess = {
  tenantId: TENANT,
  use: 'reading' as const,
  mailboxOwnerUserId: OWNER,
  hasActiveMailbox: true,
}

function scriptedDb(rowsFor: (sql: string, query: CompiledQuery) => unknown[]) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return { rows: rowsFor(query.sql, query) }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used here')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

function assetRow(id: string) {
  return {
    id,
    tenant_id: TENANT,
    owner_id: OWNER,
    title: 'Term sheet',
    description: null,
    original_filename: 'term-sheet.pdf',
    mime: 'application/pdf',
    size_bytes: 120,
    read_only: false,
    no_ai_usage: false,
    current_version: 1,
    status: 'ready',
    created_at: new Date('2026-09-25T10:00:00.000Z'),
    updated_at: new Date('2026-09-25T10:00:00.000Z'),
    deleted_at: null,
  }
}

const isAssetLookup = (sql: string) => /^select .* from "assets"/is.test(sql)
const isListLookup = (sql: string) => /^select "a"\.\*.* from "assets" as "a"/is.test(sql)
// The owner marker is a column of the resolving statement, never a statement of its own.
const selectsMailAttachmentFlag = (sql: string) => sql.includes('"is_mail_attachment"')
const flagged = (row: ReturnType<typeof assetRow>, isMailAttachment: boolean) => ({
  ...row,
  is_mail_attachment: isMailAttachment,
})
const carriesMailboxScope = (query: CompiledQuery) =>
  query.sql.includes('public.email_attachment') &&
  query.sql.includes('public.integration_account') &&
  query.parameters.includes(OWNER)
const isWrite = (sql: string) => /^(update|insert|delete)\b/i.test(sql.trim())

function expectChatFileScope(query: CompiledQuery) {
  expect(query.sql).toContain('chat_upload_draft')
  expect(query.sql).toContain('chat_message_attachments')
  expect(query.sql).toContain('asset_entity_links')
  expect(query.sql).toContain('owner_user_id')
  expect(query.sql).toContain('visibility')
  expect(query.parameters).toContain(OWNER)
}

describe('AssetService — mailbox scope on user-facing lookups', () => {
  it('answers a lookup the scope empties with the 404 a missing asset gets, on every path', async () => {
    const { db, queries } = scriptedDb(() => [])
    const service = new AssetService(db)
    const scoped = { tenant_id: TENANT, actor_id: OWNER, asset_id: ASSET, mailbox_access: ACCESS }

    const attempts: Array<[string, () => Promise<unknown>]> = [
      ['getById', () => service.getById(TENANT, ASSET, { mailbox_access: ACCESS })],
      ['createDownloadUrl', () => service.createDownloadUrl(scoped)],
      ['updateAsset', () => service.updateAsset({ ...scoped, title: 'overwrite' })],
      ['softDeleteAsset', () => service.softDeleteAsset(scoped)],
      ['softDeleteVersion', () => service.softDeleteVersion({ ...scoped, version_number: 1 })],
      [
        'createVersionUpload',
        () =>
          service.createVersionUpload({
            ...scoped,
            filename: 'replacement.pdf',
            mime: 'application/pdf',
            size: 10,
          }),
      ],
    ]

    for (const [name, attempt] of attempts) {
      queries.length = 0
      const error = await attempt().catch((caught: unknown) => caught)
      expect(error, name).toBeInstanceOf(AssetNotFoundError)
      expect(error, name).toMatchObject({
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Asset not found',
      })
      // The scope is inside the statement that resolves the asset, and nothing is written after it.
      expect(queries, name).toHaveLength(1)
      expect(carriesMailboxScope(queries[0]!), name).toBe(true)
      expectChatFileScope(queries[0]!)
      expect(
        queries.some((query) => isWrite(query.sql)),
        name
      ).toBe(false)
    }
  })

  it('rejects linking an accessible file to an unreadable chat before changing the file', async () => {
    const { db, queries } = scriptedDb((sql) => isAssetLookup(sql) ? [assetRow(ASSET)] : [])
    await expect(new AssetService(db).updateAsset({
      tenant_id: TENANT, actor_id: OWNER, asset_id: ASSET, mailbox_access: ACCESS,
      entity_links: [{ entity_type: 'chat_thread', entity_id: OTHER_ASSET }],
    })).rejects.toBeInstanceOf(AssetNotFoundError)
    expect(queries.some((query) => isWrite(query.sql))).toBe(false)
    const target = queries.find((query) => query.parameters.includes(OTHER_ASSET))!
    expect(target.parameters).toContain(OWNER)
    expect(target.sql).toContain('owner_user_id')
    expect(target.sql).toContain('visibility')
  })

  it('keeps internal (unscoped) lookups tenant-wide and statement-for-statement unchanged', async () => {
    const { db, queries } = scriptedDb(() => [])
    const service = new AssetService(db)

    await expect(service.getById(TENANT, ASSET)).rejects.toBeInstanceOf(AssetNotFoundError)
    expect(queries).toHaveLength(1)
    expect(queries[0]!.sql).not.toContain('email_attachment')
    expect(queries[0]!.sql).not.toContain('integration_account')
  })

  it('filters the list inside the paged statement and marks only the owner attachment', async () => {
    const { db, queries } = scriptedDb((sql) => {
      if (isListLookup(sql)) {
        return [flagged(assetRow(ASSET), true), flagged(assetRow(OTHER_ASSET), false)]
      }
      return []
    })
    const service = new AssetService(db)

    const page = await service.list({ tenant_id: TENANT, limit: 10, mailbox_access: ACCESS })

    const listQuery = queries.find((query) => isListLookup(query.sql))!
    expect(carriesMailboxScope(listQuery)).toBe(true)
    expectChatFileScope(listQuery)
    expect(selectsMailAttachmentFlag(listQuery.sql)).toBe(true)
    // Filtered before the keyset LIMIT, in the same statement: a page is never short by what it hides.
    expect(listQuery.sql.indexOf('public.email_attachment')).toBeLessThan(
      listQuery.sql.lastIndexOf('limit')
    )
    const [own, other] = page.items
    expect(own).toMatchObject({
      id: ASSET,
      visibility: {
        scope: 'private_mail_attachment',
        label: 'Private mail attachment',
        shareable: false,
      },
    })
    expect(other).not.toHaveProperty('visibility')
    // The selected flag is not part of the returned asset.
    expect(own).not.toHaveProperty('is_mail_attachment')
    expect(other).not.toHaveProperty('is_mail_attachment')
  })

  it('carries no marker and reads no provenance on an unscoped list', async () => {
    const { db, queries } = scriptedDb((sql) => (isListLookup(sql) ? [assetRow(ASSET)] : []))
    const service = new AssetService(db)

    const page = await service.list({ tenant_id: TENANT, limit: 10 })

    expect(page.items[0]).not.toHaveProperty('visibility')
    expect(queries.some((query) => selectsMailAttachmentFlag(query.sql))).toBe(false)
    expect(queries.some((query) => query.sql.includes('email_attachment'))).toBe(false)
  })

  it('returns the private marker on the owner detail read', async () => {
    const { db } = scriptedDb((sql) => {
      if (isAssetLookup(sql)) return [flagged(assetRow(ASSET), true)]
      return []
    })
    const service = new AssetService(db)

    const detail = await service.getById(TENANT, ASSET, { mailbox_access: ACCESS })

    expect(detail.id).toBe(ASSET)
    expect(detail.visibility).toMatchObject({ scope: 'private_mail_attachment' })
    expect(detail).not.toHaveProperty('is_mail_attachment')
  })

  it('returns no marker for a workspace asset on a scoped detail read', async () => {
    const { db } = scriptedDb((sql) =>
      isAssetLookup(sql) ? [flagged(assetRow(OTHER_ASSET), false)] : []
    )
    const service = new AssetService(db)

    const detail = await service.getById(TENANT, OTHER_ASSET, { mailbox_access: ACCESS })

    expect(detail).not.toHaveProperty('visibility')
  })

  it('resolves every attachment occurrence inside the active owner mailbox scope', async () => {
    const occurredAt = new Date('2026-09-24T09:15:00.000Z')
    const secondOccurredAt = new Date('2026-09-24T09:16:00.000Z')
    const { db, queries } = scriptedDb((sql) =>
      sql.includes('WITH parent_messages AS')
        ? [
            { email_message_id: '00000000-0000-4000-8000-0000000000aa', occurred_at: occurredAt },
            {
              email_message_id: '00000000-0000-4000-8000-0000000000ab',
              occurred_at: secondOccurredAt,
            },
          ]
        : []
    )

    const occurrences = await new AssetService(db).getAuthorizedMailAttachmentOccurrence(
      TENANT,
      ASSET,
      ACCESS
    )

    expect(occurrences).toEqual([
      { email_message_id: '00000000-0000-4000-8000-0000000000aa', occurred_at: occurredAt },
      {
        email_message_id: '00000000-0000-4000-8000-0000000000ab',
        occurred_at: secondOccurredAt,
      },
    ])
    expect(queries).toHaveLength(1)
    expect(queries[0]!.sql).toContain('public.email_attachment')
    expect(queries[0]!.sql).toContain('public.asset_sources')
    expect(queries[0]!.sql).toContain('public.integration_account')
    expect(queries[0]!.sql).toContain('COALESCE(parent.sent_at, parent.received_at)')
    expect(queries[0]!.sql).not.toMatch(/\blimit\b/i)
    expect(queries[0]!.sql).toContain('NULLS LAST')
    expect(queries[0]!.parameters).toEqual(expect.arrayContaining([TENANT, ASSET, OWNER]))
  })

  it('fails closed without an active owner scope and preserves undated authorized parents', async () => {
    const { db, queries } = scriptedDb((sql) =>
      sql.includes('WITH parent_messages AS')
        ? [
            {
              email_message_id: '00000000-0000-4000-8000-0000000000aa',
              occurred_at: new Date('2026-09-24T09:15:00.000Z'),
            },
            {
              email_message_id: '00000000-0000-4000-8000-0000000000ab',
              occurred_at: null,
            },
          ]
        : []
    )
    const service = new AssetService(db)

    await expect(
      service.getAuthorizedMailAttachmentOccurrence(TENANT, ASSET, {
        ...ACCESS,
        hasActiveMailbox: false,
      })
    ).resolves.toBeNull()
    expect(queries).toHaveLength(0)

    await expect(
      service.getAuthorizedMailAttachmentOccurrence(TENANT, ASSET, ACCESS)
    ).resolves.toEqual([
      {
        email_message_id: '00000000-0000-4000-8000-0000000000aa',
        occurred_at: new Date('2026-09-24T09:15:00.000Z'),
      },
      { email_message_id: '00000000-0000-4000-8000-0000000000ab', occurred_at: null },
    ])
    expect(queries).toHaveLength(1)
  })

  it('scopes the write itself, so an asset that turned foreign after the lookup is not changed', async () => {
    const VERSION = '00000000-0000-4000-8000-00000000000e'
    const OTHER_VERSION = '00000000-0000-4000-8000-00000000000f'
    // The lookup still resolves the asset; by the time the write runs it no longer passes the
    // scope (a revoked mailbox, a transferred attachment), so every scoped write matches no row.
    const { db, queries } = scriptedDb((sql) => {
      if (/^select .* from "assets" as "a" inner join "asset_versions"/is.test(sql)) {
        return [
          {
            asset_id: ASSET,
            tenant_id: TENANT,
            asset_mime: 'application/pdf',
            version_id: VERSION,
            version_mime: 'application/pdf',
            version_filename: 'term-sheet.pdf',
            version_number: 1,
            storage_bucket: 'assets',
            storage_path: 'p',
          },
        ]
      }
      if (isAssetLookup(sql)) return [assetRow(ASSET)]
      if (/^select .* from "asset_versions"/is.test(sql)) {
        return [
          { id: OTHER_VERSION, version_number: 2, max_version: 2 },
          { id: VERSION, version_number: 1 },
        ]
      }
      return []
    })
    const service = new AssetService(db)
    // The storage bucket is not part of this proof.
    ;(service as unknown as { bucketEnsured: boolean }).bucketEnsured = true
    const scoped = { tenant_id: TENANT, actor_id: OWNER, asset_id: ASSET, mailbox_access: ACCESS }

    const attempts: Array<[string, () => Promise<unknown>]> = [
      ['updateAsset', () => service.updateAsset({ ...scoped, title: 'overwrite', tags: ['x'] })],
      ['softDeleteAsset', () => service.softDeleteAsset(scoped)],
      ['softDeleteVersion', () => service.softDeleteVersion({ ...scoped, version_number: 1 })],
      [
        'createVersionUpload',
        () =>
          service.createVersionUpload({
            ...scoped,
            filename: 'replacement.pdf',
            mime: 'application/pdf',
            size: 10,
          }),
      ],
      [
        'finalizeUpload',
        () =>
          service.finalizeUpload({
            ...scoped,
            asset_version_id: VERSION,
            actual_size: 120,
            authoritative_storage: {
              size_bytes: 120,
              checksum_sha256: 'a'.repeat(64),
              mime: 'application/pdf',
              etag: null,
            },
          }),
      ],
    ]

    for (const [name, attempt] of attempts) {
      queries.length = 0
      const error = await attempt().catch((caught: unknown) => caught)
      expect(error, name).toBeInstanceOf(Error)
      expect((error as Error).message, name).toMatch(/not found/i)
      const writes = queries.filter((query) => isWrite(query.sql))
      // Exactly one write was attempted -- the gated one -- and it carried tenant and scope.
      expect(writes, name).toHaveLength(1)
      expect(carriesMailboxScope(writes[0]!), name).toBe(true)
      expectChatFileScope(writes[0]!)
      expect(writes[0]!.sql, name).toContain('"writable"."tenant_id" = $')
      expect(writes[0]!.parameters, name).toContain(TENANT)
    }
  })
})

describe('human attachment grants stay out of internal source authorizations', () => {
  afterEach(() => vi.restoreAllMocks())

  function recipientFixture() {
    const { db, queries } = scriptedDb((statement, query) => {
      if (isAssetLookup(statement)) {
        // Model a live human grant without capture ownership, using the real compiled scope.
        const branch = statement.match(
          /OR \(\$(\d+) AND public\.can_read_work_capture_attachment_v1/i
        )
        return branch && query.parameters[Number(branch[1]) - 1] === true
          ? [
              {
                ...assetRow(ASSET),
                work_capture_id: OTHER_ASSET,
                processing_authorized_at: new Date(),
              },
            ]
          : []
      }
      if (statement.includes('from "asset_versions"'))
        return [
          {
            id: OTHER_ASSET,
            asset_id: ASSET,
            version_number: 1,
            filename: 'accepted.pdf',
            mime: 'application/pdf',
            size_bytes: 120,
            status: 'ready',
          },
        ]
      if (statement.includes('from "asset_text"'))
        return [
          {
            asset_version_id: OTHER_ASSET,
            text_plain: 'Private accepted text',
            text_source: 'native',
            coverage_status: 'complete_for_request',
            char_count: 21,
          },
        ]
      return []
    })
    return { db, queries, assets: new AssetService(db) }
  }

  it('does not authorize Delivery Acceptance evidence for a recipient or an agent using that principal', async () => {
    const { db, queries, assets } = recipientFixture()
    vi.spyOn(assetService, 'getById').mockImplementation(assets.getById.bind(assets))
    const service = new DeliveryAcceptanceService(db) as any
    await runWithDatabaseTenantContext({ tenantId: TENANT, userId: OTHER_ASSET }, async () => {
      expect(
        (await assets.getById(TENANT, ASSET, { allow_human_attachment_read: true })).current_text
          .text_plain
      ).toBe('Private accepted text')
      for (const actor of [
        { actorType: 'user', actorId: OTHER_ASSET },
        { actorType: 'ai_employee', actorId: ASSET, principalUserId: OTHER_ASSET },
      ]) {
        queries.length = 0
        expect(
          await service.assertEvidenceReadable({
            tenantId: TENANT,
            type: 'asset',
            sourceId: ASSET,
            actor,
          })
        ).toBe(false)
        expect(queries.some((query) => isWrite(query.sql))).toBe(false)
      }
    })
  })

  it('does not authorize or present Company Setup attachment sources, including unlimited agent-run authorization', async () => {
    const { db, queries, assets } = recipientFixture()
    const methods = CompanySetupService.prototype as any
    const receiver = { db, assets }
    const source = { kind: 'asset', id: ASSET }
    await runWithDatabaseTenantContext({ tenantId: TENANT, userId: OTHER_ASSET }, async () => {
      expect((await assets.getById(TENANT, ASSET, { allow_human_attachment_read: true })).id).toBe(
        ASSET
      )
      queries.length = 0
      // Both human and agent-run preparation use this exact source authorization method.
      for (const agentRun of [false, true]) {
        await expect(
          methods.authorizeFindingSource.call(
            receiver,
            TENANT,
            ASSET,
            OTHER_ASSET,
            source,
            null,
            [],
            agentRun
          )
        ).rejects.toThrow('This Company Setup source is not available to the authorized reader')
      }
      expect(
        await methods.reviewableSource.call(receiver, TENANT, ASSET, OTHER_ASSET, source, null)
      ).toEqual({ kind: 'asset', available: false, label: null, url: null })
      expect(queries.some((query) => isWrite(query.sql))).toBe(false)
    })
  })
})
