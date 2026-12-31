import { z } from 'zod'
import { type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'

const rawSourceFieldNames = new Set([
  'body',
  'body_text',
  'body_html',
  'raw_body',
  'raw_email',
  'text_plain',
  'file_text',
  'attachment_content',
  'note_body',
  'task_description',
  'calendar_description',
  'description',
  'content',
])

const typedValueSchema = z
  .object({
    text: z.string().max(4000).optional(),
    number: z.number().optional(),
    boolean: z.boolean().optional(),
    date: z.string().max(40).optional(),
    datetime: z.string().max(80).optional(),
    json: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

export const objectIntelligenceResultSchema = z
  .object({
    schema_version: z.literal('object_intelligence_result.v1'),
    object_type: z.string().min(1).max(80),
    object_id: z.string().min(1).max(120).optional(),
    fields: z
      .array(
        z
          .object({
            field_key: z.string().min(1).max(160),
            value: typedValueSchema,
            confidence_score: z.number().min(0).max(100),
            evidence_refs: z.array(z.record(z.string(), z.unknown())).default([]),
            verified_snippet_keys: z.array(z.string().max(160)).default([]),
          })
          .strict()
      )
      .default([]),
    items: z.array(z.record(z.string(), z.unknown())).default([]),
    verified_snippets: z
      .array(
        z
          .object({
            snippet_key: z.string().min(1).max(160),
            snippet_text: z.string().min(1).max(1200),
            supports_field_keys: z.array(z.string().max(160)).default([]),
            locator: z.record(z.string(), z.unknown()),
            confidence_score: z.number().min(0).max(100),
          })
          .strict()
      )
      .default([]),
    relation_candidates: z
      .array(
        z
          .object({
            relation_type: z.string().min(1).max(120),
            target_object_type: z.string().min(1).max(80),
            target_object_id: z.string().max(120).nullable().optional(),
            target_label: z.string().max(240).nullable().optional(),
            confidence_score: z.number().min(0).max(100),
            evidence_refs: z.array(z.record(z.string(), z.unknown())).default([]),
            conflict_flags: z.array(z.string().max(120)).default([]),
          })
          .strict()
      )
      .default([]),
    confirmed_relationships: z
      .array(
        z
          .object({
            relationship_type: z.string().min(1).max(120),
            target_object_ref_id: z.string().uuid(),
            confidence_score: z.number().min(0).max(100),
            evidence_refs: z.array(z.record(z.string(), z.unknown())).default([]),
          })
          .strict()
      )
      .default([]),
    warnings: z.array(z.string().max(240)).default([]),
    needs_prompt_2: z.boolean().default(false),
  })
  .strict()

export type ObjectIntelligenceResult = z.infer<typeof objectIntelligenceResultSchema>

export interface ObjectIntelligenceValidationResult {
  ok: boolean
  result: ObjectIntelligenceResult | null
  errors: string[]
  warnings: string[]
}

export interface ObjectIntelligenceValidationOptions {
  tenantId?: string | null
}

const UNRESOLVED_RELATION_MAX_CONFIDENCE = 79
const UNRESOLVED_RELATION_REVIEW_FLAGS = new Set([
  'target_not_resolved',
  'weak_identity_match',
  'identity_review_required',
])

function walkRawKeys(value: unknown, path: string[] = [], issues: string[] = []): string[] {
  if (!value || typeof value !== 'object') return issues
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkRawKeys(item, [...path, String(index)], issues))
    return issues
  }

  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.trim().toLowerCase()
    if (rawSourceFieldNames.has(normalized)) {
      issues.push([...path, key].join('.'))
    }
    walkRawKeys(child, [...path, key], issues)
  }
  return issues
}

export class ObjectIntelligenceValidationService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async validateResult(
    input: unknown,
    options: ObjectIntelligenceValidationOptions = {}
  ): Promise<ObjectIntelligenceValidationResult> {
    const parsed = objectIntelligenceResultSchema.safeParse(input)
    if (!parsed.success) {
      return {
        ok: false,
        result: null,
        errors: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
        warnings: [],
      }
    }

    const result = parsed.data
    const errors: string[] = []
    const warnings: string[] = []

    const rawKeyPaths = walkRawKeys(result)
    if (rawKeyPaths.length) {
      errors.push(
        `Raw source-like fields are not allowed in object intelligence output: ${rawKeyPaths.join(', ')}`
      )
    }

    const fieldKeys = Array.from(
      new Set([
        ...result.fields.map((field) => field.field_key),
        ...result.verified_snippets.flatMap((snippet) => snippet.supports_field_keys),
      ])
    )
    if (fieldKeys.length) {
      const knownFields = await this.db
        .selectFrom('object_field_definition')
        .select(['field_key'])
        .where('field_key', 'in', fieldKeys)
        .execute()
      const knownSet = new Set(knownFields.map((field) => field.field_key))
      for (const fieldKey of fieldKeys) {
        if (!knownSet.has(fieldKey)) errors.push(`Unknown object field key: ${fieldKey}`)
      }
    }

    for (const field of result.fields) {
      if (!field.evidence_refs.length && !field.verified_snippet_keys.length) {
        errors.push(
          `Field ${field.field_key} must include evidence_refs or verified_snippet_keys before it can be written.`
        )
      }
    }

    const relationTypes = Array.from(
      new Set([
        ...result.relation_candidates.map((candidate) => candidate.relation_type),
        ...result.confirmed_relationships.map((relationship) => relationship.relationship_type),
      ])
    )
    if (relationTypes.length) {
      const knownRelations = await this.db
        .selectFrom('relationship_type_definition')
        .select(['relationship_type'])
        .where('relationship_type', 'in', relationTypes)
        .where('is_active', '=', true)
        .execute()
      const knownSet = new Set(knownRelations.map((relation) => relation.relationship_type))
      for (const relationType of relationTypes) {
        if (!knownSet.has(relationType)) errors.push(`Unknown relationship type: ${relationType}`)
      }
    }

    for (const candidate of result.relation_candidates) {
      if (!candidate.target_object_id && !candidate.target_label) {
        errors.push(
          `Relation candidate ${candidate.relation_type} must include target_object_id or target_label.`
        )
      }
      if (!candidate.evidence_refs.length) {
        errors.push(`Relation candidate ${candidate.relation_type} must include evidence refs.`)
      }

      const unresolvedTarget = !candidate.target_object_id
      if (unresolvedTarget) {
        const hasReviewFlag = candidate.conflict_flags.some((flag) =>
          UNRESOLVED_RELATION_REVIEW_FLAGS.has(flag)
        )
        if (!hasReviewFlag) {
          errors.push(
            `Relation candidate ${candidate.relation_type} with unresolved target identity must include target_not_resolved, weak_identity_match, or identity_review_required.`
          )
        }
        if (candidate.confidence_score > UNRESOLVED_RELATION_MAX_CONFIDENCE) {
          errors.push(
            `Relation candidate ${candidate.relation_type} has unresolved target identity and confidence ${candidate.confidence_score}; unresolved identity candidates must stay at or below ${UNRESOLVED_RELATION_MAX_CONFIDENCE} and go to review.`
          )
        }
      } else if (candidate.conflict_flags.some((flag) => flag === 'target_not_resolved')) {
        warnings.push(
          `Relation candidate ${candidate.relation_type} has target_object_id but still carries target_not_resolved.`
        )
      }
    }

    if (options.tenantId) {
      for (const candidate of result.relation_candidates) {
        if (!candidate.target_object_id) continue
        const target = await this.db
          .selectFrom('object_ref')
          .select(['id'])
          .where('tenant_id', '=', options.tenantId)
          .where('object_type', '=', candidate.target_object_type)
          .where('object_id', '=', candidate.target_object_id)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()

        if (!target) {
          errors.push(
            `Relation candidate ${candidate.relation_type} target ${candidate.target_object_type}:${candidate.target_object_id} does not resolve to an object_ref for this tenant.`
          )
        }
      }
    }

    if (result.confirmed_relationships.length) {
      errors.push(
        'Prompt outputs must not create confirmed object relationships directly; write relation_candidates and promote after review/policy.'
      )
    }

    return {
      ok: errors.length === 0,
      result,
      errors,
      warnings,
    }
  }
}

export const objectIntelligenceValidationService = new ObjectIntelligenceValidationService()
