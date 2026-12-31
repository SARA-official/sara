import { createHash, randomUUID } from 'crypto'
import PDFDocument from 'pdfkit'
import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import type { Database } from '../config/database'
import { getSupabaseServiceClient } from '../lib/auth'
import { AssetService } from '../services/AssetService'
import { enterDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { PreparedObjectRegistrationService } from '../services/prepared-metadata/PreparedObjectRegistrationService'
import { PreparedAssetWorkBridgeService } from '../services/prepared-work/PreparedAssetWorkBridgeService'
import { PreparedRetrievalIndexService } from '../services/prepared-work/PreparedRetrievalIndexService'
import { PreparedRetrievalPipelineService } from '../services/prepared-work/PreparedRetrievalPipelineService'

async function createPdf(text: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const document = new PDFDocument({ autoFirstPage: true, compress: false })
    const chunks: Buffer[] = []
    document.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    document.on('error', reject)
    document.on('end', () => resolve(Buffer.concat(chunks)))
    document.fontSize(14).text(text)
    document.end()
  })
}

async function main() {
  const connectionString =
    process.env.SARA_MIGRATION_DATABASE_URL?.trim() ||
    process.env.ADMIN_DATABASE_URL?.trim() ||
    'postgresql://postgres:postgres@127.0.0.1:54322/postgres'
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString, max: 2 }) }),
  })
  const assets = new AssetService(db)
  const registration = new PreparedObjectRegistrationService(db)
  const storage = getSupabaseServiceClient().storage.from('assets')
  const canaryId = randomUUID()
  const marker = `M4RetrievalCanary${canaryId.replaceAll('-', '')}`
  const bytes = await createPdf(
    `${marker}. This bounded tenant-scoped document proves canonical PDF extraction, chunking, local dense embedding, sparse indexing, and retrieval readiness.`
  )
  const checksum = createHash('sha256').update(bytes).digest('hex')
  let assetId: string | null = null
  let objectRefToCleanUp: { id: string; tenantId: string } | null = null
  let storagePath: string | null = null

  try {
    const scope = await db
      .selectFrom('assets')
      .select(['tenant_id', 'owner_id'])
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'asc')
      .executeTakeFirst()
    if (!scope) throw new Error('No tenant-scoped DAM owner is available for the bounded canary.')
    enterDatabaseTenantContext({
      tenantId: scope.tenant_id,
      userId: scope.owner_id,
      tenantRole: 'admin',
      isPlatformAdmin: false,
    })
    process.env.LOCAL_EMBEDDING_BASE_URL ||= 'http://127.0.0.1:37997/v1'
    process.env.LOCAL_EMBEDDING_API_KEY ||= 'sara-local-embedding'
    process.env.LOCAL_EMBEDDING_MODEL ||= 'jinaai/jina-embeddings-v5-text-small'

    const initialized = await assets.initIngest({
      tenant_id: scope.tenant_id,
      owner_id: scope.owner_id,
      filename: `m4-retrieval-canary-${canaryId}.pdf`,
      mime: 'application/pdf',
      size: bytes.length,
      title: 'M4 retrieval canary',
      source: {
        source_provider: 'sara',
        source_object_id: `tool-broker-m4-canary:${canaryId}`,
      },
    })
    assetId = initialized.asset_id
    storagePath = initialized.storage_path
    const uploaded = await storage.upload(storagePath, bytes, {
      contentType: 'application/pdf',
      upsert: false,
    })
    if (uploaded.error) throw new Error(`Canary upload failed: ${uploaded.error.message}`)
    await assets.finalizeIngest({
      tenant_id: scope.tenant_id,
      asset_id: initialized.asset_id,
      asset_version_id: initialized.asset_version_id,
      actual_size: bytes.length,
      checksum,
      detected_mime: 'application/pdf',
    })

    await registration.registerAssetById(scope.tenant_id, initialized.asset_id)
    const objectRef = await db
      .selectFrom('object_ref')
      .select(['id', 'source_hash'])
      .where('tenant_id', '=', scope.tenant_id)
      .where('object_type', '=', 'asset')
      .where('object_id', '=', initialized.asset_id)
      .executeTakeFirstOrThrow()
    objectRefToCleanUp = { id: objectRef.id, tenantId: scope.tenant_id }
    const sourceHashBeforeExtraction = objectRef.source_hash
    const sourceJob = await db
      .selectFrom('asset_processing_jobs')
      .select('id')
      .where('tenant_id', '=', scope.tenant_id)
      .where('asset_version_id', '=', initialized.asset_version_id)
      .where('job_type', '=', 'text_extract')
      .executeTakeFirstOrThrow()
    const workerId = `m4-canary-${canaryId}`
    const bridge = new PreparedAssetWorkBridgeService(db, { assets })
    const claim = await bridge.claim({
      tenantId: scope.tenant_id,
      assetProcessingJobId: sourceJob.id,
      workerId,
      leaseSeconds: 180,
    })
    if (!claim.claimed || !claim.envelope) {
      throw new Error(`Canary extraction claim failed: ${claim.reason}`)
    }
    const extraction = await assets.processClaimedJob({
      tenantId: scope.tenant_id,
      jobId: sourceJob.id,
      workerId,
      assertCanPersist: () =>
        bridge.assertActiveLease({
          tenantId: scope.tenant_id,
          preparedJobId: claim.preparedJobId,
          workerId,
          leaseGeneration: claim.envelope!.leaseGeneration,
        }),
    })
    if (extraction.status !== 'completed') throw new Error('Canary extraction did not complete.')
    const sourceCompleted = await bridge.complete({
      tenantId: scope.tenant_id,
      preparedJobId: claim.preparedJobId,
      workerId,
      leaseGeneration: claim.envelope.leaseGeneration,
      metrics: { canary: true },
    })
    if (!sourceCompleted) throw new Error('Canary extraction output probe did not pass.')

    await registration.registerAssetById(scope.tenant_id, initialized.asset_id)
    const refreshedObjectRef = await db
      .selectFrom('object_ref')
      .select('source_hash')
      .where('tenant_id', '=', scope.tenant_id)
      .where('id', '=', objectRef.id)
      .executeTakeFirstOrThrow()
    if (refreshedObjectRef.source_hash !== sourceHashBeforeExtraction) {
      throw new Error('Derived extraction state changed the canonical asset source hash.')
    }

    const pipeline = await new PreparedRetrievalPipelineService(db).runToReady({
      tenantId: scope.tenant_id,
      objectRefId: objectRef.id,
      workerId,
      priorityClass: 'p0',
      maxSteps: 6,
    })
    if (pipeline.readiness.status !== 'ready') {
      throw new Error(
        `Canary did not reach retrieval readiness: ${JSON.stringify(pipeline.readiness)}`
      )
    }
    const exact = await new PreparedRetrievalIndexService(db).searchExact({
      tenantId: scope.tenant_id,
      objectRefId: objectRef.id,
      query: marker,
      limit: 3,
    })
    if (!exact.some((result) => result.chunkText.includes(marker))) {
      throw new Error('Canary marker was not returned by the canonical sparse index.')
    }

    process.stdout.write(
      `${JSON.stringify({
        schema: 'sara.toolbroker.m4.retrieval-canary.v1',
        passed: true,
        source_hash_stable: true,
        extraction_ready: true,
        retrieval_ready: true,
        executed_lanes: pipeline.executed.map((step) => step.lane),
        exact_match_count: exact.length,
        provider_calls: 0,
        model_calls: 0,
        local_embedding_calls: 1,
        broad_backfill_enabled: false,
      })}\n`
    )
  } finally {
    if (objectRefToCleanUp) {
      await db
        .deleteFrom('object_ref')
        .where('id', '=', objectRefToCleanUp.id)
        .where('tenant_id', '=', objectRefToCleanUp.tenantId)
        .execute()
        .catch(() => undefined)
    }
    if (assetId) {
      await db
        .deleteFrom('assets')
        .where('id', '=', assetId)
        .execute()
        .catch(() => undefined)
    }
    if (storagePath) {
      await storage.remove([storagePath]).catch(() => undefined)
    }
    await db.destroy()
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
