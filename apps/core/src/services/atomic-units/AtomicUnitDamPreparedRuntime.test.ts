import { describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { SIGNATURE_VISUAL_INSPECTION_SCHEMA } from '../evidence/SignatureStatusVerificationService'
import { mapCurrentDamVisualEvidence } from './AtomicUnitDamPreparedRuntime'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const VERSION_ID = 'asset-version-7'
const PAGE_ID = 'prepared-page-1'
const SOURCE_HASH = 'a'.repeat(64)

const versionObject = {
  tenant_id: TENANT_ID,
  object_type: 'asset_version' as const,
  object_id: VERSION_ID,
}

const versionSource = {
  source_hash: SOURCE_HASH,
  source_version: 7,
  updated_at: new Date('2026-07-12T10:00:00.000Z'),
  visibility_scope: 'tenant',
  privacy_flags: {},
  source_kind: 'system_created' as const,
}

const visualPage = {
  id: PAGE_ID,
  tenant_id: TENANT_ID,
  asset_id: 'asset-1',
  asset_version_id: VERSION_ID,
  page_number: 2,
  render_profile_version: 'visual-evidence.page.v1',
  status: 'available',
  derivative_id: null,
  source_hash: SOURCE_HASH,
  reason_code: null,
  metadata_json: {
    signature_visual_inspection: {
      schema: SIGNATURE_VISUAL_INSPECTION_SCHEMA,
      performed: true,
      status: 'visibly_signed',
      scope: 'page',
    },
  },
  prepared_at: new Date('2026-07-12T10:00:00.000Z'),
  invalidated_at: null,
  created_at: new Date('2026-07-12T10:00:00.000Z'),
  updated_at: new Date('2026-07-12T10:00:00.000Z'),
} satisfies Database['prepared_visual_evidence_page']

describe('AtomicUnitDamPreparedRuntime visual evidence mapping', () => {
  it('uses the exact physical prepared_document_page ref for current inspected visual evidence', () => {
    const evidence = mapCurrentDamVisualEvidence({
      tenantId: TENANT_ID,
      versionObject,
      versionSource,
      visualRows: [visualPage],
      physicalPageObjectIds: new Set([PAGE_ID]),
    })

    expect(evidence).toMatchObject([
      {
        asset_version_id: VERSION_ID,
        page_number: 2,
        visual_inspection_complete: true,
        visual_claim_allowed: true,
        evidence_ref: {
          role: 'visual_confirmation',
          source_version: '7',
          source_hash: SOURCE_HASH,
          locator: {
            type: 'document_page',
            page_ref: {
              tenant_id: TENANT_ID,
              object_type: 'prepared_document_page',
              object_id: PAGE_ID,
            },
          },
        },
      },
    ])
  })

  it('exposes no visual evidence when the physical prepared_document_page ref is absent', () => {
    expect(
      mapCurrentDamVisualEvidence({
        tenantId: TENANT_ID,
        versionObject,
        versionSource,
        visualRows: [visualPage],
        physicalPageObjectIds: new Set(),
      })
    ).toEqual([])
  })
})
