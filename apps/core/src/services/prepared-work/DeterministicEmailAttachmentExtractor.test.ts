import { describe, expect, it } from 'vitest'

import { deriveEmailThreadIndependenceGroupId } from '../semantic-memory/sources/EmailSemanticSourceContracts'
import { DeterministicEmailAttachmentExtractor } from './DeterministicEmailAttachmentExtractor'
import {
  MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
  type PreparedAtomicUnitEmailMaterializationClaim,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ATTACHMENT = '22222222-2222-4222-8222-222222222222'
const ASSET_VERSION = '33333333-3333-4333-8333-333333333333'
const PAGE = '44444444-4444-4444-8444-444444444444'
const THREAD_REF = '55555555-5555-4555-8555-555555555555'
const PARTICIPANT = `email-participant:sha256:${'a'.repeat(64)}`
const HASH = 'b'.repeat(64)

describe('DeterministicEmailAttachmentExtractor', () => {
  it.each([
    ['visibly_signed', 'document.signature_state'],
    ['visibly_stamped', 'document.stamp_state'],
  ] as const)('compiles %s without a model', async (status, label) => {
    const result = await new DeterministicEmailAttachmentExtractor().extract(fixture(status))
    expect(result).toMatchObject({
      status: 'completed',
      candidates: [
        {
          candidate: {
            meaning: { label: { key: label }, value: { type: 'enum', value: status } },
            origin: { kind: 'deterministic', key: 'email.attachment.visual-state' },
            reason_code: 'deterministic_extraction',
          },
        },
      ],
    })
  })

  it('abstains when the current visual page snapshot is absent', async () => {
    const input = fixture('visibly_signed')
    input.preparedSource.context.metadata.current_visual_pages = []
    await expect(new DeterministicEmailAttachmentExtractor().extract(input)).resolves.toEqual({
      status: 'completed',
      candidates: [],
      abstentionCode: 'EMAIL_ATTACHMENT_VISUAL_EVIDENCE_MISSING',
    })
  })
})

function fixture(status: 'visibly_signed' | 'visibly_stamped') {
  const generation = {
    schema: 'sara.email-semantic-source-generation.v1' as const,
    tenantId: TENANT,
    workspaceKey: '00000000-0000-0000-0000-000000000000',
    scopeKind: 'tenant' as const,
    ownerUserId: null,
    objectRefId: '66666666-6666-4666-8666-666666666666',
    sourceHash: HASH,
    sourceVersion: '1',
    processingRevision: HASH,
    observedAt: '2026-08-14T10:00:00.000Z',
    recordedAt: '2026-08-14T10:00:00.000Z',
    deleted: false,
    noAiUsage: false,
    admissionPolicyHash: HASH,
    admissionPolicyRevision: `rules.sha256:${HASH}`,
    processingOutcome: 'processing' as const,
    sourceFamily: 'email_attachment' as const,
    sourceObjectType: 'email_attachment' as const,
    sourceObjectId: ATTACHMENT,
    parentMessageObjectId: '77777777-7777-4777-8777-777777777777',
    providerAttachmentId: 'provider-attachment',
    attachmentChecksum: HASH,
    assetVersionObjectId: ASSET_VERSION,
    assetVersionTextHash: HASH,
  }
  const claim: PreparedAtomicUnitEmailMaterializationClaim = {
    preparedJobId: '88888888-8888-4888-8888-888888888888',
    tenantId: TENANT,
    workerId: 'worker',
    leaseGeneration: 1,
    sourceGeneration: generation,
  }
  return {
    claim,
    preparedSource: {
      expectedIndependenceGroupId: deriveEmailThreadIndependenceGroupId({
        tenantId: TENANT,
        threadObjectRefId: THREAD_REF,
      }),
      evidenceBases: [
        {
          evidence: {
            kind: 'page' as const,
            attachmentRef: {
              tenant_id: TENANT,
              object_type: 'email_attachment' as const,
              object_id: ATTACHMENT,
            },
            assetVersionRef: {
              tenant_id: TENANT,
              object_type: 'asset_version' as const,
              object_id: ASSET_VERSION,
            },
            pageRef: {
              tenant_id: TENANT,
              object_type: 'prepared_document_page' as const,
              object_id: PAGE,
            },
            pageNumber: 1,
            textHash: HASH,
          },
          authorship: {
            kind: 'authored' as const,
            sourceActorRef: PARTICIPANT,
            attributedParticipantRef: null,
          },
          sourceVersions: [
            {
              object: {
                tenant_id: TENANT,
                object_type: 'email_attachment' as const,
                object_id: ATTACHMENT,
              },
              sourceVersion: '1',
            },
            {
              object: {
                tenant_id: TENANT,
                object_type: 'asset_version' as const,
                object_id: ASSET_VERSION,
              },
              sourceVersion: '1',
            },
          ],
          sensitivity: 'normal' as const,
          observedAt: '2026-08-14T10:00:00.000Z',
        },
      ],
      context: {
        sourceProvider: 'google',
        participants: [],
        metadata: {
          current_visual_pages: [{ page_id: PAGE, status, scope: 'page', source_hash: HASH }],
        },
      },
    },
    lane: null,
    attachmentReadiness: null,
    continuation: null,
    maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
  }
}
