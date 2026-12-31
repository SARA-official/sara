import { sql, type Kysely } from 'kysely'
import type { PreparedObjectMailboxAccess } from '../prepared-metadata/PreparedObjectReadService'
import type { Database, PreparedVisualEvidencePageStatus } from '../../config/database'

export const SIGNATURE_STATUS_VERIFICATION_SCHEMA = 'sara.signature-status-verification.v1'
export const SIGNATURE_VISUAL_INSPECTION_SCHEMA = 'sara.signature-visual-inspection.v1'

export type SignatureVerificationStatus =
  | 'visibly_signed'
  | 'visibly_stamped'
  | 'unsigned_in_inspected_version'
  | 'not_visually_verified'
  | 'unknown'

export interface SignatureVisualInspectionMetadata {
  schema: typeof SIGNATURE_VISUAL_INSPECTION_SCHEMA
  performed: true
  status: SignatureVerificationStatus
  scope: 'page' | 'document_version'
}

export interface SignaturePreparedVisualPage {
  ref: string
  asset_version_id: string
  page_number: number
  status: PreparedVisualEvidencePageStatus
  source_hash: string
  reason_code: string | null
  metadata: Record<string, unknown>
  invalidated_at: Date | null
}

export interface SignatureStatusPageResult {
  page_ref: string
  asset_version_id: string | null
  page_number: number | null
  prepared_status: PreparedVisualEvidencePageStatus | 'missing'
  verification_status: SignatureVerificationStatus
  inspection_scope: 'page' | 'document_version' | null
  current: boolean
  limitations: string[]
}

export interface SignatureStatusVerificationResult {
  schema: typeof SIGNATURE_STATUS_VERIFICATION_SCHEMA
  status: SignatureVerificationStatus
  requested_page_refs: string[]
  observed_states: SignatureVerificationStatus[]
  pages: SignatureStatusPageResult[]
  coverage: {
    requested_page_count: number
    resolved_page_count: number
    current_page_count: number
    available_page_count: number
    visually_inspected_page_count: number
    document_version_scope_count: number
    asset_version_count: number
    complete: boolean
  }
  limitations: string[]
  policy: {
    exact_typed_refs_only: true
    prepared_metadata_only: true
    raw_bytes_inspected: false
    text_used_for_visual_claim: false
  }
}

interface ParsedVisualPageRef {
  ref: string
  assetVersionId: string
  pageNumber: number
}

export interface SignatureStatusVerificationStore {
  loadPage(input: {
    tenantId: string
    assetVersionId: string
    pageNumber: number
  }): Promise<SignaturePreparedVisualPage | null>
}

const VISUAL_PAGE_REF_PATTERN =
  /^visual_evidence_page:([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):([1-9][0-9]{0,3})$/i
const MAX_VISUAL_PAGE_NUMBER = 2_000

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)]
}

export function parseVisualEvidencePageRef(value: string): ParsedVisualPageRef | null {
  const normalized = value.trim()
  const match = VISUAL_PAGE_REF_PATTERN.exec(normalized)
  if (!match) return null
  const pageNumber = Number(match[2])
  if (!Number.isSafeInteger(pageNumber) || pageNumber > MAX_VISUAL_PAGE_NUMBER) return null
  return {
    ref: normalized,
    assetVersionId: match[1]!.toLowerCase(),
    pageNumber,
  }
}

export function readSignatureVisualInspection(
  metadata: Record<string, unknown>
): SignatureVisualInspectionMetadata | null {
  const inspection = asRecord(metadata.signature_visual_inspection)
  if (
    !inspection ||
    inspection.schema !== SIGNATURE_VISUAL_INSPECTION_SCHEMA ||
    inspection.performed !== true ||
    (inspection.scope !== 'page' && inspection.scope !== 'document_version') ||
    (inspection.status !== 'visibly_signed' &&
      inspection.status !== 'visibly_stamped' &&
      inspection.status !== 'unsigned_in_inspected_version' &&
      inspection.status !== 'not_visually_verified' &&
      inspection.status !== 'unknown')
  ) {
    return null
  }
  return inspection as unknown as SignatureVisualInspectionMetadata
}

async function readSignaturePages(
  db: Kysely<Database>, tenantId: string, requested: ParsedVisualPageRef[],
  mailboxAccess?: PreparedObjectMailboxAccess, userId?: string | null,
) {
  const { assetAccessFilter } = await import('../../db/repositories/emailMessage')
  const access = mailboxAccess ?? await (await import('../prepared-metadata/PreparedObjectReadService'))
    .resolvePreparedObjectMailboxAccess(db, { tenantId, userId, use: 'reading' })
  const rows = await db.selectFrom('prepared_visual_evidence_page as page')
    .innerJoin('asset_versions as version', join => join.onRef('version.id', '=', 'page.asset_version_id')
      .onRef('version.asset_id', '=', 'page.asset_id'))
    .innerJoin('assets as a', join => join.onRef('a.id', '=', 'version.asset_id')
      .onRef('a.tenant_id', '=', 'page.tenant_id'))
    .distinctOn(['page.asset_version_id', 'page.page_number'])
    .select(['page.asset_version_id', 'page.page_number', 'page.status', 'page.source_hash',
      'page.reason_code', 'page.metadata_json', 'page.invalidated_at'])
    .where('page.tenant_id', '=', tenantId)
    .where('version.deleted_at', 'is', null)
    .where('a.deleted_at', 'is', null)
    .where('a.no_ai_usage', '=', false)
    .where(assetAccessFilter('a', access))
    .where(sql<boolean>`(page.asset_version_id, page.page_number) IN (
      ${sql.join(requested.map(ref => sql`(${ref.assetVersionId}::uuid, ${ref.pageNumber}::integer)`))}
    )`)
    .orderBy('page.asset_version_id').orderBy('page.page_number').orderBy('page.prepared_at', 'desc')
    .execute()
  const byPage = new Map(rows.map(row => {
    const ref = `visual_evidence_page:${row.asset_version_id}:${row.page_number}`
    return [ref, { ...row, ref, metadata: row.metadata_json }] as const
  }))
  return requested.map(page => byPage.get(`visual_evidence_page:${page.assetVersionId}:${page.pageNumber}`) ?? null)
}

function classifyPage(
  requested: ParsedVisualPageRef,
  page: SignaturePreparedVisualPage | null
): SignatureStatusPageResult {
  if (!page) {
    return {
      page_ref: requested.ref,
      asset_version_id: null,
      page_number: null,
      prepared_status: 'missing',
      verification_status: 'unknown',
      inspection_scope: null,
      current: false,
      limitations: ['The exact prepared visual-evidence page reference was not found.'],
    }
  }

  const current = page.invalidated_at === null
  if (!current) {
    return {
      page_ref: requested.ref,
      asset_version_id: page.asset_version_id,
      page_number: page.page_number,
      prepared_status: page.status,
      verification_status: 'not_visually_verified',
      inspection_scope: null,
      current: false,
      limitations: ['The prepared visual-evidence page is stale or invalidated.'],
    }
  }

  if (page.status !== 'available') {
    const reason = page.reason_code ? ` (${page.reason_code})` : ''
    return {
      page_ref: requested.ref,
      asset_version_id: page.asset_version_id,
      page_number: page.page_number,
      prepared_status: page.status,
      verification_status: 'not_visually_verified',
      inspection_scope: null,
      current: true,
      limitations: [
        page.status === 'queued'
          ? `Visual evidence is queued and has not been inspected${reason}.`
          : `Visual evidence is not available for inspection${reason}.`,
      ],
    }
  }

  const inspection = readSignatureVisualInspection(page.metadata)
  if (!inspection || inspection.status === 'not_visually_verified') {
    return {
      page_ref: requested.ref,
      asset_version_id: page.asset_version_id,
      page_number: page.page_number,
      prepared_status: page.status,
      verification_status: 'not_visually_verified',
      inspection_scope: inspection?.scope ?? null,
      current: true,
      limitations: [
        'The rendered page is available, but no completed signature visual-inspection metadata supports a claim.',
      ],
    }
  }

  if (
    inspection.status === 'unsigned_in_inspected_version' &&
    inspection.scope !== 'document_version'
  ) {
    return {
      page_ref: requested.ref,
      asset_version_id: page.asset_version_id,
      page_number: page.page_number,
      prepared_status: page.status,
      verification_status: 'unknown',
      inspection_scope: inspection.scope,
      current: true,
      limitations: [
        'A page-scoped inspection cannot establish that the inspected document version is unsigned.',
      ],
    }
  }

  return {
    page_ref: requested.ref,
    asset_version_id: page.asset_version_id,
    page_number: page.page_number,
    prepared_status: page.status,
    verification_status: inspection.status,
    inspection_scope: inspection.scope,
    current: true,
    limitations:
      inspection.status === 'unknown'
        ? ['The completed visual inspection did not establish a signature state.']
        : [],
  }
}

function aggregateStatus(
  pages: SignatureStatusPageResult[],
  coverageComplete: boolean
): SignatureVerificationStatus {
  const states = new Set(pages.map((page) => page.verification_status))
  const hasPositive = states.has('visibly_signed') || states.has('visibly_stamped')
  const hasUnsigned = states.has('unsigned_in_inspected_version')

  if ((hasPositive && hasUnsigned) || states.has('unknown')) return 'unknown'
  if (states.has('visibly_signed')) return 'visibly_signed'
  if (states.has('visibly_stamped')) return 'visibly_stamped'
  if (hasUnsigned) {
    return coverageComplete && states.size === 1 ? 'unsigned_in_inspected_version' : 'unknown'
  }
  return pages.some((page) => page.prepared_status !== 'missing')
    ? 'not_visually_verified'
    : 'unknown'
}

export class SignatureStatusVerificationService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly store?: SignatureStatusVerificationStore,
  ) {}

  async verify(input: {
    tenantId: string
    mailboxAccess?: PreparedObjectMailboxAccess
    userId?: string | null
    visualPageRefs: string[]
  }): Promise<SignatureStatusVerificationResult> {
    const requestedRefs = unique(input.visualPageRefs.map((ref) => ref.trim()).filter(Boolean))
    if (requestedRefs.length === 0 || requestedRefs.length > 50) {
      throw new Error('Provide between 1 and 50 exact visual-evidence page references.')
    }
    const parsed = requestedRefs.map(parseVisualEvidencePageRef)
    if (parsed.some((ref) => ref === null)) {
      throw new Error(
        'Every reference must use visual_evidence_page:<asset-version-uuid>:<page-number>.'
      )
    }

    const requested = parsed as ParsedVisualPageRef[]
    const store = this.store
    const preparedPages = store
      ? await Promise.all(requested.map(ref => store.loadPage({
          tenantId: input.tenantId, assetVersionId: ref.assetVersionId, pageNumber: ref.pageNumber,
        })))
      : await readSignaturePages(this.db, input.tenantId, requested, input.mailboxAccess, input.userId)
    const pages = requested.map((ref, index) => classifyPage(ref, preparedPages[index] ?? null))
    const resolved = pages.filter((page) => page.prepared_status !== 'missing')
    const current = resolved.filter((page) => page.current)
    const available = current.filter((page) => page.prepared_status === 'available')
    const inspected = available.filter(
      (page) =>
        page.inspection_scope !== null && page.verification_status !== 'not_visually_verified'
    )
    const coverageComplete =
      resolved.length === requested.length &&
      current.length === requested.length &&
      available.length === requested.length &&
      inspected.length === requested.length
    const status = aggregateStatus(pages, coverageComplete)
    const limitations = unique([
      ...pages.flatMap((page) => page.limitations),
      ...(coverageComplete
        ? []
        : ['Visual verification coverage is incomplete for one or more requested pages.']),
      ...(status === 'unknown' &&
      pages.some((page) => page.verification_status === 'unsigned_in_inspected_version') &&
      pages.some(
        (page) =>
          page.verification_status === 'visibly_signed' ||
          page.verification_status === 'visibly_stamped'
      )
        ? ['Prepared visual inspections contain conflicting signature states.']
        : []),
    ])

    return {
      schema: SIGNATURE_STATUS_VERIFICATION_SCHEMA,
      status,
      requested_page_refs: requestedRefs,
      observed_states: unique(pages.map((page) => page.verification_status)),
      pages,
      coverage: {
        requested_page_count: requested.length,
        resolved_page_count: resolved.length,
        current_page_count: current.length,
        available_page_count: available.length,
        visually_inspected_page_count: inspected.length,
        document_version_scope_count: inspected.filter(
          (page) => page.inspection_scope === 'document_version'
        ).length,
        asset_version_count: new Set(
          resolved.map((page) => page.asset_version_id).filter((value): value is string => !!value)
        ).size,
        complete: coverageComplete,
      },
      limitations,
      policy: {
        exact_typed_refs_only: true,
        prepared_metadata_only: true,
        raw_bytes_inspected: false,
        text_used_for_visual_claim: false,
      },
    }
  }
}
