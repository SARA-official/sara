import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { createTestDb } from '../../tests/heartbeat/test-fixtures'
import { ObjectIntelligenceValidationService } from './ObjectIntelligenceValidationService'

let db: Kysely<Database>
let service: ObjectIntelligenceValidationService

beforeAll(async () => {
  db = createTestDb()
  service = new ObjectIntelligenceValidationService(db)

  await db
    .insertInto('object_field_definition')
    .values({
      field_key: 'object.title',
      label: 'Title',
      description: 'Canonical object title.',
      value_type: 'string',
      field_group: 'object',
      applies_to_object_types: sql`ARRAY[]::TEXT[]` as any,
      applies_to_schema_profiles: sql`ARRAY[]::TEXT[]` as any,
      aliases: sql`ARRAY[]::TEXT[]` as any,
      examples: sql`'[]'::jsonb` as any,
      is_core: true,
      is_sensitive: false,
      is_searchable: true,
      is_agent_visible: true,
    } as any)
    .onConflict((oc) => oc.column('field_key').doNothing())
    .execute()

  await db
    .insertInto('relationship_type_definition')
    .values({
      relationship_type: 'linked_to',
      label: 'Linked to',
      inverse_relationship_type: 'linked_to',
      allowed_source_types: sql`ARRAY[]::TEXT[]` as any,
      allowed_target_types: sql`ARRAY[]::TEXT[]` as any,
      description: 'Explicit linked object relationship.',
      auto_confirm_policy: 'deterministic_only',
      is_active: true,
    } as any)
    .onConflict((oc) => oc.column('relationship_type').doNothing())
    .execute()
})

afterAll(async () => {
  await db?.destroy()
})

describe('ObjectIntelligenceValidationService', () => {
  it('accepts registry-backed object_intelligence_result.v1 candidates', async () => {
    const result = await service.validateResult({
      schema_version: 'object_intelligence_result.v1',
      object_type: 'task',
      fields: [
        {
          field_key: 'object.title',
          value: { text: 'Follow up' },
          confidence_score: 95,
          evidence_refs: [{ source: 'fixture' }],
          verified_snippet_keys: [],
        },
      ],
      verified_snippets: [
        {
          snippet_key: 'task.title',
          snippet_text: 'Follow up',
          supports_field_keys: ['object.title'],
          locator: { source: 'fixture' },
          confidence_score: 95,
        },
      ],
      relation_candidates: [
        {
          relation_type: 'linked_to',
          target_object_type: 'note',
          target_label: 'Planning note',
          confidence_score: 70,
          evidence_refs: [{ source: 'fixture' }],
          conflict_flags: ['target_not_resolved'],
        },
      ],
      confirmed_relationships: [],
      warnings: [],
      needs_prompt_2: false,
    })

    expect(result.ok).toBe(true)
    expect(result.errors).toEqual([])
  })

  it('blocks raw source duplication and direct confirmed relationship writes', async () => {
    const result = await service.validateResult({
      schema_version: 'object_intelligence_result.v1',
      object_type: 'email_message',
      fields: [
        {
          field_key: 'object.title',
          value: { json: { body_text: 'raw body' } },
          confidence_score: 80,
          evidence_refs: [],
          verified_snippet_keys: [],
        },
      ],
      verified_snippets: [],
      relation_candidates: [],
      confirmed_relationships: [
        {
          relationship_type: 'linked_to',
          target_object_ref_id: '11111111-1111-4111-8111-111111111111',
          confidence_score: 55,
          evidence_refs: [],
        },
      ],
      warnings: [],
      needs_prompt_2: false,
    })

    expect(result.ok).toBe(false)
    expect(result.errors.join('\n')).toContain('Raw source-like fields are not allowed')
    expect(result.errors.join('\n')).toContain('must not create confirmed object relationships')
  })

  it('rejects prompt-derived fields and unresolved relation candidates that bypass review rules', async () => {
    const result = await service.validateResult({
      schema_version: 'object_intelligence_result.v1',
      object_type: 'task',
      fields: [
        {
          field_key: 'object.title',
          value: { text: 'Follow up' },
          confidence_score: 92,
          evidence_refs: [],
          verified_snippet_keys: [],
        },
        {
          field_key: 'made_up.priority',
          value: { text: 'high' },
          confidence_score: 90,
          evidence_refs: [{ source: 'fixture' }],
          verified_snippet_keys: [],
        },
      ],
      verified_snippets: [],
      relation_candidates: [
        {
          relation_type: 'linked_to',
          target_object_type: 'contact',
          target_label: 'Pat Example',
          confidence_score: 95,
          evidence_refs: [{ source: 'fixture' }],
          conflict_flags: [],
        },
      ],
      confirmed_relationships: [],
      warnings: [],
      needs_prompt_2: false,
    })

    expect(result.ok).toBe(false)
    expect(result.errors.join('\n')).toContain('Field object.title must include evidence_refs')
    expect(result.errors.join('\n')).toContain('Unknown object field key: made_up.priority')
    expect(result.errors.join('\n')).toContain('unresolved target identity must include')
    expect(result.errors.join('\n')).toContain('must stay at or below 79')
  })

  it('rejects target_object_id relation candidates that do not resolve for the tenant', async () => {
    const result = await service.validateResult(
      {
        schema_version: 'object_intelligence_result.v1',
        object_type: 'task',
        fields: [],
        verified_snippets: [],
        relation_candidates: [
          {
            relation_type: 'linked_to',
            target_object_type: 'note',
            target_object_id: '22222222-2222-4222-8222-222222222222',
            target_label: null,
            confidence_score: 88,
            evidence_refs: [{ source: 'fixture' }],
            conflict_flags: [],
          },
        ],
        confirmed_relationships: [],
        warnings: [],
        needs_prompt_2: false,
      },
      { tenantId: '11111111-1111-4111-8111-111111111111' }
    )

    expect(result.ok).toBe(false)
    expect(result.errors.join('\n')).toContain('does not resolve to an object_ref')
  })
})
