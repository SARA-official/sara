import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'
import type { Database } from '../../../config/database'
import { resolveEvidenceSources } from '../../../workplanner/EvidenceSourceResolution'
import type { EvidenceResearchFindingInput } from '../../../workplanner/EvidenceResearchStore'
import {
  RESEARCH_CONTACT_OBSERVATION_CONTRACT,
  RESEARCH_CONTACT_OBSERVATION_MAX_BYTES,
  researchContactObservationSchema,
  type StoredResearchContactObservation,
} from './ResearchContactObservation'

interface Scope { tenantId: string; userId: string }
export interface ResearchContactSourceSnapshot { sourceVersion: string; sourceHash: string; fieldPath: string[] }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex')
function iso(value: unknown): string | null {
  if (!(value instanceof Date) && typeof value !== 'string') return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

/** Reopen authorized native text, never an evaluation summary, before granting create authority. */
export async function readResearchContactSourceSnapshot(
  db: Kysely<Database>,
  input: Scope & { sourceRef: string; quote: string }
): Promise<ResearchContactSourceSnapshot | null> {
  const match = /^(email_message|asset_text_segment|asset_version):([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/iu.exec(input.sourceRef)
  if (!match || !input.quote || input.quote.length > 1500) return null
  try {
    // This is the existing permission/NoAI/mailbox/backing authority. No native text read precedes it.
    const resolved = (await resolveEvidenceSources(db, {
      tenantId: input.tenantId, userId: input.userId, refs: [input.sourceRef],
    })).find((source) => source.ref === input.sourceRef)
    if (!resolved || !['complete', 'partial'].includes(resolved.backing_state ?? '')) return null
    const [, kind, id] = match
    if (kind === 'email_message') {
      const row = (await sql<{
        body_clean_text: string | null; body_text: string | null; subject: string | null
        from_name: string | null; updated_at: Date | string
      }>`
        SELECT message.body_clean_text, message.body_text, message.subject, message.from_name, message.updated_at
        FROM public.email_message message
        JOIN public.object_ref ref ON ref.tenant_id = message.tenant_id
          AND ref.object_type = 'email_message' AND ref.object_id = message.id
        WHERE message.tenant_id = ${input.tenantId}::uuid AND message.id = ${id}::uuid
          AND message.deleted_at IS NULL AND ref.deleted_at IS NULL AND ref.no_ai_usage = false
          AND ref.visibility_scope NOT IN ('restricted', 'audit_only')
        FOR SHARE OF message, ref
      `.execute(db)).rows[0]
      if (!row) return null
      const version = iso(row.updated_at)
      if (!version || (resolved.revision && resolved.revision !== version)) return null
      const nativeFields = [row.body_clean_text, row.body_text, row.subject, row.from_name]
      // Individual native fields only: no synthetic header/field concatenation can satisfy a quote.
      const field = nativeFields.findIndex((text) => typeof text === 'string' && text.includes(input.quote))
      if (field < 0) return null
      return { sourceVersion: version, sourceHash: digest(nativeFields),
        fieldPath: [['body_clean_text'], ['body_text'], ['subject'], ['from_name']][field]! }
    }
    const segments = (await sql<{
      id: string; segment_index: number; text_exact: string; version_number: number
    }>`
      SELECT segment.id, segment.segment_index, segment.text_exact, version.version_number
      FROM public.asset_text_segment segment
      JOIN public.asset_versions version ON version.id = segment.asset_version_id
      JOIN public.assets asset ON asset.id = version.asset_id AND asset.tenant_id = segment.tenant_id
      JOIN public.object_ref ref ON ref.tenant_id = asset.tenant_id
        AND ref.object_type = 'asset_version' AND ref.object_id = version.id
      WHERE segment.tenant_id = ${input.tenantId}::uuid
        AND ${kind === 'asset_text_segment' ? sql`segment.id = ${id}::uuid` : sql`version.id = ${id}::uuid`}
        AND version.status = 'ready' AND version.deleted_at IS NULL
        AND asset.deleted_at IS NULL AND asset.no_ai_usage = false
        AND ref.deleted_at IS NULL AND ref.no_ai_usage = false
        AND ref.visibility_scope NOT IN ('restricted', 'audit_only')
      ORDER BY segment.segment_index, segment.id
      FOR SHARE OF segment, version, asset, ref
    `.execute(db)).rows
    if (segments.length > 0) {
      const version = String(segments[0]!.version_number)
      if (resolved.revision && resolved.revision !== version) return null
      const quotedSegment = segments.find((segment) => segment.text_exact.includes(input.quote))
      if (quotedSegment) {
        return { sourceVersion: version, fieldPath: ['asset_text_segment', quotedSegment.id, 'text_exact'],
          sourceHash: digest(segments.map((segment) => [segment.id, segment.segment_index, segment.text_exact])) }
      }
      // An exact segment citation cannot borrow its quote from another segment or full document.
      if (kind === 'asset_text_segment') return null
    } else if (kind === 'asset_text_segment') return null
    // Canonical extracted whole text can contain a quote spanning native segment boundaries.
    const text = (await sql<{ text_plain: string; version_number: number }>`
      SELECT extracted.text_plain, version.version_number
      FROM public.asset_text extracted
      JOIN public.asset_versions version ON version.id = extracted.asset_version_id
      JOIN public.assets asset ON asset.id = version.asset_id
      JOIN public.object_ref ref ON ref.tenant_id = asset.tenant_id
        AND ref.object_type = 'asset_version' AND ref.object_id = version.id
      WHERE asset.tenant_id = ${input.tenantId}::uuid AND version.id = ${id}::uuid
        AND version.status = 'ready' AND version.deleted_at IS NULL
        AND asset.deleted_at IS NULL AND asset.no_ai_usage = false
        AND ref.deleted_at IS NULL AND ref.no_ai_usage = false
        AND ref.visibility_scope NOT IN ('restricted', 'audit_only')
      FOR SHARE OF extracted, version, asset, ref
    `.execute(db)).rows[0]
    if (!text || !text.text_plain.includes(input.quote)) return null
    const version = String(text.version_number)
    if (resolved.revision && resolved.revision !== version) return null
    return { sourceVersion: version, sourceHash: digest(text.text_plain), fieldPath: ['asset_text', 'text_plain'] }
  } catch {
    // Source unavailability never retries the model or destroys the research result.
    return null
  }
}

/** Server-only binding, after the existing evaluation; no CRM means no database work. */
export async function bindResearchContactFindings(
  db: Kysely<Database>, scope: Scope, findings: EvidenceResearchFindingInput[]
): Promise<EvidenceResearchFindingInput[]> {
  const output: EvidenceResearchFindingInput[] = []
  const snapshots = new Map<string, Promise<ResearchContactSourceSnapshot | null>>()
  for (const finding of findings) {
    const metadata = finding.metadata
    if (!metadata || !Object.hasOwn(metadata, 'crm_entities')) {
      output.push(finding)
      continue
    }
    const parsed = z.array(researchContactObservationSchema).max(16).safeParse(metadata.crm_entities)
    const bound: StoredResearchContactObservation[] = []
    const reasons = Array.isArray(metadata.crm_entity_rejections)
      ? metadata.crm_entity_rejections.filter((reason): reason is string => typeof reason === 'string') : []
    const reject = (reason: string) => { if (!reasons.includes(reason)) reasons.push(reason) }
    if (!parsed.success || metadata.crm_observation_contract !== RESEARCH_CONTACT_OBSERVATION_CONTRACT) {
      reject('crm_entity_native_binding_contract_invalid')
    } else for (const observation of parsed.data) {
      if (!finding.source_refs?.includes(observation.source_ref)) {
        reject('crm_entity_native_source_not_cited')
        continue
      }
      const key = JSON.stringify([observation.source_ref, observation.source_quote])
      if (!snapshots.has(key)) snapshots.set(key, readResearchContactSourceSnapshot(db, {
        ...scope, sourceRef: observation.source_ref, quote: observation.source_quote,
      }))
      const snapshot = await snapshots.get(key)!
      if (!snapshot) {
        reject('crm_entity_native_source_unavailable')
        continue
      }
      const entity = { ...observation, source_version: snapshot.sourceVersion, source_hash: snapshot.sourceHash }
      if (Buffer.byteLength(JSON.stringify([...bound, entity]), 'utf8') > RESEARCH_CONTACT_OBSERVATION_MAX_BYTES) {
        reject('crm_entities_budget_exceeded')
        continue
      }
      bound.push(entity)
    }
    const { crm_entities: _entities, crm_observation_contract: _contract,
      crm_entity_rejections: _rejections, ...rest } = metadata
    output.push({ ...finding, metadata: { ...rest,
      ...(bound.length ? { crm_entities: bound, crm_observation_contract: RESEARCH_CONTACT_OBSERVATION_CONTRACT } : {}),
      ...(reasons.length ? { crm_entity_rejections: reasons } : {}),
    } })
  }
  return output
}
