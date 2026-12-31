import { createHash, randomUUID } from 'crypto'
import { Kysely } from 'kysely'
import { Database, getDatabase } from '../config/database'
import {
  type AtomicUnitKnowledgeWriterContext,
  type AtomicUnitKnowledgeWriterFence,
} from './atomic-units/AtomicUnitKnowledgeWriterOwnershipFence'
import {
  KyselyAtomicUnitProjectionWriterControlReader,
  PersistentAtomicUnitKnowledgeWriterFence,
} from './atomic-units/AtomicUnitProjectionWriterControl'
import type { AtomicUnitProjectionDatabase } from './atomic-units/AtomicUnitProjectionSelectionStore'
import { tenantVisibleKnowledgeRecordSql } from './KnowledgeMailScope'

export type KnowledgeGenerationMode = 'auto' | 'signal_gated' | 'manual' | 'curated'

export interface KnowledgeRecordUpsertInput {
  tenantId: string
  recordType: string
  generationMode: KnowledgeGenerationMode
  primaryEntityType?: string | null
  primaryEntityId?: string | null
  title?: string | null
  summaryShort?: string | null
  summaryLong?: string | null
  statusText?: string | null
  facts?: unknown[]
  decisions?: unknown[]
  actionItems?: unknown[]
  risks?: unknown[]
  opportunities?: unknown[]
  entityRefs?: unknown[]
  metadata?: Record<string, unknown>
  timeRangeStart?: Date | null
  timeRangeEnd?: Date | null
  language?: string | null
  signalStrength?: number | null
  confidenceScore?: number | null
  freshnessScore?: number | null
  importanceScore?: number | null
  sourceCount?: number
  generationModelProvider?: string | null
  generationModelName?: string | null
  generationModelVersion?: string | null
  generationPromptVersion?: string | null
  refreshAfter?: Date | null
  staleAfter?: Date | null
}

export interface KnowledgeLinkInput {
  entityType: string
  entityId: string
  relationType:
    | 'primary_scope'
    | 'supporting_scope'
    | 'related_entity'
    | 'inferred_association'
    | 'retrieval_anchor'
  confidenceScore?: number | null
  isPrimary?: boolean
  metadata?: Record<string, unknown>
}

export interface KnowledgeEvidenceInput {
  sourceEntityType: string
  sourceEntityId: string
  evidenceRole: 'primary' | 'supporting' | 'contextual'
  signalScore?: number | null
  snippetPreview?: string | null
  sourceHash?: string | null
  metadata?: Record<string, unknown>
}

function jsonString(value: unknown): string {
  return JSON.stringify(value ?? null)
}

function stableHash(value: unknown): string {
  return createHash('sha256').update(jsonString(value)).digest('hex')
}

function asObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

export class KnowledgeRecordService {
  private db: Kysely<Database>

  constructor(db?: Kysely<Database>) {
    this.db = db || getDatabase()
  }

  computeSourceHash(input: {
    recordType: string
    primaryEntityType?: string | null
    primaryEntityId?: string | null
    title?: string | null
    summaryShort?: string | null
    summaryLong?: string | null
    statusText?: string | null
    facts?: unknown[]
    decisions?: unknown[]
    actionItems?: unknown[]
    risks?: unknown[]
    opportunities?: unknown[]
    entityRefs?: unknown[]
    evidence?: KnowledgeEvidenceInput[]
  }): string {
    return stableHash(input)
  }

  async createOrReplaceCurrent(input: {
    record: KnowledgeRecordUpsertInput
    links: KnowledgeLinkInput[]
    evidence: KnowledgeEvidenceInput[]
    sourceHash?: string
    writer?: AtomicUnitKnowledgeWriterContext
  }) {
    const now = new Date()
    const sourceHash =
      input.sourceHash ||
      this.computeSourceHash({
        recordType: input.record.recordType,
        primaryEntityType: input.record.primaryEntityType,
        primaryEntityId: input.record.primaryEntityId,
        title: input.record.title,
        summaryShort: input.record.summaryShort,
        summaryLong: input.record.summaryLong,
        statusText: input.record.statusText,
        facts: input.record.facts,
        decisions: input.record.decisions,
        actionItems: input.record.actionItems,
        risks: input.record.risks,
        opportunities: input.record.opportunities,
        entityRefs: input.record.entityRefs,
        evidence: input.evidence,
      })

    return this.db.transaction().execute(async (trx) => {
      const writerFence = createPersistentWriterFence(trx)
      await writerFence.assertWriteAllowed({
        tenantId: input.record.tenantId,
        recordType: input.record.recordType,
        primaryEntityType: input.record.primaryEntityType || null,
        writer: input.writer ?? { writer: 'legacy_generation' },
      })

      const existing = await trx
        .selectFrom('ai_knowledge_record')
        .selectAll()
        .where('tenant_id', '=', input.record.tenantId)
        .where('record_type', '=', input.record.recordType)
        .where('primary_entity_type', '=', input.record.primaryEntityType || null)
        .where('primary_entity_id', '=', input.record.primaryEntityId || null)
        .where('is_current', '=', true)
        .where('invalidated_at', 'is', null)
        .orderBy('generated_at', 'desc')
        .executeTakeFirst()

      if (
        existing &&
        existing.source_hash === sourceHash &&
        existing.generation_prompt_version === (input.record.generationPromptVersion || null) &&
        (existing.generation_model_provider || null) ===
          (input.record.generationModelProvider || null) &&
        (existing.generation_model_name || null) === (input.record.generationModelName || null) &&
        (existing.generation_model_version || null) ===
          (input.record.generationModelVersion || null)
      ) {
        const existingMetadata = asObject(existing.metadata_json)
        const incomingMetadata = input.record.metadata || {}
        const existingLinksHash = existingMetadata.links_hash
        const existingEvidenceHash = existingMetadata.evidence_hash
        const incomingLinksHash = incomingMetadata.links_hash
        const incomingEvidenceHash = incomingMetadata.evidence_hash

        if (
          existingLinksHash !== incomingLinksHash ||
          existingEvidenceHash !== incomingEvidenceHash
        ) {
          await this.replaceLinks(trx, input.record.tenantId, existing.id, input.links, now)
          await this.replaceEvidence(trx, input.record.tenantId, existing.id, input.evidence, now)
          await trx
            .updateTable('ai_knowledge_record')
            .set({
              metadata_json: JSON.stringify(input.record.metadata || {}),
              updated_at: now,
            })
            .where('id', '=', existing.id)
            .execute()
        }
        return existing
      }

      if (existing) {
        await trx
          .updateTable('ai_knowledge_record')
          .set({
            is_current: false,
            invalidated_at: now,
            updated_at: now,
          })
          .where('id', '=', existing.id)
          .execute()
      }

      const id = randomUUID()
      await trx
        .insertInto('ai_knowledge_record')
        .values({
          id,
          tenant_id: input.record.tenantId,
          record_type: input.record.recordType,
          generation_mode: input.record.generationMode,
          primary_entity_type: input.record.primaryEntityType || null,
          primary_entity_id: input.record.primaryEntityId || null,
          title: input.record.title || null,
          summary_short: input.record.summaryShort || null,
          summary_long: input.record.summaryLong || null,
          status_text: input.record.statusText || null,
          facts_json: JSON.stringify(input.record.facts || []),
          decisions_json: JSON.stringify(input.record.decisions || []),
          action_items_json: JSON.stringify(input.record.actionItems || []),
          risks_json: JSON.stringify(input.record.risks || []),
          opportunities_json: JSON.stringify(input.record.opportunities || []),
          entity_refs_json: JSON.stringify(input.record.entityRefs || []),
          metadata_json: JSON.stringify(input.record.metadata || {}),
          time_range_start: input.record.timeRangeStart || null,
          time_range_end: input.record.timeRangeEnd || null,
          language: input.record.language || null,
          signal_strength: input.record.signalStrength ?? null,
          confidence_score: input.record.confidenceScore ?? null,
          freshness_score: input.record.freshnessScore ?? null,
          importance_score: input.record.importanceScore ?? null,
          source_count: input.record.sourceCount ?? input.evidence.length,
          source_hash: sourceHash,
          generation_model_provider: input.record.generationModelProvider || null,
          generation_model_name: input.record.generationModelName || null,
          generation_model_version: input.record.generationModelVersion || null,
          generation_prompt_version: input.record.generationPromptVersion || null,
          supersedes_record_id: existing?.id || null,
          is_current: true,
          refresh_after: input.record.refreshAfter || null,
          stale_after: input.record.staleAfter || null,
          invalidated_at: null,
          generated_at: now,
          created_at: now,
          updated_at: now,
        })
        .execute()

      await this.replaceLinks(trx, input.record.tenantId, id, input.links, now)
      await this.replaceEvidence(trx, input.record.tenantId, id, input.evidence, now)

      const row = await trx
        .selectFrom('ai_knowledge_record')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow()

      return row
    })
  }

  /**
   * Tenant-wide read: records that carry mail content are denied (`tenantVisibleKnowledgeRecordSql`)
   * exactly as if they did not exist.
   */
  async getCurrentByEntity(tenantId: string, entityType: string, entityId: string, userId?: string | null) {
    return this.db
      .selectFrom('ai_knowledge_link as l')
      .innerJoin('ai_knowledge_record as r', 'r.id', 'l.knowledge_record_id')
      .selectAll('r')
      .where('l.tenant_id', '=', tenantId)
      .where('l.entity_type', '=', entityType)
      .where('l.entity_id', '=', entityId)
      .where('r.is_current', '=', true)
      .where('r.invalidated_at', 'is', null)
      .where(tenantVisibleKnowledgeRecordSql('r', tenantId, userId))
      .orderBy('r.importance_score', 'desc')
      .orderBy('r.generated_at', 'desc')
      .execute()
  }

  async getCurrentPrimaryRecord(
    tenantId: string,
    recordType: string,
    primaryEntityType: string,
    primaryEntityId: string
  ) {
    return this.db
      .selectFrom('ai_knowledge_record')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('record_type', '=', recordType)
      .where('primary_entity_type', '=', primaryEntityType)
      .where('primary_entity_id', '=', primaryEntityId)
      .where('is_current', '=', true)
      .where('invalidated_at', 'is', null)
      .orderBy('generated_at', 'desc')
      .executeTakeFirst()
  }

  /** Tenant-wide read: a record carrying mail content is answered as missing. */
  async getById(tenantId: string, id: string) {
    return this.db
      .selectFrom('ai_knowledge_record as r')
      .selectAll('r')
      .where('r.tenant_id', '=', tenantId)
      .where('r.id', '=', id)
      .where(tenantVisibleKnowledgeRecordSql('r', tenantId))
      .executeTakeFirst()
  }

  async getLinks(tenantId: string, knowledgeRecordId: string) {
    return this.db
      .selectFrom('ai_knowledge_link')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('knowledge_record_id', '=', knowledgeRecordId)
      .execute()
  }

  async getEvidence(tenantId: string, knowledgeRecordId: string) {
    return this.db
      .selectFrom('ai_knowledge_evidence')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('knowledge_record_id', '=', knowledgeRecordId)
      .execute()
  }

  async invalidateByPrimaryEntity(tenantId: string, entityType: string, entityId: string) {
    await this.db
      .updateTable('ai_knowledge_record')
      .set({
        is_current: false,
        invalidated_at: new Date(),
        updated_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('primary_entity_type', '=', entityType)
      .where('primary_entity_id', '=', entityId)
      .where('is_current', '=', true)
      .execute()
  }

  private async replaceLinks(
    trx: Kysely<Database>,
    tenantId: string,
    knowledgeRecordId: string,
    links: KnowledgeLinkInput[],
    now: Date
  ) {
    await trx
      .deleteFrom('ai_knowledge_link')
      .where('tenant_id', '=', tenantId)
      .where('knowledge_record_id', '=', knowledgeRecordId)
      .execute()

    if (links.length === 0) return

    await trx
      .insertInto('ai_knowledge_link')
      .values(
        links.map((link) => ({
          id: randomUUID(),
          tenant_id: tenantId,
          knowledge_record_id: knowledgeRecordId,
          entity_type: link.entityType,
          entity_id: link.entityId,
          relation_type: link.relationType,
          confidence_score: link.confidenceScore ?? null,
          is_primary: Boolean(link.isPrimary),
          metadata_json: JSON.stringify(link.metadata || {}),
          created_at: now,
        }))
      )
      .execute()
  }

  private async replaceEvidence(
    trx: Kysely<Database>,
    tenantId: string,
    knowledgeRecordId: string,
    evidence: KnowledgeEvidenceInput[],
    now: Date
  ) {
    await trx
      .deleteFrom('ai_knowledge_evidence')
      .where('tenant_id', '=', tenantId)
      .where('knowledge_record_id', '=', knowledgeRecordId)
      .execute()

    if (evidence.length === 0) return

    await trx
      .insertInto('ai_knowledge_evidence')
      .values(
        evidence.map((item) => ({
          id: randomUUID(),
          tenant_id: tenantId,
          knowledge_record_id: knowledgeRecordId,
          source_entity_type: item.sourceEntityType,
          source_entity_id: item.sourceEntityId,
          evidence_role: item.evidenceRole,
          signal_score: item.signalScore ?? null,
          snippet_preview: item.snippetPreview ?? null,
          source_hash: item.sourceHash ?? null,
          metadata_json: JSON.stringify(item.metadata || {}),
          created_at: now,
        }))
      )
      .execute()
  }
}

let knowledgeRecordServiceInstance: KnowledgeRecordService | null = null

export function getKnowledgeRecordService(db?: Kysely<Database>): KnowledgeRecordService {
  if (db) return new KnowledgeRecordService(db)
  if (!knowledgeRecordServiceInstance) {
    knowledgeRecordServiceInstance = new KnowledgeRecordService()
  }
  return knowledgeRecordServiceInstance
}

function createPersistentWriterFence(db: Kysely<Database>): AtomicUnitKnowledgeWriterFence {
  const projectionDb = db as unknown as Kysely<AtomicUnitProjectionDatabase>
  return new PersistentAtomicUnitKnowledgeWriterFence(
    new KyselyAtomicUnitProjectionWriterControlReader(projectionDb)
  )
}
