import { describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { OperationError } from '../utils/errors'
import {
  CompanySetupService,
  type CompanySetupFinding,
  type CompanySetupSourceRef,
} from './CompanySetupService'

type StructuredProfileInternals = {
  validateFinding(finding: CompanySetupFinding): void
  requiresProfileReview(error: unknown): boolean
  toProfileFinding(
    finding: Extract<CompanySetupFinding, { field: 'address' | 'phone' | 'logo' }>,
    source: CompanySetupSourceRef
  ): unknown
  parseSuggestionPayload(value: unknown): unknown
  uploadSetupLogo(
    tenantId: string,
    companyId: string,
    creatorUserId: string,
    sourceUrl: string
  ): Promise<string>
  applyReviewedStructuredProfile(
    trx: unknown,
    tenantId: string,
    companyId: string,
    payload: unknown,
    confidenceScore: number
  ): Promise<unknown>
}

const internals = CompanySetupService.prototype as unknown as StructuredProfileInternals
const webSource = { kind: 'web', url: 'https://example.test/logo.png' } as const

describe('CompanySetupService structured profile findings', () => {
  it('keeps the canonical stale fingerprint and authorized source in an address finding', () => {
    const finding = {
      field: 'address',
      proposedValue: {
        line_1: 'Example Street 1',
        postal_code: '1010',
        locality: 'Vienna',
        country_code: 'AT',
      },
      observedCurrentFingerprint: 'address-fingerprint',
      confidenceScore: 0.9,
      source: webSource,
    } satisfies CompanySetupFinding

    expect(internals.toProfileFinding(finding, webSource)).toEqual({
      field: 'address',
      proposed_value: finding.proposedValue,
      observed_current_fingerprint: 'address-fingerprint',
      confidence_score: 0.9,
      source: webSource,
    })
  })

  it('rejects a logo URL that differs from its authorized web source', () => {
    const finding = {
      field: 'logo',
      proposedValue: { sourceUrl: 'https://other.example/logo.png' },
      observedCurrentAssetId: null,
      confidenceScore: 0.8,
      source: webSource,
    } satisfies CompanySetupFinding

    expect(() => internals.validateFinding(finding)).toThrowError(
      expect.objectContaining({ code: 'VALIDATION_ERROR', statusCode: 400 })
    )
  })

  it('routes only populated or not-yet-uploaded profile findings to review', () => {
    expect(
      internals.requiresProfileReview(
        new OperationError('not empty', 'COMPANY_PROFILE_NOT_EMPTY', 409)
      )
    ).toBe(true)
    expect(
      internals.requiresProfileReview(
        new OperationError('upload first', 'COMPANY_PROFILE_LOGO_NOT_READY', 409)
      )
    ).toBe(true)
    expect(
      internals.requiresProfileReview(new OperationError('stale', 'COMPANY_PROFILE_STALE', 409))
    ).toBe(false)
  })

  it('enables replacement only for the authenticated human review path and preserves stale errors', async () => {
    const stale = new OperationError('stale', 'COMPANY_PROFILE_STALE', 409)
    const applySetupFindingWithinTransaction = vi.fn(async () => {
      throw stale
    })
    const payload = {
      schema: 'company_field_suggestion.v1',
      field: 'phone',
      current_fingerprint: 'old-fingerprint',
      current_display: '+43 1 234',
      proposed_value: { value: '+43 1 999' },
      source: webSource,
      lookback_start: null,
      setup_task_id: crypto.randomUUID(),
    }

    await expect(
      internals.applyReviewedStructuredProfile.call(
        { profiles: { applySetupFindingWithinTransaction } },
        {} as never,
        'tenant-1',
        'company-1',
        payload,
        0.8
      )
    ).rejects.toBe(stale)
    expect(applySetupFindingWithinTransaction).toHaveBeenCalledWith(
      {},
      'tenant-1',
      'company-1',
      expect.objectContaining({
        field: 'phone',
        observed_current_fingerprint: 'old-fingerprint',
      }),
      { allowReviewedReplacement: true }
    )
  })

  it('rejects malformed structured review payloads before a profile mutation', () => {
    expect(() =>
      internals.parseSuggestionPayload({
        schema: 'company_field_suggestion.v1',
        field: 'phone',
        current_fingerprint: 'old',
        proposed_value: { value: 123 },
        source: webSource,
        lookback_start: null,
        setup_task_id: crypto.randomUUID(),
      })
    ).toThrowError(expect.objectContaining({ code: 'CONFLICT', statusCode: 409 }))
  })

  it('uses the immutable task creator context and canonical asset lifecycle for a logo', async () => {
    const imageBytes = await sharp({
      create: { width: 1, height: 1, channels: 4, background: '#336699ff' },
    })
      .png()
      .toBuffer()
    const readBinaryImage = vi.fn(async () => ({
      status: 'ok' as const,
      url: webSource.url,
      final_url: webSource.url,
      content_type: 'image/png' as const,
      bytes: imageBytes,
      metadata: {
        fetched_at: new Date().toISOString(),
        content_length_bytes: imageBytes.length,
        caller: { tenant_id: 'tenant-1', user_id: 'user-1' },
      },
    }))
    const initUpload = vi.fn(async () => ({
      asset_id: 'asset-1',
      asset_version_id: 'version-1',
      version_number: 1,
      bucket: 'assets',
      storage_path: 'asset-1/1/company.webp',
      signed_upload_url: 'https://storage.example.test/upload',
      max_size_bytes: 12 * 1024 * 1024,
      resumable_recommended: false,
    }))
    const finalizeUpload = vi.fn(async () => ({}))
    const uploadFetch = vi.fn(async () => new Response(null, { status: 200 }))
    const receiver = {
      webReader: { readBinaryImage },
      assets: { initUpload, finalizeUpload },
      uploadFetch,
    }

    await expect(
      internals.uploadSetupLogo.call(
        receiver,
        'tenant-1',
        'company-1',
        'user-1',
        webSource.url
      )
    ).resolves.toBe('asset-1')
    expect(readBinaryImage).toHaveBeenCalledWith(
      { url: webSource.url, max_bytes: 12 * 1024 * 1024 },
      { tenantId: 'tenant-1', userId: 'user-1' }
    )
    expect(initUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: 'tenant-1',
        owner_id: 'user-1',
        mime: 'image/webp',
        entity_links: [{ entity_type: 'company', entity_id: 'company-1' }],
      })
    )
    expect(finalizeUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: 'tenant-1',
        actor_id: 'user-1',
        asset_id: 'asset-1',
        detected_mime: 'image/webp',
      })
    )
  })

  it('fails closed before asset creation when the bounded logo reader denies the source', async () => {
    const initUpload = vi.fn()
    const receiver = {
      webReader: {
        readBinaryImage: vi.fn(async () => ({
          status: 'error' as const,
          url: webSource.url,
          final_url: null,
          error_code: 'URL_BLOCKED' as const,
          message: 'blocked',
          retryable: false,
          warnings: [],
        })),
      },
      assets: { initUpload, finalizeUpload: vi.fn() },
      uploadFetch: vi.fn(),
    }

    await expect(
      internals.uploadSetupLogo.call(
        receiver,
        'tenant-1',
        'company-1',
        'user-1',
        webSource.url
      )
    ).rejects.toMatchObject({ code: 'COMPANY_SETUP_SOURCE_UNAVAILABLE', statusCode: 409 })
    expect(initUpload).not.toHaveBeenCalled()
  })
})


describe('Company Setup terminal notification provenance', () => {
  it.each([undefined, 'completed-producing-run'])('uses only the explicit completed run or persisted result run (%s)', async explicitRunId => {
    const { createRecordingKysely } = await import('../tests/recording-kysely')
    const { notificationService } = await import('./NotificationService')
    const row = { task_id: 'task', company_id: 'company', creator_user_id: 'owner', company_name: 'Firma',
      result_run_id: 'persisted-result-run', content_json: {}, agent_session_status: 'completed' }
    const f = createRecordingKysely(() => [row])
    const service = new CompanySetupService(f.db)
    vi.spyOn(service as any, 'parseContent').mockReturnValue({ filled_field_keys: [], cancelled_by_user_id: null })
    vi.spyOn(service as any, 'effectiveTerminalState').mockReturnValue({ state: 'completed' })
    vi.spyOn(service as any, 'suggestionCounts').mockResolvedValue({ pending: 0 })
    const notify = vi.spyOn(notificationService, 'notifyCompanySetupFinished').mockResolvedValue(undefined)
    try {
      await service.notifyIfTerminalAfterAgentRun('tenant', 'task', { recheckAfterGrace: false, sourceRunId: explicitRunId })
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant', userId: 'owner',
        sourceRunId: explicitRunId ?? 'persisted-result-run' }))
      expect(f.queries[0].sql).toContain('result.agent_session_run_id as result_run_id')
      expect(f.queries[0].parameters).toContain('tenant')
    } finally { vi.restoreAllMocks() }
  })
})


it('preserves the producing run through the existing Company Setup grace recheck', async () => {
  const { createRecordingKysely } = await import('../tests/recording-kysely')
  const { notificationService } = await import('./NotificationService')
  const f = createRecordingKysely(() => [{ task_id: 'task', company_id: 'company', creator_user_id: 'owner',
    company_name: 'Firma', content_json: {}, agent_session_status: 'yielding' }])
  const service = new CompanySetupService(f.db)
  vi.spyOn(service as any, 'parseContent').mockReturnValue({ filled_field_keys: [] })
  vi.spyOn(service as any, 'effectiveTerminalState').mockReturnValueOnce({ state: 'running' }).mockReturnValue({ state: 'completed' })
  vi.spyOn(service as any, 'suggestionCounts').mockResolvedValue({ pending: 0 })
  const notify = vi.spyOn(notificationService, 'notifyCompanySetupFinished').mockResolvedValue(undefined)
  vi.useFakeTimers()
  try {
    await service.notifyIfTerminalAfterAgentRun('tenant', 'task', { recheckAfterGrace: true, sourceRunId: 'original-run' })
    expect(notify).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(630000)
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ sourceRunId: 'original-run' }))
  } finally { vi.useRealTimers(); vi.restoreAllMocks() }
})
