import { createHash, randomUUID } from 'node:crypto'

import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import { describe, expect, it } from 'vitest'

import { INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA } from '../toolbroker/ToolBrokerPersistenceBudget'
import { resolveEvidenceSources } from './EvidenceSourceResolution'

function capturingDatabase(respond: (query: CompiledQuery) => unknown[]) {
  const statements: CompiledQuery[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      statements.push(query)
      const rows = query.sql.trimStart().toLowerCase().startsWith('select ia.id')
        ? [{ id: accountId }]
        : respond(query)
      return { rows: rows as R[] }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('streaming is not used by evidence source resolution')
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, statements }
}

const assetVersionRead = (query: CompiledQuery) =>
  query.sql.includes('from "asset_versions" as "version"')
const tenantId = randomUUID()
const userId = randomUUID()
const accountId = randomUUID()

describe('email original backing matches the bytes selected by reopen', () => {
  const digest = (body: string) => createHash('sha256').update(body, 'utf8').digest('hex')
  const message = {
    id: 'message-1',
    subject: 'Original message',
    source_provider: 'google',
    source_account_id: accountId,
    source_object_id: 'provider-message-1',
    updated_at: new Date('2026-10-04T06:00:00.123Z'),
    deleted_at: null,
    object_ref_id: 'message-ref-1',
    body_clean_text: 'A & B — über die Quelle',
    body_text: '<p>A &amp; B — über die Quelle</p>',
    body_hash: digest('A & B — über die Quelle'),
  }

  it('pins the normalized UTF-8 original and preserves the tenant-scoped SQL', async () => {
    const { db, statements } = capturingDatabase((query) =>
      query.sql.includes('from "email_message" as "message"') ? [message] : []
    )
    const result = await resolveEvidenceSources(db, {
      tenantId,
      userId,
      refs: ['email_message:message-1'],
    })
    const messageQuery = statements.find((query) =>
      query.sql.includes('from "email_message" as "message"')
    )
    expect(statements).toHaveLength(2)
    expect(messageQuery?.sql).toContain('"message"."tenant_id" =')
    expect(messageQuery?.sql).toContain('"message"."user_id" =')
    expect(messageQuery?.sql).toContain('"message"."source_account_id" = ANY(')
    expect(messageQuery?.sql).toContain('"message_ref"."no_ai_usage" =')
    expect(messageQuery?.sql).toContain('NOT EXISTS')
    expect(messageQuery?.sql).toContain("owned_mailbox.status = 'active'")
    expect(messageQuery?.parameters).toContain(tenantId)
    expect(messageQuery?.parameters).toContain(userId)
    expect(messageQuery?.parameters).toContain(accountId)
    expect(result[0]).toMatchObject({
      ref: 'email_message:message-1',
      revision: '2026-10-04T06:00:00.123Z',
      content_hash: digest(message.body_clean_text),
      source_scope: `email_message:message-1:google:${accountId}:provider-message-1`,
      backing_state: 'complete',
    })
  })

  it('keeps raw-only original backing available when that is exactly what the hash describes', async () => {
    const raw = 'Raw source text — unverändert'
    const { db } = capturingDatabase(() => [
      { ...message, body_clean_text: null, body_text: raw, body_hash: digest(raw) },
    ])
    const [source] = await resolveEvidenceSources(db, {
      tenantId,
      userId,
      refs: ['email_message:message-1'],
    })
    expect(source).toMatchObject({ content_hash: digest(raw), backing_state: 'complete' })
  })

  it.each([
    ['missing hash', { body_hash: null }],
    ['malformed hash', { body_hash: 'sha256:unverified' }],
    ['different bytes', { body_hash: digest('different original') }],
    ['raw fallback does not match the normalized hash', { body_clean_text: null }],
    ['empty selected body is not replaced with raw HTML', { body_clean_text: '' }],
    ['missing revision', { updated_at: null }],
    ['deleted original', { deleted_at: new Date('2026-10-04T06:01:00Z') }],
  ])('does not claim complete original backing for %s', async (_label, overrides) => {
    const { db } = capturingDatabase(() => [{ ...message, ...overrides }])
    const [source] = await resolveEvidenceSources(db, {
      tenantId,
      userId,
      refs: ['email_message:message-1'],
    })
    expect(source).toMatchObject({
      ref: 'email_message:message-1',
      title: 'Original message',
      backing_state: 'unavailable',
    })
  })

  it('reports a missing tenant-visible row as unavailable without supplying another identity', async () => {
    const { db, statements } = capturingDatabase(() => [])
    const [source] = await resolveEvidenceSources(db, {
      tenantId,
      userId,
      refs: ['email_message:message-1'],
    })
    const messageQuery = statements.find((query) =>
      query.sql.includes('from "email_message" as "message"')
    )
    expect(messageQuery?.parameters).toContain(tenantId)
    expect(messageQuery?.parameters).toContain('message-1')
    expect(source).toMatchObject({
      revision: null,
      content_hash: null,
      source_scope: null,
      backing_state: 'unavailable',
    })
    expect(JSON.stringify(source)).not.toContain(accountId)
  })

  it('does not query or disclose email for a headless source projection', async () => {
    const { db, statements } = capturingDatabase(() => [message])
    const [source] = await resolveEvidenceSources(db, {
      tenantId,
      refs: ['email_message:message-1'],
    })

    expect(statements).toHaveLength(0)
    expect(source).toMatchObject({
      title: '(no subject)',
      revision: null,
      content_hash: null,
      source_scope: null,
      backing_state: 'unavailable',
    })
    expect(JSON.stringify(source)).not.toContain('Original message')
    expect(JSON.stringify(source)).not.toContain(accountId)
  })
})

describe('evidence source internal backing boundary', () => {
  it('withholds private Artifact descriptors in both version queries while ordinary DAM remains complete', async () => {
    const ordinaryVersion = {
      id: 'ordinary-direct-version',
      version_number: 7,
      checksum: 'sha256:ordinary-direct',
      status: 'ready',
      deleted_at: null,
      tenant_id: tenantId,
    }
    const privateVersion = {
      ...ordinaryVersion,
      id: 'private-direct-version',
      version_number: 19,
      checksum: 'sha256:private-direct',
    }
    const { db, statements } = capturingDatabase((query) => {
      if (query.sql.includes('from "email_attachment"')) {
        return ['private', 'ordinary'].map((kind) => ({
          id: `${kind}-attachment`,
          filename: `${kind}-attachment.pdf`,
          email_message_id: 'message-1',
          asset_version_id: `${kind}-attached-version`,
          dam_ingest_status: 'ready',
          deleted_at: null,
          object_ref_id: `${kind}-attachment-ref`,
        }))
      }
      if (!assetVersionRead(query)) return []
      // The driver simulates denied rows only when the real compiled query has both
      // trusted provenance fences. This proves caller query composition, not PostgreSQL RLS.
      const privateBackingExcluded =
        query.sql.includes('artifact_version.asset_id = "asset"."id"') &&
        query.sql.includes('artifact_source.asset_id = "asset"."id"') &&
        query.sql.includes(
          "split_part(artifact_source.source_object_id, ':', 1) = 'artifact_render'"
        ) &&
        query.parameters.includes('artifact_render_worker') &&
        query.sql.includes("artifact_source.source_provider = 'sara'")
      const attached = query.parameters.includes('private-attached-version')
      const rows = [
        {
          ...ordinaryVersion,
          id: attached ? 'ordinary-attached-version' : ordinaryVersion.id,
          checksum: attached ? 'sha256:ordinary-attached' : ordinaryVersion.checksum,
        },
      ]
      if (!privateBackingExcluded) {
        rows.push({
          ...privateVersion,
          id: attached ? 'private-attached-version' : privateVersion.id,
        })
      }
      return rows
    })

    const resolved = await resolveEvidenceSources(db, {
      tenantId,
      userId,
      refs: [
        'asset_version:private-direct-version',
        'asset_version:ordinary-direct-version',
        'email_attachment:private-attachment',
        'email_attachment:ordinary-attachment',
      ],
    })
    const versionReads = statements.filter(assetVersionRead)
    expect(versionReads).toHaveLength(2)
    for (const query of versionReads) {
      expect(query.sql).toContain('"asset"."tenant_id" =')
      expect(query.parameters).toContain(tenantId)
      expect(query.parameters).toContain(INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA)
      expect(query.parameters).toContain('artifact_render_worker')
      expect(query.sql).toContain('NOT EXISTS')
      expect(query.sql).toContain('artifact_version.asset_id = "asset"."id"')
      expect(query.sql).toContain('artifact_source.asset_id = "asset"."id"')
      expect(query.sql).toContain("artifact_source.source_provider = 'sara'")
      expect(query.sql).toContain(
        "split_part(artifact_source.source_object_id, ':', 1) = 'artifact_render'"
      )
    }
    for (const source of [resolved[0], resolved[2]]) {
      expect(source).toMatchObject({
        revision: null,
        content_hash: null,
        source_scope: null,
        backing_state: 'unavailable',
      })
      expect(JSON.stringify(source)).not.toContain('sha256:private')
    }
    expect(resolved[1]).toMatchObject({
      revision: '7',
      content_hash: 'sha256:ordinary-direct',
      source_scope: 'asset_version:ordinary-direct-version:version:7',
      backing_state: 'complete',
    })
    expect(resolved[3]).toMatchObject({
      revision: '7',
      content_hash: 'sha256:ordinary-attached',
      source_scope: 'email_attachment:ordinary-attachment:asset_version:ordinary-attached-version',
      backing_state: 'complete',
    })
  })

  it('fails closed for both a direct version ref and an attachment-linked internal version', async () => {
    const internalAttachmentVersionId = 'internal-attachment-version'
    const { db, statements } = capturingDatabase((query) => {
      if (query.sql.includes('from "email_attachment"')) {
        return [
          {
            id: 'attachment-1',
            filename: 'internal-result.json',
            email_message_id: 'message-1',
            source_provider: 'google',
            source_account_id: 'account-1',
            asset_version_id: internalAttachmentVersionId,
            dam_ingest_status: 'ready',
            deleted_at: null,
            object_ref_id: 'attachment-ref-1',
          },
        ]
      }
      return []
    })

    const resolved = await resolveEvidenceSources(db, {
      tenantId,
      userId,
      refs: ['asset_version:internal-direct-version', 'email_attachment:attachment-1'],
    })

    const versionReads = statements.filter(assetVersionRead)
    expect(versionReads).toHaveLength(2)
    for (const query of versionReads) {
      expect(query.sql).toContain('NOT EXISTS')
      expect(query.parameters).toContain(INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA)
    }
    expect(resolved[0]).toMatchObject({
      ref: 'asset_version:internal-direct-version',
      source_kind: 'asset_version',
      revision: null,
      content_hash: null,
      source_scope: null,
      backing_state: 'unavailable',
    })
    expect(resolved[1]).toMatchObject({
      ref: 'email_attachment:attachment-1',
      source_kind: 'email_attachment',
      revision: null,
      content_hash: null,
      source_scope: null,
      backing_state: 'unavailable',
    })
    expect(JSON.stringify(resolved[1])).not.toContain(internalAttachmentVersionId)
  })

  it('preserves the version identity and completeness of a normal attachment', async () => {
    const { db, statements } = capturingDatabase((query) => {
      if (query.sql.includes('from "email_attachment"')) {
        return [
          {
            id: 'attachment-1',
            filename: 'offer.pdf',
            email_message_id: 'message-1',
            source_provider: 'google',
            source_account_id: 'account-1',
            asset_version_id: 'normal-version',
            dam_ingest_status: 'ready',
            deleted_at: null,
            object_ref_id: 'attachment-ref-1',
          },
        ]
      }
      if (assetVersionRead(query)) {
        return [
          {
            id: 'normal-version',
            version_number: 7,
            checksum: 'sha256:normal',
            status: 'ready',
            deleted_at: null,
            tenant_id: tenantId,
          },
        ]
      }
      return []
    })

    await expect(
      resolveEvidenceSources(db, {
        tenantId,
        userId,
        refs: ['email_attachment:attachment-1'],
      })
    ).resolves.toEqual([
      expect.objectContaining({
        source_kind: 'email_attachment',
        revision: '7',
        content_hash: 'sha256:normal',
        source_scope: 'email_attachment:attachment-1:asset_version:normal-version',
        backing_state: 'complete',
      }),
    ])
    const attachmentQuery = statements.find((query) =>
      query.sql.includes('from "email_attachment" as "attachment"')
    )
    expect(attachmentQuery?.sql).toContain('"attachment_ref"."no_ai_usage" =')
    expect(attachmentQuery?.sql).toContain("owned_mailbox.status = 'active'")
  })
})
