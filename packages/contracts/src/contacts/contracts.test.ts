import { describe, expect, it } from 'vitest'
import {
  CONTACTS_V2_SCHEMA_VERSION,
  ContactsV2CountSchema,
  ContactsV2DetailsResponseSchema,
  ContactsV2FacetQuerySchema,
  ContactsV2ListQuerySchema,
  ContactsV2ListOverviewResponseSchema,
  ContactsV2ListResponseSchema,
  ContactsV2PageInfoSchema,
  ContactsV2PatchSchema,
  ContactsV2WaitingSchema,
  ContactsChannelSourceSchema,
  contactsV2ResponseJsonSchema,
} from '../index'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const now = '2026-09-17T10:00:00Z'
const metadata = {
  schema_version: CONTACTS_V2_SCHEMA_VERSION,
  request_id: 'req-1',
  scope: {
    tenant_id: id(1),
    workspace_id: null,
    principal_id: id(2),
    perspective: 'personal',
    account_ids: [],
    permission_revision: 'r1',
    applied_filters: {},
  },
  availability: { state: 'ready', reason_code: null, binding_wave: null },
  coverage: { quality: 'complete', reason_codes: [], sources: [], from: null, to: null },
  freshness: {
    state: 'current',
    generated_at: now,
    source_watermark: now,
    projection_version: '1',
  },
  server_now: now,
} as const
const waitingUnknown = {
  quality: 'unknown',
  value: null,
  counts: null,
  reason_code: 'source_unavailable',
} as const
const listItem = {
  id: id(3),
  record_kind: 'contact',
  display_name: 'Ada Lovelace',
  initials: 'AL',
  primary_channel: null,
  company_name: null,
  label_ids: [],
  waiting: waitingUnknown,
  updated_at: now,
  record_version: 1,
} as const

describe('Contacts v2 wire contracts', () => {
  it('keeps native source identities intact and requires one source identity for generic records', () => {
    const shared = {
      id: id(10),
      source_account_id: id(11),
      source_object_id: 'deal-12',
      source_provider: 'pipedrive',
      sync_state: 'synced',
      last_read_at: now,
      error: null,
      name_quality: 'unknown',
    }
    expect(ContactsChannelSourceSchema.safeParse({
      ...shared,
      external_contact_id: id(12),
    }).success).toBe(true)
    expect(ContactsChannelSourceSchema.safeParse({
      ...shared,
      external_contact_id: null,
      uconnector_record_id: id(13),
    }).success).toBe(true)
    expect(ContactsChannelSourceSchema.safeParse({
      ...shared,
      external_contact_id: id(12),
      uconnector_record_id: id(13),
    }).success).toBe(false)
    expect(ContactsChannelSourceSchema.safeParse({
      ...shared,
      external_contact_id: null,
    }).success).toBe(false)
  })

  it('W00-A1-T01 validates a genuine empty list separately from an unavailable read', () => {
    const empty = {
      ...metadata,
      data: {
        items: [],
        page_info: {
          mode: 'page',
          page: 1,
          page_size: 25,
          dataset_revision: 'd1',
          has_more: false,
          next_cursor: null,
          full_view_href: null,
        },
        count: { value: 0, relation: 'exact' },
        applied_filters: {},
        adjustments: [],
      },
    }
    expect(ContactsV2ListResponseSchema.safeParse(empty).success).toBe(true)
    expect(ContactsV2ListResponseSchema.safeParse({ ...metadata, data: null }).success).toBe(false)
    expect(
      ContactsV2ListResponseSchema.safeParse({
        ...metadata,
        availability: { state: 'implementing', reason_code: 'not_wired', binding_wave: 'W03' },
        coverage: { ...metadata.coverage, quality: 'unknown' },
        data: null,
      }).success
    ).toBe(true)
    expect(ContactsV2CountSchema.safeParse({ value: 0, relation: 'unknown' }).success).toBe(false)
  })

  it('W00-A1-T01 validates a detail fixture without allowing a candidate to pose as a contact', () => {
    const detail = {
      id: id(3),
      record_kind: 'contact',
      record_version: 1,
      first_name: 'Ada',
      last_name: 'Lovelace',
      display_name: 'Ada Lovelace',
      title_before: null,
      title_after: null,
      nickname: null,
      notes: null,
      preferred_language: 'en',
      formality: 'unknown',
      channels: [],
      labels: [],
      tags: {},
      relationship_summaries: [],
      waiting: waitingUnknown,
      lifecycle: { state: 'active', deleted_at: null, deleted_by: null, purge_at: null },
      capability: {
        read: true,
        write: true,
        manage: false,
        reason_code: null,
        binding_state: 'ready',
        action_types: ['patch'],
      },
      created_at: now,
      updated_at: now,
    }
    expect(ContactsV2DetailsResponseSchema.safeParse({ ...metadata, data: detail }).success).toBe(
      true
    )
    expect(
      ContactsV2DetailsResponseSchema.safeParse({
        ...metadata,
        data: { ...detail, record_kind: 'unmatched_address' },
      }).success
    ).toBe(false)
  })

  it('W00-A1-T02 rejects client tenant authority and preserves unknown waiting', () => {
    expect(ContactsV2ListQuerySchema.safeParse({ tenant_id: id(9) }).success).toBe(false)
    expect(
      ContactsV2PatchSchema.safeParse({
        request_id: 'r',
        idempotency_key: 'k',
        expected_version: 1,
        tenant_id: id(9),
        changes: { notes: 'x' },
      }).success
    ).toBe(false)
    expect(ContactsV2WaitingSchema.safeParse(waitingUnknown).success).toBe(true)
    const measuredUnknown = {
      ...waitingUnknown,
      counts: { us: 1, them: 1, none: 0, unknown: 0 },
    }
    expect(ContactsV2WaitingSchema.safeParse(measuredUnknown).success).toBe(true)
    expect(ContactsV2WaitingSchema.safeParse({ ...measuredUnknown, value: 'none' }).success).toBe(
      false
    )
    expect(
      ContactsV2WaitingSchema.safeParse({
        ...measuredUnknown,
        counts: { ...measuredUnknown.counts, us: -1 },
      }).success
    ).toBe(false)
  })

  it('W03-follow-up accepts only the canonical server-owned grouping values', () => {
    for (const group of ['none', 'alphabetical', 'activity_age', 'company'] as const) {
      expect(ContactsV2ListQuerySchema.parse({ group }).group).toBe(group)
    }
    expect(ContactsV2ListQuerySchema.parse({}).group).toBe('none')
    expect(ContactsV2ListQuerySchema.safeParse({ group: 'arbitrary_sql' }).success).toBe(false)
    expect(ContactsV2FacetQuerySchema.parse({ facet: 'company' })).toMatchObject({
      facet: 'company',
      page: 1,
      page_size: 25,
    })
  })

  it('requires truthful continuation and exposes fields to Fastify JSON serialization', () => {
    expect(
      ContactsV2PageInfoSchema.safeParse({
        mode: 'page',
        page: 1,
        page_size: 25,
        dataset_revision: 'd1',
        has_more: true,
        next_cursor: null,
        full_view_href: null,
      }).success
    ).toBe(false)
    const response = {
      ...metadata,
      coverage: { ...metadata.coverage, quality: 'partial' },
      data: {
        items: [listItem],
        page_info: {
          mode: 'page',
          page: 1,
          page_size: 25,
          dataset_revision: 'd1',
          has_more: true,
          next_cursor: 'signed',
          full_view_href: null,
        },
        count: { value: 2, relation: 'exact' },
        applied_filters: {},
        adjustments: [],
      },
    }
    expect(ContactsV2ListResponseSchema.safeParse(response).success).toBe(true)
    expect(
      ContactsV2ListOverviewResponseSchema.safeParse({
        ...response,
        facets: { rail: [], groups: [] },
        groups: [
          { key: 'A', label: 'A', item_ids: [id(3)], count: { value: 1, relation: 'exact' } },
        ],
      }).success
    ).toBe(true)
    const json = contactsV2ResponseJsonSchema(ContactsV2ListResponseSchema)
    expect(json).toHaveProperty('properties.data')
    expect(JSON.stringify(json)).toContain('waiting')
    expect(JSON.stringify(json)).toContain('coverage')
    expect(JSON.stringify(json)).toContain('next_cursor')
  })
})
