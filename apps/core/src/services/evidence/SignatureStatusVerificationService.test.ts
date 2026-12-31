import { describe, expect, it, vi } from 'vitest'
import {
  SIGNATURE_VISUAL_INSPECTION_SCHEMA,
  SignatureStatusVerificationService,
  parseVisualEvidencePageRef,
  type SignaturePreparedVisualPage,
  type SignatureStatusVerificationStore,
  type SignatureVerificationStatus,
} from './SignatureStatusVerificationService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const versionId = '22222222-2222-4222-8222-222222222222'
const secondVersionId = '33333333-3333-4333-8333-333333333333'

function ref(assetVersionId = versionId, page = 1) {
  return `visual_evidence_page:${assetVersionId}:${page}`
}

function page(
  input: {
    assetVersionId?: string
    pageNumber?: number
    preparedStatus?: SignaturePreparedVisualPage['status']
    verificationStatus?: SignatureVerificationStatus
    scope?: 'page' | 'document_version'
    invalidated?: boolean
  } = {}
): SignaturePreparedVisualPage {
  const assetVersionId = input.assetVersionId ?? versionId
  const pageNumber = input.pageNumber ?? 1
  return {
    ref: ref(assetVersionId, pageNumber),
    asset_version_id: assetVersionId,
    page_number: pageNumber,
    status: input.preparedStatus ?? 'available',
    source_hash: 'sha256:fixture',
    reason_code: null,
    invalidated_at: input.invalidated ? new Date() : null,
    metadata: input.verificationStatus
      ? {
          signature_visual_inspection: {
            schema: SIGNATURE_VISUAL_INSPECTION_SCHEMA,
            performed: true,
            status: input.verificationStatus,
            scope: input.scope ?? 'page',
          },
        }
      : {
          readiness_only: true,
          visual_inspection_performed: false,
          signature_claim_allowed: false,
        },
  }
}

function serviceWith(pages: SignaturePreparedVisualPage[]) {
  const byKey = new Map(pages.map((item) => [`${item.asset_version_id}:${item.page_number}`, item]))
  const loadPage = vi.fn(async (input: { assetVersionId: string; pageNumber: number }) => {
    return byKey.get(`${input.assetVersionId}:${input.pageNumber}`) ?? null
  })
  const store: SignatureStatusVerificationStore = { loadPage }
  return { service: new SignatureStatusVerificationService({} as any, store), loadPage }
}

describe('SignatureStatusVerificationService', () => {
  it('accepts only exact visual-evidence page references', async () => {
    expect(parseVisualEvidencePageRef(ref())).toMatchObject({
      assetVersionId: versionId,
      pageNumber: 1,
    })
    expect(parseVisualEvidencePageRef(`asset_version:${versionId}`)).toBeNull()
    expect(parseVisualEvidencePageRef(`visual_evidence_page:${versionId}:0`)).toBeNull()

    const { service } = serviceWith([])
    await expect(
      service.verify({ tenantId, visualPageRefs: [`asset_version:${versionId}`] })
    ).rejects.toThrow('Every reference must use visual_evidence_page')
  })

  it('reports a visible signature only from explicit completed inspection metadata', async () => {
    const { service } = serviceWith([page({ verificationStatus: 'visibly_signed' })])
    const result = await service.verify({ tenantId, visualPageRefs: [ref()] })

    expect(result.status).toBe('visibly_signed')
    expect(result.coverage).toMatchObject({ complete: true, visually_inspected_page_count: 1 })
    expect(result.policy).toEqual({
      exact_typed_refs_only: true,
      prepared_metadata_only: true,
      raw_bytes_inspected: false,
      text_used_for_visual_claim: false,
    })
  })

  it('abstains when a selected page is queued or only readiness metadata exists', async () => {
    const queued = page({ pageNumber: 1, preparedStatus: 'queued' })
    const readinessOnly = page({ pageNumber: 2 })
    const { service } = serviceWith([queued, readinessOnly])
    const result = await service.verify({
      tenantId,
      visualPageRefs: [ref(versionId, 1), ref(versionId, 2)],
    })

    expect(result.status).toBe('not_visually_verified')
    expect(result.coverage).toMatchObject({ complete: false, visually_inspected_page_count: 0 })
    expect(result.limitations.join(' ')).toContain('queued')
    expect(result.limitations.join(' ')).toContain('no completed signature visual-inspection')
  })

  it('does not promote page-scoped empty signature evidence to unsigned document state', async () => {
    const { service } = serviceWith([
      page({ verificationStatus: 'unsigned_in_inspected_version', scope: 'page' }),
    ])
    const result = await service.verify({ tenantId, visualPageRefs: [ref()] })

    expect(result.status).toBe('unknown')
    expect(result.pages[0]).toMatchObject({
      verification_status: 'unknown',
      inspection_scope: 'page',
    })
  })

  it('requires complete current document-version inspection before reporting unsigned', async () => {
    const { service } = serviceWith([
      page({
        verificationStatus: 'unsigned_in_inspected_version',
        scope: 'document_version',
      }),
    ])
    const complete = await service.verify({ tenantId, visualPageRefs: [ref()] })
    const incomplete = await service.verify({
      tenantId,
      visualPageRefs: [ref(), ref(secondVersionId, 1)],
    })

    expect(complete.status).toBe('unsigned_in_inspected_version')
    expect(complete.coverage.complete).toBe(true)
    expect(incomplete.status).toBe('unknown')
    expect(incomplete.coverage.complete).toBe(false)
  })

  it('returns unknown for conflicting signed and unsigned prepared inspection states', async () => {
    const { service } = serviceWith([
      page({ pageNumber: 1, verificationStatus: 'visibly_signed' }),
      page({
        pageNumber: 2,
        verificationStatus: 'unsigned_in_inspected_version',
        scope: 'document_version',
      }),
    ])
    const result = await service.verify({
      tenantId,
      visualPageRefs: [ref(versionId, 1), ref(versionId, 2)],
    })

    expect(result.status).toBe('unknown')
    expect(result.limitations).toContain(
      'Prepared visual inspections contain conflicting signature states.'
    )
  })

  it('treats missing and invalidated prepared pages as non-proof', async () => {
    const { service } = serviceWith([
      page({ verificationStatus: 'visibly_signed', invalidated: true }),
    ])
    const result = await service.verify({
      tenantId,
      visualPageRefs: [ref(), ref(secondVersionId, 1)],
    })

    expect(result.status).toBe('unknown')
    expect(result.coverage).toMatchObject({ resolved_page_count: 1, current_page_count: 0 })
    expect(result.pages.map((item) => item.prepared_status)).toEqual(['available', 'missing'])
  })
})
