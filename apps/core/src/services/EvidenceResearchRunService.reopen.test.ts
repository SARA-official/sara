import { createHash } from 'node:crypto'
import type { Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const readPersistedVersion = vi.hoisted(() => vi.fn())

vi.mock('./AssetService', () => ({
  assetService: { readPersistedVersion },
}))

import { EvidenceReopenError } from '../workplanner/EvidenceReopen'
import type { Database } from '../config/database'
import { EvidenceResearchRunService } from './EvidenceResearchRunService'
import { EmailRetrievalGatewayService } from './retrieval/EmailRetrievalGatewayService'

type QueryPredicate = { column: unknown; operator: unknown; value: unknown }

type QueryRecord = {
  table: string
  fields: string[]
  where: QueryPredicate[]
}

type ReopenTestDatabase = Kysely<Database> & {
  selected: string[][]
  joined: string[]
  queries: QueryRecord[]
}

function database(input: {
  userId: string | null
  tenantId?: string
  runId?: string
  sources?: unknown[]
  attachment?: {
    asset_version_id: string
    version_number: number
    status?: string
    deleted_at?: Date | null
  }
  assetVersion?: { id: string; version_number: number; status: string } | null
  message?: {
    id: string
    body_clean_text: string
    body_hash: string
    updated_at: Date
    source_provider: string
    source_account_id: string
    source_object_id: string
    deleted_at?: Date | null
  }
}) {
  const selected: string[][] = []
  const joined: string[] = []
  const queries: QueryRecord[] = []
  const db = {
    selected,
    joined,
    queries,
    selectFrom(table: string) {
      const fields: string[] = []
      const where: QueryPredicate[] = []
      const builder: any = {
        select(selection: string | string[]) {
          const selectedFields = Array.isArray(selection) ? selection : [selection]
          fields.push(...selectedFields)
          selected.push([table, ...selectedFields])
          return builder
        },
        where: (column: unknown, operator: unknown, value: unknown) => {
          where.push({ column, operator, value })
          return builder
        },
        leftJoin: () => builder,
        innerJoin(table: string) {
          joined.push(table)
          return builder
        },
        executeTakeFirst: async () => {
          queries.push({ table, fields: [...fields], where: [...where] })
          if (table === 'evidence_research_run') {
            const matchesRun = where.every((predicate) => {
              if (predicate.column === 'tenant_id') {
                return (
                  predicate.operator === '=' && predicate.value === (input.tenantId ?? 'tenant-1')
                )
              }
              if (predicate.column === 'id') {
                return predicate.operator === '=' && predicate.value === (input.runId ?? 'run-1')
              }
              return true
            })
            if (!matchesRun) return null
            return selected.at(-1)?.includes('sources_json')
              ? { sources_json: input.sources ?? [] }
              : { user_id: input.userId }
          }
          if (table === 'email_message as message') return input.message ?? null
          if (table === 'asset_versions as version') return input.assetVersion ?? null
          return input.attachment ?? null
        },
      }
      return builder
    },
  }
  // This fake implements only the query subset under test; the trace itself remains strongly typed.
  return db as unknown as ReopenTestDatabase
}

describe('EvidenceResearchRunService persisted evidence reopen', () => {
  const userId = '11111111-1111-4111-8111-111111111111'
  beforeEach(() => {
    // The separate gateway tests exercise SQL/RLS; this unit suite isolates the canonical reader.
    vi.spyOn(
      EmailRetrievalGatewayService.prototype,
      'readMessageEvidenceBacking'
    ).mockResolvedValue(null)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([false, true])(
    'rereads missing backing without substituting a changed revision: changed=%s',
    async (changed) => {
      const ref = 'email_message:message-1'
      const body = 'exact original\n'
      const revision = '2026-09-25T00:00:00.000Z'
      const contentHash = createHash('sha256').update(body).digest('hex')
      const sourceScope = `${ref}:google:account-1:object-1`
      const sources = [
        {
          ref,
          revision,
          content_hash: contentHash,
          source_scope: sourceScope,
          backing_state: 'complete',
        },
      ]
      const db = database({ userId, sources })
      const reread = vi
        .mocked(EmailRetrievalGatewayService.prototype.readMessageEvidenceBacking)
        .mockResolvedValue({
          bytes: new TextEncoder().encode(body),
          revision: changed ? '2026-09-26T00:00:00.000Z' : revision,
          contentHash,
          sourceScope,
        })
      const call = new EvidenceResearchRunService(db).reopenPersistedEvidence({
        tenantId: 'tenant-1',
        actorId: userId,
        runId: 'run-1',
        refId: ref,
        revision,
        expectedPin: { contentHash, sourceScope },
      })
      if (changed) {
        await expect(call).rejects.toMatchObject({
          code: 'ORIGINAL_UNAVAILABLE',
          newerRevisionReadable: true,
        })
      } else {
        await expect(call).resolves.toMatchObject({
          bytes: new TextEncoder().encode(body),
          backing: 're-read-verified',
          revision,
          complete: true,
        })
      }
      expect(reread).toHaveBeenCalledWith({ tenantId: 'tenant-1', userId, messageRef: ref })
      expect(sources).toEqual([
        {
          ref,
          revision,
          content_hash: contentHash,
          source_scope: sourceScope,
          backing_state: 'complete',
        },
      ])
    }
  )

  it.each(['contentHash', 'sourceScope'] as const)(
    'refuses a status pin whose expected %s differs before reading backing',
    async (field) => {
      const ref = 'email_message:message-1'
      const body = 'exact original\n'
      const revision = '2026-09-25T00:00:00.000Z'
      const contentHash = createHash('sha256').update(body).digest('hex')
      const sourceScope = `${ref}:google:account-1:object-1`
      const db = database({
        userId,
        sources: [
          {
            ref,
            revision,
            content_hash: contentHash,
            source_scope: sourceScope,
            backing_state: 'complete',
          },
        ],
      })
      const readBacking = vi.mocked(
        EmailRetrievalGatewayService.prototype.readMessageEvidenceBacking
      )

      await expect(
        new EvidenceResearchRunService(db).reopenPersistedEvidence({
          tenantId: 'tenant-1',
          actorId: userId,
          runId: 'run-1',
          refId: ref,
          revision,
          expectedPin: {
            contentHash: field === 'contentHash' ? 'different-hash' : contentHash,
            sourceScope: field === 'sourceScope' ? 'different-scope' : sourceScope,
          },
        })
      ).rejects.toMatchObject({ code: 'ORIGINAL_UNAVAILABLE' })
      expect(readBacking).not.toHaveBeenCalled()
    }
  )

  it('rejects NULL-user runs before loading source descriptors', async () => {
    const db = database({ userId: null, sources: [{ ref: 'email_message:1' }] })
    const service = new EvidenceResearchRunService(db)

    await expect(
      service.reopenPersistedEvidence({
        tenantId: 'tenant-1',
        actorId: userId,
        runId: 'run-1',
        refId: 'email_message:1',
        revision: 'r1',
      })
    ).rejects.toMatchObject({
      code: 'EVIDENCE_NOT_ACCESSIBLE',
    } satisfies Partial<EvidenceReopenError>)
    expect(db.selected.flat()).not.toContain('sources_json')
  })

  it('rejects an attachment retarget before reading the new asset version', async () => {
    readPersistedVersion.mockReset()
    const bytes = new TextEncoder().encode('old attachment')
    const hash = createHash('sha256').update(bytes).digest('hex')
    const db = database({
      userId,
      sources: [
        {
          ref: 'email_attachment:attachment-1',
          revision: '7',
          content_hash: hash,
          source_scope: 'email_attachment:attachment-1:asset_version:version-old',
          backing_state: 'complete',
        },
      ],
      attachment: { asset_version_id: 'version-new', version_number: 8 },
    })
    const service = new EvidenceResearchRunService(db)

    await expect(
      service.reopenPersistedEvidence({
        tenantId: 'tenant-1',
        actorId: userId,
        runId: 'run-1',
        refId: 'email_attachment:attachment-1',
        revision: '7',
      })
    ).rejects.toMatchObject({ code: 'ORIGINAL_UNAVAILABLE' })
    expect(readPersistedVersion).not.toHaveBeenCalled()
  })

  it('rejects a soft-deleted attachment before reading its asset version', async () => {
    readPersistedVersion.mockReset()
    const db = database({
      userId,
      sources: [
        {
          ref: 'email_attachment:attachment-1',
          revision: '7',
          content_hash: 'hash',
          source_scope: 'email_attachment:attachment-1:asset_version:version-1',
          backing_state: 'complete',
        },
      ],
      attachment: { asset_version_id: 'version-1', version_number: 7, deleted_at: new Date() },
    })
    const service = new EvidenceResearchRunService(db)

    await expect(
      service.reopenPersistedEvidence({
        tenantId: 'tenant-1',
        actorId: userId,
        runId: 'run-1',
        refId: 'email_attachment:attachment-1',
        revision: '7',
      })
    ).rejects.toMatchObject({ code: 'ORIGINAL_UNAVAILABLE' })
    expect(readPersistedVersion).not.toHaveBeenCalled()
  })

  it('rejects a soft-deleted email message before returning its body', async () => {
    const body = 'deleted evidence'
    const db = database({
      userId,
      sources: [
        {
          ref: 'email_message:message-1',
          revision: '2026-09-25T00:00:00.000Z',
          content_hash: createHash('sha256').update(body).digest('hex'),
          source_scope: 'email_message:message-1:google:account-1:object-1',
          backing_state: 'complete',
        },
      ],
      message: {
        id: 'message-1',
        body_clean_text: body,
        body_hash: createHash('sha256').update(body).digest('hex'),
        updated_at: new Date('2026-09-25T00:00:00.000Z'),
        source_provider: 'google',
        source_account_id: 'account-1',
        source_object_id: 'object-1',
        deleted_at: new Date(),
      },
    })
    const service = new EvidenceResearchRunService(db)

    await expect(
      service.reopenPersistedEvidence({
        tenantId: 'tenant-1',
        actorId: userId,
        runId: 'run-1',
        refId: 'email_message:message-1',
        revision: '2026-09-25T00:00:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'ORIGINAL_UNAVAILABLE' })
  })

  it('returns exact message bytes only through the current scoped source and policy predicates', async () => {
    const body = 'retained exact evidence'
    const hash = createHash('sha256').update(body).digest('hex')
    const db = database({
      userId,
      sources: [
        {
          ref: 'email_message:message-1',
          revision: '2026-09-25T00:00:00.000Z',
          content_hash: hash,
          source_scope: 'email_message:message-1:google:account-1:object-1',
          backing_state: 'complete',
        },
      ],
      message: {
        id: 'message-1',
        body_clean_text: body,
        body_hash: hash,
        updated_at: new Date('2026-09-25T00:00:00.000Z'),
        source_provider: 'google',
        source_account_id: 'account-1',
        source_object_id: 'object-1',
      },
    })
    const service = new EvidenceResearchRunService(db)

    const reopened = await service.reopenPersistedEvidence({
      tenantId: 'tenant-1',
      actorId: userId,
      runId: 'run-1',
      refId: 'email_message:message-1',
      revision: '2026-09-25T00:00:00.000Z',
    })

    expect(new TextDecoder().decode(reopened.bytes)).toBe(body)
    expect(db.joined).toContain('object_ref as message_ref')
    expect(db.selected.flat()).toEqual(
      expect.arrayContaining(['message.source_account_id', 'message.source_object_id'])
    )
  })

  it('fails closed when the current policy-qualified message row is no longer visible', async () => {
    const body = 'retained exact evidence'
    const db = database({
      userId,
      sources: [
        {
          ref: 'email_message:message-1',
          revision: '2026-09-25T00:00:00.000Z',
          content_hash: createHash('sha256').update(body).digest('hex'),
          source_scope: 'email_message:message-1:google:account-1:object-1',
          backing_state: 'complete',
        },
      ],
      // The canonical owner/credential + no_ai_usage predicates filter the row at execution time.
      message: undefined,
    })
    const service = new EvidenceResearchRunService(db)

    await expect(
      service.reopenPersistedEvidence({
        tenantId: 'tenant-1',
        actorId: userId,
        runId: 'run-1',
        refId: 'email_message:message-1',
        revision: '2026-09-25T00:00:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'ORIGINAL_UNAVAILABLE' })
    expect(db.joined).toContain('object_ref as message_ref')
  })

  it('does not reopen a message whose live source scope no longer matches the pinned descriptor', async () => {
    const body = 'retained exact evidence'
    const hash = createHash('sha256').update(body).digest('hex')
    const db = database({
      userId,
      sources: [
        {
          ref: 'email_message:message-1',
          revision: '2026-09-25T00:00:00.000Z',
          content_hash: hash,
          source_scope: 'email_message:message-1:google:account-old:object-1',
          backing_state: 'complete',
        },
      ],
      message: {
        id: 'message-1',
        body_clean_text: body,
        body_hash: hash,
        updated_at: new Date('2026-09-25T00:00:00.000Z'),
        source_provider: 'google',
        source_account_id: 'account-new',
        source_object_id: 'object-1',
      },
    })
    const service = new EvidenceResearchRunService(db)

    await expect(
      service.reopenPersistedEvidence({
        tenantId: 'tenant-1',
        actorId: userId,
        runId: 'run-1',
        refId: 'email_message:message-1',
        revision: '2026-09-25T00:00:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'ORIGINAL_UNAVAILABLE' })
  })

  it('checks attachment and asset-version policy rows before reading exact bytes', async () => {
    readPersistedVersion.mockReset()
    const bytes = new TextEncoder().encode('exact attachment')
    readPersistedVersion.mockResolvedValue({ bytes, checksum: null })
    const hash = createHash('sha256').update(bytes).digest('hex')
    const db = database({
      userId,
      sources: [
        {
          ref: 'email_attachment:attachment-1',
          revision: '7',
          content_hash: hash,
          source_scope: 'email_attachment:attachment-1:asset_version:version-1',
          backing_state: 'complete',
        },
      ],
      attachment: { asset_version_id: 'version-1', version_number: 7, status: 'ready' },
    })
    const service = new EvidenceResearchRunService(db)

    const reopened = await service.reopenPersistedEvidence({
      tenantId: 'tenant-1',
      actorId: userId,
      runId: 'run-1',
      refId: 'email_attachment:attachment-1',
      revision: '7',
    })

    expect(reopened.bytes).toEqual(bytes)
    expect(db.joined).toEqual(
      expect.arrayContaining([
        'assets as asset',
        'object_ref as attachment_ref',
        'object_ref as version_ref',
      ])
    )
    expect(readPersistedVersion).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      assetVersionId: 'version-1',
    })
  })

  it('reopens an immutable asset version only after its live policy row remains readable', async () => {
    readPersistedVersion.mockReset()
    const bytes = new TextEncoder().encode('oversize broker result')
    readPersistedVersion.mockResolvedValue({ bytes, checksum: null })
    const hash = createHash('sha256').update(bytes).digest('hex')
    const db = database({
      userId,
      sources: [
        {
          ref: 'asset_version:version-1',
          revision: '7',
          content_hash: hash,
          source_scope: 'asset_version:version-1:version:7',
          backing_state: 'complete',
        },
      ],
      assetVersion: { id: 'version-1', version_number: 7, status: 'ready' },
    })
    const service = new EvidenceResearchRunService(db)

    const reopened = await service.reopenPersistedEvidence({
      tenantId: 'tenant-1',
      actorId: userId,
      runId: 'run-1',
      refId: 'asset_version:version-1',
      revision: '7',
    })

    expect(reopened.bytes).toEqual(bytes)
    expect(db.joined).toEqual(
      expect.arrayContaining(['assets as asset', 'object_ref as version_ref'])
    )
    expect(readPersistedVersion).toHaveBeenCalledOnce()
  })

  it('denies the same pinned run and source from another selected tenant before descriptor or backing reads', async () => {
    readPersistedVersion.mockReset()
    const bytes = new TextEncoder().encode('pinned foreign-tenant probe')
    readPersistedVersion.mockResolvedValue({ bytes, checksum: null })
    const refId = 'asset_version:version-1'
    const revision = '7'
    const db = database({
      tenantId: 'tenant-owner',
      userId,
      sources: [
        {
          ref: refId,
          revision,
          content_hash: createHash('sha256').update(bytes).digest('hex'),
          source_scope: `${refId}:version:7`,
          backing_state: 'complete',
        },
      ],
      assetVersion: { id: 'version-1', version_number: 7, status: 'ready' },
    })
    const service = new EvidenceResearchRunService(db)

    const ownerRead = await service.reopenPersistedEvidence({
      tenantId: 'tenant-owner',
      actorId: userId,
      runId: 'run-1',
      refId,
      revision,
    })
    expect(ownerRead.bytes).toEqual(bytes)
    expect(readPersistedVersion).toHaveBeenCalledWith({
      tenantId: 'tenant-owner',
      assetVersionId: 'version-1',
    })
    const ownerRunReads = db.queries.filter((query) => query.table === 'evidence_research_run')
    expect(ownerRunReads).toHaveLength(2)
    expect(
      ownerRunReads.map((query) =>
        query.where.find((predicate) => predicate.column === 'tenant_id')
      )
    ).toEqual([
      { column: 'tenant_id', operator: '=', value: 'tenant-owner' },
      { column: 'tenant_id', operator: '=', value: 'tenant-owner' },
    ])

    db.selected.length = 0
    db.queries.length = 0
    readPersistedVersion.mockReset()
    await expect(
      service.reopenPersistedEvidence({
        tenantId: 'tenant-other',
        actorId: userId,
        runId: 'run-1',
        refId,
        revision,
      })
    ).rejects.toMatchObject({ code: 'EVIDENCE_NOT_ACCESSIBLE' })

    expect(db.queries).toHaveLength(1)
    expect(db.queries[0]).toMatchObject({
      table: 'evidence_research_run',
      fields: ['user_id'],
      where: expect.arrayContaining([
        { column: 'tenant_id', operator: '=', value: 'tenant-other' },
        { column: 'id', operator: '=', value: 'run-1' },
      ]),
    })
    expect(db.selected.flat()).not.toContain('sources_json')
    expect(readPersistedVersion).not.toHaveBeenCalled()
  })

  it('does not read asset bytes after its live policy row is revoked or hidden', async () => {
    readPersistedVersion.mockReset()
    const bytes = new TextEncoder().encode('oversize broker result')
    const db = database({
      userId,
      sources: [
        {
          ref: 'asset_version:version-1',
          revision: '7',
          content_hash: createHash('sha256').update(bytes).digest('hex'),
          source_scope: 'asset_version:version-1:version:7',
          backing_state: 'complete',
        },
      ],
      assetVersion: null,
    })
    const service = new EvidenceResearchRunService(db)

    await expect(
      service.reopenPersistedEvidence({
        tenantId: 'tenant-1',
        actorId: userId,
        runId: 'run-1',
        refId: 'asset_version:version-1',
        revision: '7',
      })
    ).rejects.toMatchObject({ code: 'ORIGINAL_UNAVAILABLE' })
    expect(readPersistedVersion).not.toHaveBeenCalled()
  })
})
