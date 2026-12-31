import { beforeEach, describe, expect, it, vi } from 'vitest'

const verify = vi.hoisted(() => vi.fn())

vi.mock('../../../../services/evidence/SignatureStatusVerificationService', () => ({
  SignatureStatusVerificationService: class SignatureStatusVerificationService {
    verify = verify
  },
}))

import { executeCanonicalAgentTool } from './index'

const tenantId = '11111111-1111-4111-8111-111111111111'
const agentId = '22222222-2222-4222-8222-222222222222'
const pageRef = 'visual_evidence_page:33333333-3333-4333-8333-333333333333:4'

describe('Canonical agent runtime signature status verification tool', () => {
  beforeEach(() => {
    verify.mockReset()
    verify.mockResolvedValue({
      schema: 'sara.signature-status-verification.v1',
      status: 'visibly_signed',
      requested_page_refs: [pageRef],
    })
  })

  it('passes exact prepared visual-page references to the verification service', async () => {
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'signature_status_verification',
        payload: { visual_page_refs: [pageRef] },
      },
      {} as any
    )

    expect(verify).toHaveBeenCalledWith({ tenantId, visualPageRefs: [pageRef] })
    expect(JSON.parse(raw)).toMatchObject({ status: 'visibly_signed' })
  })

  it('rejects non-visual and malformed references before service execution', async () => {
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'signature_status_verification',
        payload: { visual_page_refs: ['asset_version:33333333-3333-4333-8333-333333333333'] },
      },
      {} as any
    )

    expect(verify).not.toHaveBeenCalled()
    expect(JSON.parse(raw)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
  })
})
