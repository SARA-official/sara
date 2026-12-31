import { getDatabase } from '../config/database'
import { getKnowledgeEmbeddingService } from '../services/KnowledgeEmbeddingService'
import { tenantVisibleKnowledgeRecordSql } from '../services/KnowledgeMailScope'
import { getKnowledgeRetrievalService } from '../services/KnowledgeRetrievalService'

function getArg(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return fallback
  return process.argv[index + 1] || fallback
}

function buildTextProjection(values: Array<string | null | undefined>): string {
  return values
    .flatMap((value) => (value ? [value] : []))
    .map((value) => value.trim())
    .filter(Boolean)
    .join('\n')
}

async function main() {
  const tenantId = getArg('tenant', '00000000-0000-4000-8000-000000000001')
  const userId = getArg('user')
  const limit = Math.max(1, Math.min(10, Number(getArg('limit', '5') || '5')))

  if (!tenantId || !userId) {
    throw new Error(
      'Usage: tsx src/scripts/evaluate-embedding-tiers.ts --tenant <tenant-id> --user <user-id> [--limit 1-10]'
    )
  }

  const db = getDatabase()
  const embeddingService = getKnowledgeEmbeddingService()
  const retrievalService = getKnowledgeRetrievalService()

  const records = await db
    .selectFrom('ai_knowledge_record as record')
    .select([
      'record.id',
      'record.record_type',
      'record.title',
      'record.summary_short',
      'record.summary_long',
      'record.language',
    ])
    .where('record.tenant_id', '=', tenantId)
    .where('record.is_current', '=', true)
    .where(tenantVisibleKnowledgeRecordSql('record', tenantId))
    .orderBy('record.updated_at', 'desc')
    .limit(limit)
    .execute()

  const generationResults: Array<Record<string, unknown>> = []
  const retrievalResults: Array<Record<string, unknown>> = []

  for (const record of records) {
    const textProjection = buildTextProjection([
      record.title,
      record.summary_short,
      record.summary_long,
    ])
    if (!textProjection) continue

    const primary = await embeddingService.generateAndStoreForRecord({
      tenantId,
      userId,
      knowledgeRecordId: record.id,
      textProjection,
      language: record.language,
      purpose: 'retrieval',
      tier: 'primary',
    })
    const detail = await embeddingService.generateAndStoreForRecord({
      tenantId,
      userId,
      knowledgeRecordId: record.id,
      textProjection,
      language: record.language,
      purpose: 'retrieval',
      tier: 'detail',
    })

    generationResults.push({
      id: record.id,
      recordType: record.record_type,
      title: record.title,
      primaryChunks: primary?.length ?? 0,
      primaryDimensions: primary?.[0]?.dimensions ?? null,
      detailChunks: detail?.length ?? 0,
      detailDimensions: detail?.[0]?.dimensions ?? null,
    })

    const query = (record.title || '').trim() || (record.summary_short || '').trim()
    if (!query) continue

    const primaryRetrieval = await retrievalService.retrieve({
      tenantId,
      userId,
      query,
      maxResults: 3,
      embeddingTier: 'primary',
    })
    const detailRetrieval = await retrievalService.retrieve({
      tenantId,
      userId,
      query,
      maxResults: 3,
      embeddingTier: 'detail',
    })

    const primaryIds = primaryRetrieval.results.map((item) => item.knowledgeRecordId)
    const detailIds = detailRetrieval.results.map((item) => item.knowledgeRecordId)

    retrievalResults.push({
      id: record.id,
      query,
      primaryTop1: primaryIds[0] === record.id,
      primaryTop3: primaryIds.includes(record.id),
      detailTop1: detailIds[0] === record.id,
      detailTop3: detailIds.includes(record.id),
      primaryIds,
      detailIds,
    })
  }

  const summary = {
    evaluatedRecords: retrievalResults.length,
    primaryTop1Hits: retrievalResults.filter((row) => row.primaryTop1).length,
    primaryTop3Hits: retrievalResults.filter((row) => row.primaryTop3).length,
    detailTop1Hits: retrievalResults.filter((row) => row.detailTop1).length,
    detailTop3Hits: retrievalResults.filter((row) => row.detailTop3).length,
  }

  console.log(
    JSON.stringify(
      {
        tenantId,
        userId,
        limit,
        summary,
        generationResults,
        retrievalResults,
      },
      null,
      2
    )
  )

  await db.destroy()
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
