import { describe, expect, it } from 'vitest'
import {
  AtomicEvidenceRefV1Schema,
  AtomicEvidenceProvenanceSchema,
  BoundedConditionExpressionSchema,
  IntervalValueSchema,
  ObjectRefSchema,
  REGISTERED_OBJECT_TYPES,
  TypedQualifierSetSchema,
  TypedValueSchema,
} from './AtomicUnitTypes'

const tenantId = '11111111-1111-4111-8111-111111111111'

describe('Atomic Unit wire contracts', () => {
  it('requires the object type for record provenance without introducing an object identity', () => {
    const record = { source: 'record', form: 'summarized', origin: 'chat' }
    expect(AtomicEvidenceProvenanceSchema.safeParse(record).success).toBe(false)
    expect(AtomicEvidenceProvenanceSchema.parse({ ...record, object_type: 'calendar_event' }))
      .toEqual({ ...record, object_type: 'calendar_event' })
    expect(AtomicEvidenceProvenanceSchema.safeParse({ ...record, object_type: 'not_an_object_type' }).success).toBe(false)
    expect(AtomicEvidenceProvenanceSchema.safeParse({ ...record, object_type: 'task', object_id: 'private-id' }).success).toBe(false)
  })

  it('registers email attachments as canonical source objects', () => {
    expect(REGISTERED_OBJECT_TYPES).toContain('email_attachment')
    expect(
      ObjectRefSchema.parse({
        tenant_id: tenantId,
        object_type: 'email_attachment',
        object_id: 'attachment-1',
      })
    ).toMatchObject({ object_type: 'email_attachment' })
  })

  it('registers Wiki revisions as canonical source objects', () => {
    expect(REGISTERED_OBJECT_TYPES).toContain('object_wiki_revision')
    expect(
      ObjectRefSchema.parse({
        tenant_id: tenantId,
        object_type: 'object_wiki_revision',
        object_id: '11111111-1111-4111-8111-111111111112',
      })
    ).toMatchObject({ object_type: 'object_wiki_revision' })
  })

  it('rejects unknown reference and structured fields', () => {
    expect(
      ObjectRefSchema.safeParse({
        tenant_id: tenantId,
        object_type: 'provider_fixture',
        object_id: '1',
      }).success
    ).toBe(false)
    expect(
      TypedValueSchema.safeParse({
        type: 'structured',
        schema_id: 'decision.v1',
        fields: { summary: 'Proceed', model_verdict: true },
      }).success
    ).toBe(false)
    expect(
      TypedQualifierSetSchema.safeParse({
        schema_id: 'empty.v1',
        schema_version: 1,
        fields: { invented: 'field' },
      }).success
    ).toBe(false)
  })

  it('validates interval bounds deterministically', () => {
    expect(
      IntervalValueSchema.safeParse({
        type: 'interval',
        lower: { type: 'date', value: '2026-08-01' },
        upper: { type: 'date', value: '2026-09-01' },
        lower_inclusive: true,
        upper_inclusive: false,
      }).success
    ).toBe(true)
    expect(
      IntervalValueSchema.safeParse({
        type: 'interval',
        lower: { type: 'number', value: 10 },
        upper: { type: 'number', value: 2 },
        lower_inclusive: true,
        upper_inclusive: true,
      }).success
    ).toBe(false)
  })

  it('enforces condition depth and leaf bounds', () => {
    const predicate = {
      type: 'predicate',
      label_or_event: 'object.status',
      comparator: 'eq',
      operand: { type: 'enum', value: 'approved' },
    }
    expect(
      BoundedConditionExpressionSchema.safeParse({
        type: 'not',
        condition: { type: 'not', condition: { type: 'not', condition: predicate } },
      }).success
    ).toBe(false)
    expect(
      BoundedConditionExpressionSchema.safeParse({
        type: 'all_of',
        conditions: Array.from({ length: 8 }, () => predicate),
      }).success
    ).toBe(true)
  })

  it('requires a page locator for visual evidence', () => {
    expect(
      AtomicEvidenceRefV1Schema.safeParse({
        object: { tenant_id: tenantId, object_type: 'asset_version', object_id: 'version-1' },
        locator: { type: 'whole_object' },
        role: 'visual_confirmation',
        visibility_scope: 'scope',
        sensitivity: 'normal',
        trust_tier: 'tenant_internal',
        allowed_use: ['candidate_generation'],
      }).success
    ).toBe(false)
  })
})

it('registers versioned email speaker segments without relaxing unknown object types',()=>{
  expect(REGISTERED_OBJECT_TYPES).toContain('email_message_segment')
  expect(ObjectRefSchema.parse({tenant_id:tenantId,object_type:'email_message_segment',object_id:'synthetic-segment'})).toMatchObject({object_type:'email_message_segment'})
  expect(ObjectRefSchema.safeParse({tenant_id:tenantId,object_type:'email_unknown_segment',object_id:'synthetic'}).success).toBe(false)
})
