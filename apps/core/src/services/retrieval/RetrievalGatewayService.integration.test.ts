import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CompiledQuery, sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import {
  cleanupTenant,
  createEmailMessage,
  createIntegrationAccount,
  createTestDb,
  createTenantContextTestDb,
  ensureTenant,
  scopedFixtureWrite,
  id,
} from '../../tests/heartbeat/test-fixtures'
import { PREPARED_RETRIEVAL_INDEX_VERSION } from '../prepared-work/PreparedRetrievalIndexService'
import {
  RETRIEVAL_GATEWAY_REQUEST_VERSION,
  type RetrievalGatewayRequest,
} from './RetrievalGatewayContracts'
import { PreparedRetrievalBranchProvider, RetrievalGatewayService } from './RetrievalGatewayService'
import {
  calculateRetrievalQualityMetrics,
  evaluateRetrievalQualityGate,
} from './RetrievalQualityMetrics'
import { EmailRetrievalGatewayService } from './EmailRetrievalGatewayService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'

describe('RetrievalGatewayService prepared hybrid integration', () => {
  let db: Kysely<Database>
  let tenantId: string
  let relationshipType: string
  const objectA = id()
  const objectB = id()
  const blockedObject = id()
  const sourceHashA = 'a'.repeat(64)
  const sourceHashB = 'b'.repeat(64)
  const sourceHashBlocked = 'c'.repeat(64)

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    relationshipType = `retrieval_fixture_${tenantId.replaceAll('-', '')}`
    await ensureTenant(db, tenantId)
    await db
      .insertInto('relationship_type_definition')
      .values({
        relationship_type: relationshipType,
        label: 'Retrieval fixture relation',
        allowed_source_types: [],
        allowed_target_types: [],
        auto_confirm_policy: 'never',
        is_active: true,
      } as any)
      .execute()

    await seedPreparedObject({
      objectRefId: objectA,
      sourceHash: sourceHashA,
      text: 'Project Aurora exact delivery plan and commercial scope.',
      vector: [1, 0, 0],
      noAiUsage: false,
    })
    await seedPreparedObject({
      objectRefId: objectB,
      sourceHash: sourceHashB,
      text: 'Semantic delivery proposal for an enterprise engagement.',
      vector: [0.92, 0.08, 0],
      noAiUsage: false,
    })
    await seedPreparedObject({
      objectRefId: blockedObject,
      sourceHash: sourceHashBlocked,
      text: 'Project Aurora forbidden object.',
      vector: [1, 0, 0],
      noAiUsage: true,
    })
    const seededRefs = await db
      .selectFrom('object_ref')
      .select(['id', 'tenant_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', [objectA, objectB, blockedObject])
      .execute()
    expect(seededRefs).toHaveLength(3)
    await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, TRUE)`.execute(trx)
      const visibility = await sql<{
        current_tenant_id: string | null
        source_visible: boolean
        target_visible: boolean
      }>`
        SELECT
          public.app_current_tenant_id()::text AS current_tenant_id,
          EXISTS (
            SELECT 1 FROM public.object_ref
            WHERE id = ${objectA}::uuid AND tenant_id = ${tenantId}::uuid
          ) AS source_visible,
          EXISTS (
            SELECT 1 FROM public.object_ref
            WHERE id = ${objectB}::uuid AND tenant_id = ${tenantId}::uuid
          ) AS target_visible
      `.execute(trx)
      expect(visibility.rows[0]).toEqual({
        current_tenant_id: tenantId,
        source_visible: true,
        target_visible: true,
      })
      await trx
        .insertInto('object_relationship')
        .values({
          tenant_id: tenantId,
          source_object_ref_id: objectA,
          target_object_ref_id: objectB,
          relationship_type: relationshipType,
          relationship_label: 'Reviewed fixture edge',
          direction: 'outbound',
          source_method: 'human_reviewed',
          confidence: 'high',
          confidence_score: 92,
          evidence_refs: sql`'[]'::jsonb`,
          verified_snippet_ids: [],
          is_active: true,
        } as any)
        .execute()
    })
  })

  afterEach(async () => {
    await cleanupTenant(db, tenantId)
    await db
      .deleteFrom('relationship_type_definition')
      .where('relationship_type', '=', relationshipType)
      .execute()
    await db.destroy()
  })

  async function seedPreparedObject(input: {
    objectRefId: string
    sourceHash: string
    text: string
    vector: number[]
    noAiUsage: boolean
  }) {
    const chunkId = id()
    const chunkHash = input.sourceHash
    await sql`
      INSERT INTO object_ref (
        id, tenant_id, object_type, object_id, source_kind, source_hash, no_ai_usage
      ) VALUES (
        ${input.objectRefId}, ${tenantId}, 'fixture_document', ${id()}, 'system_created',
        ${input.sourceHash}, ${input.noAiUsage}
      )
    `.execute(db)
    await db
      .insertInto('rag_chunk')
      .values({
        id: chunkId,
        tenant_id: tenantId,
        object_ref_id: input.objectRefId,
        source_hash: input.sourceHash,
        chunk_kind: 'source',
        chunk_index: 0,
        chunk_text: input.text,
        chunk_hash: chunkHash,
        token_count: 16,
        metadata_json: sql`'{}'::jsonb`,
        trust_tier: 'tenant_internal',
        is_current: true,
      } as any)
      .execute()
    const vectorLiteral = `[${input.vector.join(',')}]`
    await sql`
      INSERT INTO public.prepared_chunk_embedding (
        tenant_id, object_ref_id, rag_chunk_id, source_hash,
        embedding_provider, embedding_model, embedding_dim, embedding_version,
        vector_data, vector_hash, status, token_count, cost_units, is_current
      ) VALUES (
        ${tenantId}::uuid, ${input.objectRefId}::uuid, ${chunkId}::uuid, ${input.sourceHash},
        'fixture', 'fixture-model', ${input.vector.length}, 1,
        ${sql`${vectorLiteral}::vector(${sql.raw(String(input.vector.length))})`},
        ${input.sourceHash}, 'ready', 16, 0, TRUE
      )
    `.execute(db)
    await db
      .insertInto('prepared_retrieval_index_state')
      .values({
        tenant_id: tenantId,
        object_ref_id: input.objectRefId,
        source_hash: input.sourceHash,
        registry_hash: 'd'.repeat(64),
        index_version: PREPARED_RETRIEVAL_INDEX_VERSION,
        status: 'ready',
        sparse_chunk_count: 1,
        dense_embedding_count: 1,
        embedding_provider: 'fixture',
        embedding_model: 'fixture-model',
        artifact_fingerprint: 'e'.repeat(64),
        indexed_at: new Date(),
      })
      .execute()
  }

  function createGateway() {
    return new RetrievalGatewayService(
      new PreparedRetrievalBranchProvider(db, {
        embeddings: {
          embedQuery: async () => ({
            vector: [1, 0, 0],
            dimensions: 3,
            tokenCount: 2,
            provider: 'fixture',
            model: 'fixture-model',
          }),
        },
      })
    )
  }

  function createRequest(
    budgetProfile: RetrievalGatewayRequest['budget_profile']
  ): RetrievalGatewayRequest {
    return {
      schema: RETRIEVAL_GATEWAY_REQUEST_VERSION,
      tenant_id: tenantId,
      capability_id: 'prepared.fixture.search',
      profile_id: 'hybrid_fixture',
      mode: 'search',
      query: 'Project Aurora',
      source_scope: 'prepared_objects',
      object_types: ['fixture_document'],
      noise_policy: 'evidence_research',
      budget_profile: budgetProfile,
      limit: 10,
    }
  }

  it('fuses sparse, dense, and accepted graph evidence without leaking no-AI objects', async () => {
    const result = await createGateway().retrieve(createRequest('deep'))
    const objectRefs = result.fusion.results.map((candidate) => candidate.object_ref)

    expect(result.status).toBe('success')
    expect(result.execution.completed_branches).toEqual(['sparse', 'dense', 'graph'])
    expect(objectRefs).toContain(`object_ref:${objectA}`)
    expect(objectRefs).toContain(`object_ref:${objectB}`)
    expect(objectRefs).not.toContain(`object_ref:${blockedObject}`)
    expect(
      result.fusion.results.some((candidate) =>
        candidate.components.some((component) => component.branch === 'graph')
      )
    ).toBe(true)
    expect(result.execution.raw_body_scan_executed).toBe(false)
    expect(result.execution.provider_payloads_included).toBe(false)
  })

  it('passes bounded IR and latency gates on the prepared fixture', async () => {
    const gateway = createGateway()
    const durations: number[] = []
    let rankedRefs: string[] = []
    for (let index = 0; index < 12; index += 1) {
      const result = await gateway.retrieve(createRequest('fast'))
      durations.push(result.execution.duration_ms)
      rankedRefs = result.fusion.results.map((candidate) => candidate.object_ref)
    }
    const p95Index = Math.max(0, Math.ceil(durations.length * 0.95) - 1)
    const p95 = [...durations].sort((left, right) => left - right)[p95Index]
    const relevantRef = `object_ref:${objectA}`
    const metrics = calculateRetrievalQualityMetrics({
      fixture_id: 'prepared-hybrid-real-db',
      ranked_refs: rankedRefs,
      relevant_refs: [relevantRef],
      cited_refs: [relevantRef],
      stale_refs: [`object_ref:${blockedObject}`],
      k: 10,
    })
    const gate = evaluateRetrievalQualityGate(metrics, {
      min_recall_at_k: 1,
      min_precision_at_k: 1,
      min_mean_reciprocal_rank: 1,
      min_ndcg_at_k: 1,
      min_citation_coverage: 1,
      max_stale_hit_rate: 0,
    })

    expect(gate).toEqual({ passed: true, failures: [] })
    expect(p95).toBeLessThan(1_500)
  })
})

describe('EmailRetrievalGatewayService.messageDetail attachment integration', () => {
  let db: Kysely<Database>
  let contextualDb: Kysely<Database> | undefined
  let tenantId: string
  let foreignTenantId: string
  let userId: string
  let foreignUserId: string
  let accountId: string
  let foreignAccountId: string
  let messageId: string
  const assetIds: string[] = []
  const assetVersionIds: string[] = []

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    foreignTenantId = id()
    userId = id()
    foreignUserId = id()
    accountId = id()
    foreignAccountId = id()
    assetIds.length = 0
    assetVersionIds.length = 0

    await ensureTenant(db, tenantId)
    await ensureTenant(db, foreignTenantId)
    await createIntegrationAccount(db, { tenantId, userId, accountId, provider: 'imap' })
    await createIntegrationAccount(db, {
      tenantId: foreignTenantId,
      userId: foreignUserId,
      accountId: foreignAccountId,
      provider: 'imap',
    })
    messageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'done',
      aiProcessingState: 'completed',
    })
    await scopedFixtureWrite(db, tenantId, (trx) =>
      trx
        .updateTable('email_message')
        .set({
          subject: 'Attachment detail fixture',
          body_clean_text: 'The attachment detail body.',
          has_attachments: false,
        } as any)
        .where('id', '=', messageId)
        .execute()
    )
  })

  afterEach(async () => {
    await contextualDb?.destroy()
    contextualDb = undefined
    await db
      .deleteFrom('object_ref')
      .where('tenant_id', 'in', [tenantId, foreignTenantId])
      .execute()
    await db
      .deleteFrom('email_attachment')
      .where('tenant_id', 'in', [tenantId, foreignTenantId])
      .execute()
    if (assetVersionIds.length > 0) {
      await db.deleteFrom('asset_text').where('asset_version_id', 'in', assetVersionIds).execute()
      await db.deleteFrom('asset_versions').where('id', 'in', assetVersionIds).execute()
    }
    if (assetIds.length > 0) {
      await db.deleteFrom('assets').where('id', 'in', assetIds).execute()
    }
    await cleanupTenant(db, tenantId)
    await cleanupTenant(db, foreignTenantId)
    await db.destroy()
  })

  async function insertAttachment(input: {
    tenantId?: string
    userId?: string
    accountId?: string
    messageId?: string
    attachmentId?: string
    filename: string
    mimeType?: string | null
    sizeBytes?: number | null
    assetId?: string | null
    assetVersionId?: string | null
    damIngestStatus?: Database['email_attachment']['dam_ingest_status']
    isInline?: boolean
    deletedAt?: Date | null
    rawMarker?: string
  }): Promise<string> {
    const attachmentId = input.attachmentId ?? id()
    const rowTenantId = input.tenantId ?? tenantId
    const rowUserId = input.userId ?? userId
    const rowAccountId = input.accountId ?? accountId
    const rowMessageId = input.messageId ?? messageId
    const now = new Date()
    await db
      .insertInto('email_attachment')
      .values({
        id: attachmentId,
        tenant_id: rowTenantId,
        user_id: rowUserId,
        email_message_id: rowMessageId,
        source_provider: 'imap',
        source_account_id: rowAccountId,
        source_object_id: `attachment-${attachmentId}`,
        filename: input.filename,
        mime_type: input.mimeType ?? 'application/pdf',
        size_bytes: input.sizeBytes ?? null,
        asset_id: input.assetId ?? null,
        asset_version_id: input.assetVersionId ?? null,
        dam_ingest_status: input.damIngestStatus ?? 'pending',
        dam_error: null,
        is_inline: input.isInline ?? false,
        content_id: input.isInline ? `cid-${attachmentId}` : null,
        disposition: input.isInline ? 'inline' : 'attachment',
        provider_part_id: null,
        source_etag: null,
        source_last_modified_at: null,
        created_at: now,
        ingested_at: now,
        updated_at: now,
        deleted_at: input.deletedAt ?? null,
        sync_state: 'active',
        raw: sql`${JSON.stringify({ marker: input.rawMarker ?? null })}::jsonb`,
      } as any)
      .execute()
    return attachmentId
  }

  async function insertAsset(input: {
    tenantId?: string
    ownerId?: string
    filename: string
    status?: Database['assets']['status']
    noAiUsage?: boolean
    deletedAt?: Date | null
    withVersion?: boolean
    versionStatus?: Database['asset_versions']['status']
    versionDeletedAt?: Date | null
    textPlain?: string
    textCharCount?: number
  }): Promise<{ assetId: string; versionId: string | null }> {
    const assetId = id()
    const versionId = input.withVersion === false ? null : id()
    const rowTenantId = input.tenantId ?? tenantId
    const ownerId = input.ownerId ?? userId
    const now = new Date()
    assetIds.push(assetId)
    await db
      .insertInto('assets')
      .values({
        id: assetId,
        tenant_id: rowTenantId,
        owner_id: ownerId,
        title: input.filename,
        description: 'PRIVATE_ASSET_DESCRIPTION_MUST_NOT_LEAK',
        original_filename: input.filename,
        mime: 'application/pdf',
        size_bytes: 512,
        read_only: true,
        no_ai_usage: input.noAiUsage ?? false,
        current_version: versionId ? 1 : 0,
        status: input.status ?? 'ready',
        deleted_at: input.deletedAt ?? null,
        created_at: now,
        updated_at: now,
      } as any)
      .execute()
    if (!versionId) return { assetId, versionId }

    assetVersionIds.push(versionId)
    await db
      .insertInto('asset_versions')
      .values({
        id: versionId,
        asset_id: assetId,
        version_number: 1,
        storage_bucket: 'assets',
        storage_path: `tests/${versionId}/${input.filename}`,
        filename: input.filename,
        mime: 'application/pdf',
        size_bytes: 512,
        checksum: null,
        metadata: { marker: 'PRIVATE_VERSION_METADATA_MUST_NOT_LEAK' },
        status: input.versionStatus ?? 'ready',
        created_by: ownerId,
        deleted_at: input.versionDeletedAt ?? null,
        created_at: now,
        updated_at: now,
      } as any)
      .execute()
    if (input.textPlain !== undefined) {
      await db
        .insertInto('asset_text')
        .values({
          asset_version_id: versionId,
          text_plain: input.textPlain,
          text_source: 'pdf_native',
          confidence: 0.9,
          char_count: input.textCharCount ?? input.textPlain.length,
          created_at: now,
          updated_at: now,
        } as any)
        .execute()
    }
    return { assetId, versionId }
  }

  async function insertObjectRef(input: {
    tenantId?: string
    objectType: 'email_message' | 'email_attachment' | 'asset' | 'asset_version'
    objectId: string
    noAiUsage?: boolean
    deletedAt?: Date | null
  }): Promise<string> {
    const objectRefId = id()
    await db
      .insertInto('object_ref')
      .values({
        id: objectRefId,
        tenant_id: input.tenantId ?? tenantId,
        object_type: input.objectType,
        object_id: input.objectId,
        source_kind: 'provider_synced',
        source_hash: objectRefId.replaceAll('-', '').padEnd(64, '0'),
        no_ai_usage: input.noAiUsage ?? false,
        deleted_at: input.deletedAt ?? null,
      } as any)
      .execute()
    return objectRefId
  }

  function readMessageDetail() {
    return new EmailRetrievalGatewayService(db).messageDetail({
      tenantId,
      userId,
      messageRef: `email_message:${messageId}`,
    })
  }

  it('backfills attachment filenames without invalidating current signals or crossing opt-outs', async () => {
    const secondMessageId = await createEmailMessage(db, {
      tenantId,
      userId,
      accountId,
      spamState: 'done',
      aiProcessingState: 'completed',
    })
    await insertAttachment({ filename: 'backfill-orchid.pdf' })
    const noAiAttachmentId = await insertAttachment({ filename: 'backfill-sapphire.pdf' })
    const deletedAttachmentId = await insertAttachment({ filename: 'backfill-citrine.pdf' })
    await insertAttachment({ filename: 'backfill-tombstoned.pdf', deletedAt: new Date() })
    await insertAttachment({
      messageId: secondMessageId,
      filename: 'backfill-rose.pdf',
    })
    await insertObjectRef({
      objectType: 'email_attachment',
      objectId: noAiAttachmentId,
      noAiUsage: true,
    })
    await insertObjectRef({
      objectType: 'email_attachment',
      objectId: deletedAttachmentId,
      deletedAt: new Date(),
    })
    const messageRefIds = new Map<string, string>()
    for (const fixtureMessageId of [messageId, secondMessageId]) {
      messageRefIds.set(
        fixtureMessageId,
        await insertObjectRef({ objectType: 'email_message', objectId: fixtureMessageId })
      )
    }

    const fixtureMessageIds = [messageId, secondMessageId].sort()
    await scopedFixtureWrite(db, tenantId, (trx) =>
      trx
        .updateTable('email_message')
        .set({ search_vector: sql`to_tsvector('simple', 'prebackfill only')` } as any)
        .where('tenant_id', '=', tenantId)
        .where('id', 'in', fixtureMessageIds)
        .execute()
    )

    const updatedAtByMessage = new Map<string, string>()
    const beforeBackfillRows = await sql<{ id: string; updated_at: string; vector_match: boolean }>`
      SELECT id::text AS id, updated_at::text AS updated_at,
             search_vector @@ plainto_tsquery('simple', 'orchid') AS vector_match
      FROM public.email_message
      WHERE tenant_id = ${tenantId}::uuid
        AND id = ANY(${fixtureMessageIds}::uuid[])
    `.execute(db)
    for (const row of beforeBackfillRows.rows) {
      updatedAtByMessage.set(row.id, row.updated_at)
    }
    expect(updatedAtByMessage.size).toBe(2)
    expect(beforeBackfillRows.rows.find((row) => row.id === messageId)?.vector_match).toBe(false)

    const signalId = id()
    const messageObjectRefId = messageRefIds.get(messageId)!
    const messageObjectRef = await db
      .selectFrom('object_ref')
      .select('source_hash')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', messageObjectRefId)
      .executeTakeFirstOrThrow()
    await db
      .insertInto('prepared_object_signal')
      .values({
        id: signalId,
        tenant_id: tenantId,
        object_ref_id: messageObjectRefId,
        object_type: 'email_message',
        object_id: messageId,
        signal_key: 'email.noise_profile',
        signal_version: 'backfill-fixture-v1',
        source_hash: messageObjectRef.source_hash,
        status: 'active',
        confidence_kind: 'deterministic',
        confidence_score: 1,
        value_json: { noise_level: 'low', classification: 'ham', reasons: ['fixture signal'] },
        source_refs_json: sql`${JSON.stringify([`email_message:${messageId}`])}::jsonb`,
        dependency_refs_json: sql`'[]'::jsonb`,
        coverage_json: { fixture: true },
        prepared_at: new Date(Date.parse(updatedAtByMessage.get(messageId)!) + 1_000),
      } as any)
      .execute()

    // The operator fixture uses an admin pool. The real retrieval consumer must use the
    // productive tenant-context boundary so its tenant-checked read functions see this owner.
    contextualDb = createTenantContextTestDb()
    const gateway = new EmailRetrievalGatewayService(
      contextualDb,
      {
        getCoverageSnapshot: async () => ({
          measurement_status: 'measured',
          prepared_signal_count: 1,
          configured_mailbox_count: 1,
        }),
      } as any,
      async () => 'isolated-backfill-test-signing-key-at-least-32-characters'
    )
    const search = (term: string) =>
      runWithDatabaseTenantContext({ tenantId, userId, isPlatformAdmin: false }, () =>
        gateway.search({
          tenantId,
          mailboxScope: { kind: 'owner', userId },
          queryTerms: [term],
          resultLimit: 10,
        })
      )

    // Authorized filenames remain searchable even while the message text index is stale.
    const checkAttachmentVisibility = async (visible: Awaited<ReturnType<typeof search>>) => {
      expect(visible.candidates.map((row) => row.message_id)).toEqual([messageId])
      expect((await search('sapphire')).candidates).toEqual([])
      expect((await search('citrine')).candidates).toEqual([])
      expect((await search('tombstoned')).candidates).toEqual([])
      expect((await search('rose')).candidates.map((row) => row.message_id)).toEqual([
        secondMessageId,
      ])
    }
    await checkAttachmentVisibility(await search('orchid'))

    const readEpoch = async () => {
      const result = await sql<{ epoch: string }>`
        SELECT epoch::text AS epoch
        FROM public.board_query_epoch
        WHERE tenant_id = ${tenantId}::uuid
      `.execute(db)
      return Number(result.rows[0]?.epoch ?? 0)
    }

    const backfillBatch = (cursor: string | null, batchUserId = userId, limit = 1) =>
      db.transaction().execute(async (trx) => {
        const role = await sql<{ bypassrls: boolean }>`
          SELECT rolbypassrls AS bypassrls FROM pg_roles WHERE rolname = session_user
        `.execute(trx)
        expect(role.rows[0]?.bypassrls).toBe(true)
        await sql`SET LOCAL lock_timeout = '2s'`.execute(trx)
        await sql`SET LOCAL statement_timeout = '60s'`.execute(trx)
        await sql`SELECT set_config('app.tenant_id', ${tenantId}, TRUE)`.execute(trx)
        await sql`
          SELECT set_config('sara.email_filename_backfill', 'preserve_updated_at_v1', TRUE)
        `.execute(trx)
        // Exact operator CTE from the migration's comment; no installed maintenance function.
        const result = await sql<{
          selected_count: number
          updated_count: number
          next_cursor: string | null
          may_have_more: boolean
        }>`
          WITH batch AS MATERIALIZED (
            SELECT em.tenant_id, em.id FROM public.email_message AS em
            WHERE em.tenant_id = ${tenantId}::uuid AND em.user_id = ${batchUserId}::uuid
              AND em.deleted_at IS NULL AND (${cursor}::uuid IS NULL OR em.id > ${cursor}::uuid)
              AND NOT EXISTS (
                SELECT 1 FROM public.object_ref AS message_ref
                WHERE message_ref.tenant_id = em.tenant_id
                  AND message_ref.object_type = 'email_message' AND message_ref.object_id = em.id
                  AND (message_ref.no_ai_usage = TRUE OR message_ref.deleted_at IS NOT NULL)
              )
              AND EXISTS (
                SELECT 1 FROM public.email_attachment AS ea
                WHERE ea.tenant_id = em.tenant_id AND ea.user_id = em.user_id
                  AND ea.email_message_id = em.id
                  AND ea.source_provider = em.source_provider
                  AND ea.source_account_id = em.source_account_id
                  AND ea.deleted_at IS NULL AND ea.is_inline = FALSE
                  AND (ea.disposition IS NULL OR ea.disposition <> 'inline')
                  AND ea.filename IS NOT NULL AND btrim(ea.filename) <> ''
                  AND NOT EXISTS (
                    SELECT 1 FROM public.object_ref AS attachment_ref
                    WHERE attachment_ref.tenant_id = ea.tenant_id
                      AND attachment_ref.object_type = 'email_attachment'
                      AND attachment_ref.object_id = ea.id
                      AND (attachment_ref.no_ai_usage = TRUE OR attachment_ref.deleted_at IS NOT NULL)
                  )
              )
            ORDER BY em.id LIMIT ${limit} FOR UPDATE OF em
          ), updated AS (
            UPDATE public.email_message AS em SET subject = em.subject
            FROM batch WHERE em.tenant_id = batch.tenant_id AND em.id = batch.id RETURNING em.id
          )
          SELECT count(batch.id)::integer AS selected_count, count(updated.id)::integer AS updated_count,
                 (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS next_cursor,
                 (count(batch.id) = ${limit}) AS may_have_more
          FROM batch LEFT JOIN updated ON updated.id = batch.id
        `.execute(trx)
        return result.rows[0]!
      })
    const epochBefore = await readEpoch()
    const firstBatch = await backfillBatch(null)
    expect(firstBatch).toEqual({
      selected_count: 1,
      updated_count: 1,
      next_cursor: fixtureMessageIds[0],
      may_have_more: true,
    })
    expect(await readEpoch()).toBe(epochBefore + 1)

    const secondBatch = await backfillBatch(firstBatch.next_cursor)
    expect(secondBatch).toEqual({
      selected_count: 1,
      updated_count: 1,
      next_cursor: fixtureMessageIds[1],
      may_have_more: true,
    })
    expect(await readEpoch()).toBe(epochBefore + 2)

    const exhaustedBatch = await backfillBatch(secondBatch.next_cursor)
    expect(exhaustedBatch).toEqual({
      selected_count: 0,
      updated_count: 0,
      next_cursor: null,
      may_have_more: false,
    })
    expect(await readEpoch()).toBe(epochBefore + 2)

    const updatedAtAfterBackfill = await sql<{ id: string; updated_at: string }>`
      SELECT id::text AS id, updated_at::text AS updated_at
      FROM public.email_message
      WHERE tenant_id = ${tenantId}::uuid
        AND id = ANY(${fixtureMessageIds}::uuid[])
    `.execute(db)
    expect(
      Object.fromEntries(updatedAtAfterBackfill.rows.map((row) => [row.id, row.updated_at]))
    ).toEqual(
      Object.fromEntries(
        fixtureMessageIds.map((fixtureMessageId) => [
          fixtureMessageId,
          updatedAtByMessage.get(fixtureMessageId),
        ])
      )
    )

    const visible = await search('orchid')
    const visibleCandidate = visible.candidates.find((row) => row.message_id === messageId)
    expect(visibleCandidate).toMatchObject({
      message_id: messageId,
      signals: {
        noise: { source: 'prepared_signal', materialized_current: true },
      },
      evidence_pack: { signal_refs: [`prepared_object_signal:${signalId}`] },
    })
    await checkAttachmentVisibility(visible)

    const repeatedTargetId = firstBatch.next_cursor!
    const stableVector = await db
      .selectFrom('email_message')
      .select('search_vector')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', repeatedTargetId)
      .executeTakeFirstOrThrow()
    const stableEpoch = await readEpoch()
    const repeatedFirstBatch = await backfillBatch(null)
    expect(repeatedFirstBatch.next_cursor).toBe(fixtureMessageIds[0])
    expect(await readEpoch()).toBe(stableEpoch + 1)
    expect(
      await db
        .selectFrom('email_message')
        .select('search_vector')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', repeatedTargetId)
        .executeTakeFirstOrThrow()
    ).toEqual(stableVector)
    const repeatedBatchUpdatedAt = await sql<{ updated_at: string }>`
      SELECT updated_at::text AS updated_at
      FROM public.email_message
      WHERE tenant_id = ${tenantId}::uuid
        AND id = ${repeatedTargetId}::uuid
    `.execute(db)
    expect(repeatedBatchUpdatedAt.rows[0]?.updated_at).toBe(
      updatedAtByMessage.get(repeatedTargetId)
    )

    const foreignMessageId = await createEmailMessage(db, {
      tenantId: foreignTenantId,
      userId: foreignUserId,
      accountId: foreignAccountId,
      spamState: 'done',
      aiProcessingState: 'completed',
    })
    await insertAttachment({
      tenantId: foreignTenantId,
      userId: foreignUserId,
      accountId: foreignAccountId,
      messageId: foreignMessageId,
      filename: 'backfill-foreign-amber.pdf',
    })
    const foreignBefore = await sql<{ updated_at: string; search_vector: string }>`
      SELECT updated_at::text AS updated_at, search_vector::text AS search_vector
      FROM public.email_message WHERE tenant_id = ${foreignTenantId}::uuid
        AND id = ${foreignMessageId}::uuid
    `.execute(db)
    expect(await backfillBatch(null, foreignUserId, 100)).toEqual({
      selected_count: 0,
      updated_count: 0,
      next_cursor: null,
      may_have_more: false,
    })
    expect(
      (
        await sql<{ updated_at: string; search_vector: string }>`
        SELECT updated_at::text AS updated_at, search_vector::text AS search_vector
        FROM public.email_message WHERE tenant_id = ${foreignTenantId}::uuid
          AND id = ${foreignMessageId}::uuid
      `.execute(db)
      ).rows
    ).toEqual(foreignBefore.rows)

    // More than one row in the same batch still advances the existing epoch only once.
    const epochBeforeWideBatch = await readEpoch()
    expect(await backfillBatch(null, userId, 100)).toMatchObject({
      selected_count: 2,
      updated_count: 2,
      may_have_more: false,
    })
    expect(await readEpoch()).toBe(epochBeforeWideBatch + 1)
    await sql`SELECT pg_sleep(0.05)`.execute(db)
    const appBefore = await sql<{ updated_at: string }>`
      SELECT updated_at::text AS updated_at
      FROM public.email_message
      WHERE tenant_id = ${tenantId}::uuid
        AND id = ${messageId}::uuid
    `.execute(db)
    const appAfter = await db.transaction().execute(async (trx) => {
      // SET ROLE from the disposable admin would keep a BYPASSRLS session_user and be a false test.
      await sql`SET LOCAL SESSION AUTHORIZATION sara_app`.execute(trx)
      const role = await sql<{ session_user: string; bypassrls: boolean }>`
        SELECT session_user, rolbypassrls AS bypassrls FROM pg_roles WHERE rolname = session_user
      `.execute(trx)
      expect(role.rows[0]).toEqual({ session_user: 'sara_app', bypassrls: false })
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, TRUE)`.execute(trx)
      await sql`
        SELECT set_config(
          'sara.email_filename_backfill',
          'preserve_updated_at_v1',
          TRUE
        )
      `.execute(trx)
      await trx
        .updateTable('email_message')
        .set({ subject: sql`subject` } as any)
        .where('tenant_id', '=', tenantId)
        .where('id', '=', messageId)
        .execute()
      return sql<{ updated_at: string }>`
        SELECT updated_at::text AS updated_at
        FROM public.email_message
        WHERE tenant_id = ${tenantId}::uuid
          AND id = ${messageId}::uuid
      `
        .execute(trx)
        .then((result) => result.rows[0]!)
    })
    expect(appAfter.updated_at).not.toBe(appBefore.rows[0]?.updated_at)

    // A different non-BYPASSRLS authenticated session also cannot preserve source timestamps.
    // This fixture role exists only in the disposable DB and inherits the existing app policies.
    const fixtureRole = `backfill_fixture_${id().replaceAll('-', '')}`
    await sql`CREATE ROLE ${sql.id(fixtureRole)} NOLOGIN NOSUPERUSER NOBYPASSRLS INHERIT`.execute(
      db
    )
    try {
      await sql`GRANT sara_app TO ${sql.id(fixtureRole)}`.execute(db)
      const nonBypassAfter = await db.transaction().execute(async (trx) => {
        await sql`SET LOCAL SESSION AUTHORIZATION ${sql.id(fixtureRole)}`.execute(trx)
        const role = await sql<{ session_user: string; bypassrls: boolean }>`
          SELECT session_user, rolbypassrls AS bypassrls FROM pg_roles WHERE rolname = session_user
        `.execute(trx)
        expect(role.rows[0]).toEqual({ session_user: fixtureRole, bypassrls: false })
        await sql`SELECT set_config('app.tenant_id', ${tenantId}, TRUE)`.execute(trx)
        await sql`
          SELECT set_config('sara.email_filename_backfill', 'preserve_updated_at_v1', TRUE)
        `.execute(trx)
        await trx
          .updateTable('email_message')
          .set({ subject: sql`subject` } as any)
          .where('tenant_id', '=', tenantId)
          .where('id', '=', messageId)
          .execute()
        return sql<{ updated_at: string }>`
          SELECT updated_at::text AS updated_at FROM public.email_message
          WHERE tenant_id = ${tenantId}::uuid AND id = ${messageId}::uuid
        `
          .execute(trx)
          .then((result) => result.rows[0]!)
      })
      expect(nonBypassAfter.updated_at).not.toBe(appAfter.updated_at)
      const businessAfter = await db.transaction().execute(async (trx) => {
        await sql`
          SELECT set_config('sara.email_filename_backfill', 'preserve_updated_at_v1', TRUE)
        `.execute(trx)
        await trx
          .updateTable('email_message')
          .set({ subject: 'A genuine business edit' } as any)
          .where('tenant_id', '=', tenantId)
          .where('id', '=', messageId)
          .execute()
        return sql<{ updated_at: string }>`
          SELECT updated_at::text AS updated_at FROM public.email_message
          WHERE tenant_id = ${tenantId}::uuid AND id = ${messageId}::uuid
        `
          .execute(trx)
          .then((result) => result.rows[0]!)
      })
      expect(businessAfter.updated_at).not.toBe(nonBypassAfter.updated_at)
    } finally {
      await sql`DROP ROLE ${sql.id(fixtureRole)}`.execute(db)
    }
  })

  it('returns stored non-inline metadata independently of the parent flag and excludes inline, deleted, and foreign rows', async () => {
    const readableAsset = await insertAsset({
      filename: 'ready.pdf',
      textPlain: 'PRIVATE_EXTRACTED_TEXT_MUST_NOT_LEAK',
    })
    const readyAttachmentId = await insertAttachment({
      filename: 'ready.pdf',
      sizeBytes: 512,
      assetId: readableAsset.assetId,
      assetVersionId: readableAsset.versionId,
      damIngestStatus: 'ready',
      rawMarker: 'PRIVATE_ATTACHMENT_RAW_MUST_NOT_LEAK',
    })
    const pendingAttachmentId = await insertAttachment({
      filename: 'pending.bin',
      mimeType: 'application/octet-stream',
      sizeBytes: 73,
      damIngestStatus: 'pending',
    })
    await insertAttachment({ filename: 'inline-logo.png', isInline: true })
    await insertAttachment({ filename: 'deleted.pdf', deletedAt: new Date() })
    await insertAttachment({
      tenantId: foreignTenantId,
      userId: foreignUserId,
      accountId: foreignAccountId,
      // Deliberately cross-tenant but linked to the requested message so the tenant predicate,
      // rather than the message-id predicate, is what excludes it.
      messageId,
      filename: 'foreign.pdf',
    })

    const result = await readMessageDetail()

    expect(result.status).toBe('success')
    expect(result.message?.attachments).toHaveLength(2)
    expect(result.message?.attachments).toEqual(
      expect.arrayContaining([
        {
          ref: `email_attachment:${readyAttachmentId}`,
          filename: 'ready.pdf',
          mime_type: 'application/pdf',
          size_bytes: 512,
          dam_ingest_status: 'ready',
          asset_id: readableAsset.assetId,
          asset_version_id: readableAsset.versionId,
          asset_ref: `asset:${readableAsset.assetId}`,
          has_extracted_text: true,
        },
        {
          ref: `email_attachment:${pendingAttachmentId}`,
          filename: 'pending.bin',
          mime_type: 'application/octet-stream',
          size_bytes: 73,
          dam_ingest_status: 'pending',
          asset_id: null,
          asset_version_id: null,
          asset_ref: null,
          has_extracted_text: false,
        },
      ])
    )
    expect(result.message?.inline_attachments_excluded_count).toBe(1)
    expect(result.message?.attachments_has_more).toBe(false)
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_(ATTACHMENT_RAW|EXTRACTED_TEXT)/)
  })

  it('keeps attachment metadata while blocking unsafe asset bridges and derives text only from the exact readable version', async () => {
    const noAiAsset = await insertAsset({
      filename: 'asset-no-ai.pdf',
      noAiUsage: true,
      textPlain: 'PRIVATE_NO_AI_ASSET_TEXT',
    })
    const deletedAsset = await insertAsset({
      filename: 'asset-deleted-at.pdf',
      deletedAt: new Date(),
      textPlain: 'PRIVATE_DELETED_ASSET_TEXT',
    })
    const statusDeletedAsset = await insertAsset({
      filename: 'asset-status-deleted.pdf',
      status: 'deleted',
      textPlain: 'PRIVATE_STATUS_DELETED_ASSET_TEXT',
    })
    const foreignAsset = await insertAsset({
      tenantId: foreignTenantId,
      ownerId: foreignUserId,
      filename: 'foreign-asset.pdf',
      textPlain: 'PRIVATE_FOREIGN_ASSET_TEXT',
    })
    const assetRefBlocked = await insertAsset({
      filename: 'asset-ref-blocked.pdf',
      textPlain: 'PRIVATE_ASSET_REF_BLOCKED_TEXT',
    })
    const versionRefBlocked = await insertAsset({
      filename: 'version-ref-blocked.pdf',
      textPlain: 'PRIVATE_VERSION_REF_BLOCKED_TEXT',
    })
    const mismatchAsset = await insertAsset({ filename: 'mismatch-target.pdf' })
    const mismatchVersionOwner = await insertAsset({
      filename: 'mismatch-version.pdf',
      textPlain: 'PRIVATE_MISMATCH_VERSION_TEXT',
    })
    const emptyTextAsset = await insertAsset({
      filename: 'empty-text.pdf',
      textPlain: '',
      textCharCount: 999,
    })
    const deletedVersionAsset = await insertAsset({
      filename: 'deleted-version.pdf',
      versionStatus: 'deleted',
      textPlain: 'PRIVATE_DELETED_VERSION_TEXT',
    })

    await insertObjectRef({
      objectType: 'asset',
      objectId: assetRefBlocked.assetId,
      noAiUsage: true,
    })
    await insertObjectRef({
      objectType: 'asset_version',
      objectId: versionRefBlocked.versionId!,
      deletedAt: new Date(),
    })

    const cases = [
      { name: 'missing.pdf', asset: null, version: null, status: 'pending' as const },
      {
        name: 'asset-no-ai.pdf',
        asset: noAiAsset.assetId,
        version: noAiAsset.versionId,
        status: 'ready' as const,
      },
      {
        name: 'asset-deleted-at.pdf',
        asset: deletedAsset.assetId,
        version: deletedAsset.versionId,
        status: 'failed' as const,
      },
      {
        name: 'asset-status-deleted.pdf',
        asset: statusDeletedAsset.assetId,
        version: statusDeletedAsset.versionId,
        status: 'skipped' as const,
      },
      {
        name: 'foreign-asset.pdf',
        asset: foreignAsset.assetId,
        version: foreignAsset.versionId,
        status: 'ready' as const,
      },
      {
        name: 'asset-ref-blocked.pdf',
        asset: assetRefBlocked.assetId,
        version: assetRefBlocked.versionId,
        status: 'ready' as const,
      },
      {
        name: 'version-ref-blocked.pdf',
        asset: versionRefBlocked.assetId,
        version: versionRefBlocked.versionId,
        status: 'ready' as const,
      },
    ]
    for (const fixture of cases) {
      await insertAttachment({
        filename: fixture.name,
        assetId: fixture.asset,
        assetVersionId: fixture.version,
        damIngestStatus: fixture.status,
      })
    }
    await insertAttachment({
      filename: 'mismatch-target.pdf',
      assetId: mismatchAsset.assetId,
      assetVersionId: mismatchVersionOwner.versionId,
      damIngestStatus: 'ready',
    })
    await insertAttachment({
      filename: 'empty-text.pdf',
      assetId: emptyTextAsset.assetId,
      assetVersionId: emptyTextAsset.versionId,
      damIngestStatus: 'ready',
    })
    await insertAttachment({
      filename: 'deleted-version.pdf',
      assetId: deletedVersionAsset.assetId,
      assetVersionId: deletedVersionAsset.versionId,
      damIngestStatus: 'ready',
    })

    const result = await readMessageDetail()
    const byFilename = new Map(result.message?.attachments.map((row) => [row.filename, row]))

    for (const fixture of cases) {
      expect(byFilename.get(fixture.name)).toMatchObject({
        dam_ingest_status: fixture.status,
        asset_id: null,
        asset_ref: null,
        has_extracted_text: false,
      })
    }
    expect(byFilename.get('mismatch-target.pdf')).toMatchObject({
      asset_id: mismatchAsset.assetId,
      asset_ref: `asset:${mismatchAsset.assetId}`,
      has_extracted_text: false,
    })
    expect(byFilename.get('empty-text.pdf')).toMatchObject({
      asset_id: emptyTextAsset.assetId,
      has_extracted_text: false,
    })
    expect(byFilename.get('deleted-version.pdf')).toMatchObject({
      asset_id: deletedVersionAsset.assetId,
      has_extracted_text: false,
    })
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_/)
  })

  it('honours explicit attachment and parent-message object-ref opt-outs', async () => {
    const visibleId = await insertAttachment({ filename: 'visible.pdf' })
    const noAiId = await insertAttachment({ filename: 'attachment-no-ai.pdf' })
    const deletedRefId = await insertAttachment({ filename: 'attachment-deleted-ref.pdf' })
    await insertObjectRef({ objectType: 'email_attachment', objectId: noAiId, noAiUsage: true })
    await insertObjectRef({
      objectType: 'email_attachment',
      objectId: deletedRefId,
      deletedAt: new Date(),
    })

    const attachmentFiltered = await readMessageDetail()
    expect(attachmentFiltered.message?.attachments.map((row) => row.ref)).toEqual([
      `email_attachment:${visibleId}`,
    ])

    const messageObjectRefId = await insertObjectRef({
      objectType: 'email_message',
      objectId: messageId,
      noAiUsage: true,
    })
    expect(await readMessageDetail()).toMatchObject({ status: 'insufficient', message: null })

    await db
      .updateTable('object_ref')
      .set({ no_ai_usage: false, deleted_at: new Date() } as any)
      .where('id', '=', messageObjectRefId)
      .execute()
    expect(await readMessageDetail()).toMatchObject({ status: 'insufficient', message: null })
  })

  it('forms newest-N from AI-authorized messages before no-AI and tombstone rows can displace a match', async () => {
    // IDs intentionally increase as timestamps decrease. This is the opposite of the source
    // timestamp order and catches an outer page query that accidentally falls back to UUID order.
    const messageIds = Array.from(
      { length: 1_002 },
      (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
    )
    const now = Date.parse('2026-09-27T12:00:00.000Z')
    const receivedAt = messageIds.map((_, index) => new Date(now - index * 60_000))
    await scopedFixtureWrite(db, tenantId, (trx) =>
      trx
        .updateTable('email_message')
        .set({ deleted_at: new Date() } as any)
        .where('id', '=', messageId)
        .execute()
    )
    await scopedFixtureWrite(db, tenantId, (trx) =>
      trx
        .insertInto('email_message')
        .values(
          messageIds.map((fixtureMessageId, index) => ({
            id: fixtureMessageId,
            tenant_id: tenantId,
            user_id: userId,
            source_account_id: accountId,
            source_provider: 'imap' as const,
            source_object_id: `window-${fixtureMessageId}`,
            subject:
              index === 101
                ? 'Window policy sentinel one hundred'
                : index === 1_001
                  ? 'Window policy sentinel one thousand'
                  : 'Window filler',
            received_at: receivedAt[index]!,
            direction: 'inbound',
            sync_state: 'active' as const,
            spam_state: 'done',
            ai_processing_state: 'completed' as const,
            feed_state: 'pending' as const,
          })) as any
        )
        .execute()
    )
    await insertObjectRef({
      objectType: 'email_message',
      objectId: messageIds[0]!,
      noAiUsage: true,
    })
    await insertObjectRef({
      objectType: 'email_message',
      objectId: messageIds[1]!,
      deletedAt: new Date(),
    })

    const gateway = new EmailRetrievalGatewayService(
      db,
      {
        getCoverageSnapshot: async () => ({
          measurement_status: 'measured',
          prepared_signal_count: 0,
          configured_mailbox_count: 1,
        }),
      } as any,
      async () => 'isolated-window-test-signing-key-at-least-32-characters'
    )

    for (const fixture of [
      {
        newestMessagesPerMailbox: 100,
        query: 'Window policy sentinel one hundred',
        targetId: messageIds[101]!,
        oldestMessageAt: receivedAt[101]!,
      },
      {
        newestMessagesPerMailbox: 1_000,
        query: 'Window policy sentinel one thousand',
        targetId: messageIds[1_001]!,
        oldestMessageAt: receivedAt[1_001]!,
      },
    ]) {
      const result = await gateway.search({
        tenantId,
        mailboxScope: { kind: 'owner', userId },
        queryTerms: [fixture.query],
        newestMessagesPerMailbox: fixture.newestMessagesPerMailbox,
        resultLimit: 10,
      })

      expect(result.candidates.map((row) => row.message_id)).toEqual([fixture.targetId])
      expect(result.candidates.map((row) => row.message_id)).not.toContain(messageIds[0])
      expect(result.candidates.map((row) => row.message_id)).not.toContain(messageIds[1])
      expect(result.coverage.mailbox_window).toMatchObject({
        requested_per_mailbox: fixture.newestMessagesPerMailbox,
        mailbox_count: 1,
        examined_message_count: fixture.newestMessagesPerMailbox,
        matching_message_count: 1,
        oldest_message_at: fixture.oldestMessageAt.toISOString(),
        newest_message_at: receivedAt[2]!.toISOString(),
        fully_searched: true,
      })
      expect(result.coverage.mailbox_window?.disclosure).toContain('authorized for AI use')
      expect(result.status).toBe('success')

      const statement = (gateway as any)
        .buildWindowedCandidateQuery({
          tenantId,
          mailboxUserId: userId,
          sourceAccountIds: [accountId],
          queryTerms: [fixture.query],
          candidateOffset: 0,
          candidateLimit: 40,
          newestMessagesPerMailbox: fixture.newestMessagesPerMailbox,
        })
        .compile(db) as { sql: string; parameters: readonly unknown[] }
      const explained = await db.transaction().execute(async (trx) => {
        await sql`SELECT set_config('statement_timeout', '5000', TRUE)`.execute(trx)
        return trx.executeQuery<{ 'QUERY PLAN': [{ Plan: unknown; 'Execution Time': number }] }>(
          CompiledQuery.raw(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement.sql}`, [
            ...statement.parameters,
          ])
        )
      })
      const plan = explained.rows[0]!['QUERY PLAN'][0]
      expect(JSON.stringify(plan.Plan)).toContain('"Node Type":"Limit"')
      expect(plan['Execution Time']).toBeLessThan(5_000)
    }

    const expectedWindowIds = messageIds.slice(2, 102)
    const pagedIds: string[] = []
    let emailCursor: string | undefined
    do {
      const page = await gateway.search({
        tenantId,
        mailboxScope: { kind: 'owner', userId },
        queryTerms: ['Window'],
        newestMessagesPerMailbox: 100,
        resultLimit: 10,
        ...(emailCursor ? { continuationToken: emailCursor } : {}),
      })
      pagedIds.push(...page.candidates.map((row) => row.message_id))
      emailCursor = page.continuation?.token ?? undefined
    } while (emailCursor)

    expect(new Set(pagedIds)).toEqual(new Set(expectedWindowIds))
    expect(pagedIds).toHaveLength(expectedWindowIds.length)
    expect(new Set(pagedIds).size).toBe(expectedWindowIds.length)
  })

  it('continues body and attachment axes independently with a signed attachment keyset', async () => {
    const attachmentIds: string[] = []
    for (let index = 0; index < 41; index += 1) {
      attachmentIds.push(
        await insertAttachment({
          filename: `page-${String(index).padStart(2, '0')}.pdf`,
          damIngestStatus: 'pending',
        })
      )
    }
    const body = 'b'.repeat(16_500)
    await scopedFixtureWrite(db, tenantId, (trx) =>
      trx
        .updateTable('email_message')
        .set({ body_clean_text: body } as any)
        .where('id', '=', messageId)
        .execute()
    )

    const gateway = new EmailRetrievalGatewayService(
      db,
      undefined,
      async () => 'email-detail-attachment-cursor-test-secret-long-enough'
    )
    const read = (continuationToken?: string) =>
      gateway.messageDetail({
        tenantId,
        userId,
        messageRef: `email_message:${messageId}`,
        ...(continuationToken ? { continuationToken } : {}),
      })

    const first = await read()
    const firstToken = first.continuation_token!
    const orderedIds = [...attachmentIds].sort()
    expect(first.status).toBe('partial')
    expect(first.message?.body_preview).toBe('b'.repeat(16_000))
    expect(first.message?.body_truncated).toBe(true)
    expect(first.message?.attachments.map((row) => row.ref)).toEqual(
      orderedIds.slice(0, 20).map((attachmentId) => `email_attachment:${attachmentId}`)
    )
    expect(first.message?.attachments_has_more).toBe(true)
    expect(firstToken).toEqual(expect.any(String))

    await expect(
      gateway.messageDetail({
        tenantId,
        userId: foreignUserId,
        messageRef: `email_message:${messageId}`,
        continuationToken: firstToken,
      })
    ).rejects.toThrow(/different question/)
    await expect(
      gateway.messageDetail({
        tenantId: foreignTenantId,
        userId,
        messageRef: `email_message:${messageId}`,
        continuationToken: firstToken,
      })
    ).rejects.toThrow(/different question/)

    const [encoded, signature] = firstToken.split('.')
    const editedPayload = JSON.parse(Buffer.from(encoded!, 'base64url').toString('utf8')) as {
      a: string
    }
    editedPayload.a = orderedIds[40]!
    const editedToken = `${Buffer.from(JSON.stringify(editedPayload), 'utf8').toString('base64url')}.${signature}`
    await expect(read(editedToken)).rejects.toThrow(/not a continuation token this read issued/)

    const second = await read(firstToken)
    expect(second.status).toBe('partial')
    expect(second.message?.body_preview).toBe('b'.repeat(500))
    expect(second.message?.body_truncated).toBe(false)
    expect(second.message?.attachments.map((row) => row.ref)).toEqual(
      orderedIds.slice(20, 40).map((attachmentId) => `email_attachment:${attachmentId}`)
    )
    expect(second.message?.attachments_has_more).toBe(true)
    expect(second.continuation_token).toEqual(expect.any(String))

    const third = await read(second.continuation_token!)
    expect(third.status).toBe('partial')
    expect(third.message?.body_preview).toBeNull()
    expect(third.message?.body_chars).toBe(0)
    expect(third.message?.attachments.map((row) => row.ref)).toEqual([
      `email_attachment:${orderedIds[40]}`,
    ])
    expect(third.message?.attachments_has_more).toBe(false)
    expect(third.continuation_token).toBeNull()
    expect(
      [
        ...first.message!.attachments,
        ...second.message!.attachments,
        ...third.message!.attachments,
      ].map((attachment) => attachment.ref)
    ).toEqual(orderedIds.map((attachmentId) => `email_attachment:${attachmentId}`))
  })

  it('rejects attachment-page continuation when the visible source generation changes', async () => {
    const attachmentIds: string[] = []
    for (let index = 0; index < 21; index += 1) {
      attachmentIds.push(
        await insertAttachment({
          filename: `revision-${String(index).padStart(2, '0')}.pdf`,
          damIngestStatus: 'pending',
        })
      )
    }
    const gateway = new EmailRetrievalGatewayService(
      db,
      undefined,
      async () => 'email-detail-attachment-cursor-test-secret-long-enough'
    )
    const first = await gateway.messageDetail({
      tenantId,
      userId,
      messageRef: `email_message:${messageId}`,
    })

    await db
      .updateTable('email_attachment')
      .set({ filename: 'revision-changed.pdf' } as any)
      .where('id', '=', attachmentIds[0]!)
      .execute()

    await expect(
      gateway.messageDetail({
        tenantId,
        userId,
        messageRef: `email_message:${messageId}`,
        continuationToken: first.continuation_token!,
      })
    ).rejects.toThrow(/visible attachment metadata changed/)
  })

  /*
   * #1292, against the real schema: two users of ONE tenant, each with their own mailbox. Every
   * read is scoped to the acting user's own active mailboxes; a foreign message, a foreign
   * mailbox filter and a disconnected own mailbox all read nothing.
   */
  it("reads only the acting user's own mailboxes when two users share a tenant", async () => {
    const colleagueId = id()
    const colleagueAccountId = id()
    const sender = 'casey.mailbox-scope@example.test'
    await createIntegrationAccount(db, {
      tenantId,
      userId: colleagueId,
      accountId: colleagueAccountId,
      provider: 'imap',
    })
    const colleagueMessageId = await createEmailMessage(db, {
      tenantId,
      userId: colleagueId,
      accountId: colleagueAccountId,
      spamState: 'done',
      aiProcessingState: 'completed',
    })
    await scopedFixtureWrite(db, tenantId, (trx) =>
      trx
        .updateTable('email_message')
        .set({ from_email_norm: sender, body_clean_text: 'Colleague-only body.' } as any)
        .where('id', 'in', [messageId, colleagueMessageId])
        .execute()
    )
    const gateway = new EmailRetrievalGatewayService(db)
    const detail = (actor: string, message: string) =>
      gateway.messageDetail({ tenantId, userId: actor, messageRef: `email_message:${message}` })

    // Detail: the colleague's message is not readable for this user, and is for the colleague.
    const foreign = await detail(userId, colleagueMessageId)
    expect(foreign.message).toBeNull()
    expect(JSON.stringify(foreign)).not.toContain('Colleague-only body.')
    expect((await detail(colleagueId, colleagueMessageId)).message?.message_id).toBe(
      colleagueMessageId
    )
    expect((await detail(userId, messageId)).message?.message_id).toBe(messageId)

    // Sender recency: the same sender wrote to both users; each sees only their own message.
    const recency = (actor: string, sourceAccountIds?: string[]) =>
      gateway.senderRecency({
        tenantId,
        userId: actor,
        participants: [{ email: sender, role: 'sender' }],
        count: 10,
        ...(sourceAccountIds ? { sourceAccountIds } : {}),
      })
    expect((await recency(userId)).messages.map((row) => row.message_id)).toEqual([messageId])
    expect((await recency(colleagueId)).messages.map((row) => row.message_id)).toEqual([
      colleagueMessageId,
    ])

    // Naming the colleague's mailbox is dropped, not honoured, and not an error.
    const foreignFilter = await recency(userId, [colleagueAccountId])
    expect(foreignFilter.messages).toEqual([])
    expect(foreignFilter.mailbox_scope).toMatchObject({
      outcome: 'requested_mailboxes_not_owned',
      dropped_source_account_ids: [colleagueAccountId],
    })

    // Disconnecting the user's own mailbox withdraws its mail from every read.
    await db
      .updateTable('integration_account')
      .set({ status: 'revoked' } as any)
      .where('id', '=', accountId)
      .execute()
    const withdrawn = await recency(userId)
    expect(withdrawn.messages).toEqual([])
    expect(withdrawn.mailbox_scope.outcome).toBe('no_active_mailbox')
    expect(withdrawn.coverage.negative_claims_allowed).toBe(false)
    expect((await detail(userId, messageId)).message).toBeNull()
  })
})
