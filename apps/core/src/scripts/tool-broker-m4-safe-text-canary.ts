import archiver from 'archiver'
import { createHash, randomUUID } from 'crypto'
import { PassThrough } from 'stream'

import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'

import type { Database } from '../config/database'
import { getSupabaseServiceClient } from '../lib/auth'
import { AssetService } from '../services/AssetService'
import { enterDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { PreparedObjectRegistrationService } from '../services/prepared-metadata/PreparedObjectRegistrationService'
import { PreparedAssetWorkBridgeService } from '../services/prepared-work/PreparedAssetWorkBridgeService'

interface CanaryFormat {
  key: 'txt' | 'docx'
  filename: string
  mime: string
  bytes: Buffer
  marker: string
}

interface CanaryResult {
  format: CanaryFormat['key']
  extraction_source: string
  text_marker_found: boolean
  prepared_job_completed: boolean
  source_job_completed: boolean
  broad_backfill_enabled: false
}

interface CanaryReport {
  schema: 'sara.toolbroker.m4.safe-text-canary.v1'
  passed: boolean
  results: CanaryResult[]
  global_asset_extract_queue_enabled: false
  created_assets: number
  cleanup: 'completed'
}

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function xmlEscape(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

async function createDocx(text: string): Promise<Buffer> {
  const archive = archiver('zip', { zlib: { level: 1 } })
  const output = new PassThrough()
  const chunks: Buffer[] = []

  output.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
  archive.on('error', (error) => output.destroy(error))
  archive.pipe(output)

  archive.append(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
    { name: '[Content_Types].xml' }
  )
  archive.append(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
    { name: '_rels/.rels' }
  )
  archive.append(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>${xmlEscape(text)}</w:t></w:r></w:p></w:body>
</w:document>`,
    { name: 'word/document.xml' }
  )

  const completed = new Promise<Buffer>((resolve, reject) => {
    output.on('end', () => resolve(Buffer.concat(chunks)))
    output.on('error', reject)
  })
  await archive.finalize()
  return completed
}

async function main(): Promise<void> {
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
  const nonce = randomUUID().replaceAll('-', '')
  const txtMarker = `M4SafeTextCanaryTxt${nonce}`
  const docxMarker = `M4SafeTextCanaryDocx${nonce}`
  const formats: CanaryFormat[] = [
    {
      key: 'txt',
      filename: `m4-safe-text-${nonce}.txt`,
      mime: 'text/plain',
      bytes: Buffer.from(`${txtMarker}\nBounded native text extraction canary.`, 'utf8'),
      marker: txtMarker,
    },
    {
      key: 'docx',
      filename: `m4-safe-text-${nonce}.docx`,
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: await createDocx(`${docxMarker} Bounded DOCX extraction canary.`),
      marker: docxMarker,
    },
  ]
  const created: Array<{ assetId: string; storagePath: string }> = []
  let report: Omit<CanaryReport, 'cleanup'> | null = null
  let cleanupFailure: Error | null = null

  try {
    const scope = await db
      .selectFrom('assets')
      .select(['tenant_id', 'owner_id'])
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'asc')
      .executeTakeFirst()
    if (!scope) throw new Error('No tenant-scoped DAM owner is available for the canary.')

    enterDatabaseTenantContext({
      tenantId: scope.tenant_id,
      userId: scope.owner_id,
      tenantRole: 'admin',
      isPlatformAdmin: false,
    })

    const results: CanaryResult[] = []
    for (const format of formats) {
      const initialized = await assets.initIngest({
        tenant_id: scope.tenant_id,
        owner_id: scope.owner_id,
        filename: format.filename,
        mime: format.mime,
        size: format.bytes.length,
        title: `M4 ${format.key.toUpperCase()} extraction canary`,
        source: {
          source_provider: 'sara',
          source_object_id: `tool-broker-m4-safe-text-canary:${format.key}:${nonce}`,
        },
      })
      created.push({ assetId: initialized.asset_id, storagePath: initialized.storage_path })

      const uploaded = await storage.upload(initialized.storage_path, format.bytes, {
        contentType: format.mime,
        upsert: false,
      })
      if (uploaded.error) throw new Error(`${format.key} upload failed: ${uploaded.error.message}`)

      await assets.finalizeIngest({
        tenant_id: scope.tenant_id,
        asset_id: initialized.asset_id,
        asset_version_id: initialized.asset_version_id,
        actual_size: format.bytes.length,
        checksum: sha256(format.bytes),
        detected_mime: format.mime,
      })
      await registration.registerAssetById(scope.tenant_id, initialized.asset_id)

      const sourceJob = await db
        .selectFrom('asset_processing_jobs')
        .select('id')
        .where('tenant_id', '=', scope.tenant_id)
        .where('asset_version_id', '=', initialized.asset_version_id)
        .where('job_type', '=', 'text_extract')
        .executeTakeFirstOrThrow()
      const workerId = `m4-safe-text-canary:${format.key}:${nonce}`
      const bridge = new PreparedAssetWorkBridgeService(db, { assets })
      const claim = await bridge.claim({
        tenantId: scope.tenant_id,
        assetProcessingJobId: sourceJob.id,
        workerId,
        leaseSeconds: 180,
      })
      if (!claim.claimed || !claim.envelope) {
        throw new Error(`${format.key} prepared claim failed: ${claim.reason}`)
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
      if (extraction.status !== 'completed') {
        throw new Error(`${format.key} extraction did not complete.`)
      }
      const preparedCompleted = await bridge.complete({
        tenantId: scope.tenant_id,
        preparedJobId: claim.preparedJobId,
        workerId,
        leaseGeneration: claim.envelope.leaseGeneration,
        metrics: { canary: true, format: format.key },
      })
      if (!preparedCompleted) throw new Error(`${format.key} prepared output probe failed.`)

      const [textRow, sourceJobState, preparedJobState] = await Promise.all([
        db
          .selectFrom('asset_text')
          .select(['text_plain', 'text_source'])
          .where('asset_version_id', '=', initialized.asset_version_id)
          .executeTakeFirstOrThrow(),
        db
          .selectFrom('asset_processing_jobs')
          .select('status')
          .where('id', '=', sourceJob.id)
          .executeTakeFirstOrThrow(),
        db
          .selectFrom('prepared_job')
          .select('status')
          .where('id', '=', claim.preparedJobId)
          .executeTakeFirstOrThrow(),
      ])
      if (!textRow.text_plain.includes(format.marker)) {
        throw new Error(`${format.key} canonical text does not contain its marker.`)
      }

      results.push({
        format: format.key,
        extraction_source: textRow.text_source,
        text_marker_found: true,
        prepared_job_completed: preparedJobState.status === 'completed',
        source_job_completed: sourceJobState.status === 'completed',
        broad_backfill_enabled: false,
      })
    }

    report = {
      schema: 'sara.toolbroker.m4.safe-text-canary.v1',
      passed: results.every(
        (result) =>
          result.text_marker_found && result.prepared_job_completed && result.source_job_completed
      ),
      results,
      global_asset_extract_queue_enabled: false,
      created_assets: created.length,
    }
  } finally {
    const cleanupFailures: string[] = []
    for (const item of created.reverse()) {
      try {
        await db.deleteFrom('assets').where('id', '=', item.assetId).execute()
      } catch (error) {
        cleanupFailures.push(
          `database:${item.assetId}:${error instanceof Error ? error.message : String(error)}`
        )
      }
      try {
        const removed = await storage.remove([item.storagePath])
        if (removed.error)
          cleanupFailures.push(`storage:${item.storagePath}:${removed.error.message}`)
      } catch (error) {
        cleanupFailures.push(
          `storage:${item.storagePath}:${error instanceof Error ? error.message : String(error)}`
        )
      }
    }

    if (created.length > 0) {
      const leftovers = await db
        .selectFrom('assets')
        .select('id')
        .where(
          'id',
          'in',
          created.map((item) => item.assetId)
        )
        .execute()
      if (leftovers.length > 0) {
        cleanupFailures.push(`database_leftovers:${leftovers.map((item) => item.id).join(',')}`)
      }
    }
    await db.destroy()
    if (cleanupFailures.length > 0) {
      cleanupFailure = new Error(`Canary cleanup failed: ${cleanupFailures.join('; ')}`)
    }
  }

  if (cleanupFailure) throw cleanupFailure
  if (!report) throw new Error('Canary completed without producing a report.')
  process.stdout.write(
    `${JSON.stringify({ ...report, cleanup: 'completed' } satisfies CanaryReport)}\n`
  )
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
