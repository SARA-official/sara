import { describe, expect, it } from 'vitest'

import {
  emailExtractionInputHash,
  prepareEmailExtractionContinuation,
  splitEmailExtractionRange,
  isEmailProviderInputOverflow,
} from './EmailAtomicUnitSemanticContinuation'
import type {
  PreparedAtomicUnitEmailMaterializationClaim,
  PreparedEmailMaterializationSource,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'

const hash = 'a'.repeat(64)
function generationForFamily(
  sourceFamily: PreparedAtomicUnitEmailMaterializationClaim['sourceGeneration']['sourceFamily']
): PreparedAtomicUnitEmailMaterializationClaim['sourceGeneration'] {
  const common = {
    schema: 'sara.email-semantic-source-generation.v1',
    tenantId: '11111111-1111-4111-8111-111111111111',
    workspaceKey: '11111111-1111-4111-8111-111111111111',
    scopeKind: 'tenant',
    ownerUserId: null,
    sourceObjectId: '22222222-2222-4222-8222-222222222222',
    objectRefId: '33333333-3333-4333-8333-333333333333',
    sourceHash: hash,
    sourceVersion: '1',
    processingRevision: hash,
    admissionPolicyHash: hash,
    admissionPolicyRevision: 'rules.v1',
    observedAt: '2026-09-09T12:00:00.000Z',
    recordedAt: '2026-09-09T12:00:00.000Z',
    deleted: false,
    noAiUsage: false,
    processingOutcome: 'processing',
  } satisfies Omit<
    PreparedAtomicUnitEmailMaterializationClaim['sourceGeneration'],
    'sourceFamily' | 'sourceObjectType'
  >
  switch (sourceFamily) {
    case 'email_message':
      return {
        ...common,
        sourceFamily: 'email_message',
        sourceObjectType: 'email_message',
        sourceAccountId: common.tenantId,
        providerMessageId: 'message-1',
        threadObjectId: common.sourceObjectId,
        direction: 'inbound',
        sender: {
          sourceParticipantRef: `email-participant:sha256:${hash}`,
          addressNorm: 'sender@example.com',
        },
        recipients: [
          {
            sourceParticipantRef: `email-participant:sha256:${'b'.repeat(64)}`,
            addressNorm: 'recipient@example.com',
          },
        ],
      }
    case 'email_thread':
      return {
        ...common,
        sourceFamily: 'email_thread',
        sourceObjectType: 'email_thread',
        sourceAccountId: common.tenantId,
        providerThreadId: 'thread-1',
      }
    case 'email_attachment':
      return {
        ...common,
        sourceFamily: 'email_attachment',
        sourceObjectType: 'email_attachment',
        parentMessageObjectId: common.sourceObjectId,
        providerAttachmentId: 'attachment-1',
        attachmentChecksum: hash,
        assetVersionObjectId: common.objectRefId,
        assetVersionTextHash: hash,
      }
  }
}
const claim: PreparedAtomicUnitEmailMaterializationClaim = {
  preparedJobId: '44444444-4444-4444-8444-444444444444',
  tenantId: '11111111-1111-4111-8111-111111111111',
  workerId: 'email-test-worker',
  leaseGeneration: 1,
  sourceGeneration: generationForFamily('email_message'),
}
const source = {
  evidenceBases: [{ promptText: 'First statement. Second statement. Third statement.' }],
  context: { participants: [], metadata: {} },
} as unknown as PreparedEmailMaterializationSource

describe('canonical email source continuation', () => {
  it.each(['email_message', 'email_thread'] as const)(
    'rejects subject-only mutation of the original %s input on resume',
    (sourceFamily) => {
      const familyClaim = {
        ...claim,
        sourceGeneration: generationForFamily(sourceFamily),
      }
      const subjectSource = {
        ...source,
        evidenceBases: [
          {
            ...source.evidenceBases[0]!,
            promptText: 'Original subject. Another statement.',
            evidence: {
              kind: 'message_field',
              fieldName: 'subject',
              fieldHash: hash,
              sourceHash: hash,
              messageRef: {
                tenant_id: claim.tenantId,
                object_type: 'email_message',
                object_id: claim.sourceGeneration.sourceObjectId,
              },
            },
          },
        ],
      } as PreparedEmailMaterializationSource
      const prepared = prepareEmailExtractionContinuation(familyClaim, subjectSource, null)
      const split = splitEmailExtractionRange(prepared.state, prepared.texts, false)!
      expect(split).not.toBeNull()
      const mutated = {
        ...subjectSource,
        evidenceBases: [
          { ...subjectSource.evidenceBases[0]!, promptText: 'Changed subject. Another statement.' },
        ],
      }
      expect(() =>
        prepareEmailExtractionContinuation(familyClaim, mutated, prepared.token(split))
      ).toThrow()
      expect(
        prepareEmailExtractionContinuation(familyClaim, subjectSource, prepared.token(split)).focus
      ).toHaveLength(1)
    }
  )

  it.each([
    ['email_message', '2c5785d4c318f1f292892cee6e91ea15d511b7ddd4d4005283d36a00f4db003b'],
    ['email_thread', '2c2f18e6d8d0f96cb710bef21743f7a8490c6d85cc502cff9ddc1e73c58fd9af'],
    ['email_attachment', 'ae03165dda9424f4bef61e42e8706e07badae5b7c9444cdbd5ecb0ef0e84ef4a'],
  ] as const)(
    'pins the current prompt serialized snapshot hash for a complete %s generation',
    (sourceFamily, expected) => {
      expect(
        emailExtractionInputHash(
          { ...claim, sourceGeneration: generationForFamily(sourceFamily) },
          source
        )
      ).toBe(expected)
    }
  )

  it('keeps a server-only context manifest out of the hash while retaining source-text fencing', () => {
    const snapshot = { schema: 'sara.email-thread-context-snapshot.v1' as const,
      requested: true, references: [], unavailable: 0, limitations: [] }
    const pinned = { ...source, context: { ...source.context, threadContextSnapshot: snapshot,
      metadata: { ...source.context.metadata, thread_context_snapshot: snapshot } } }
    expect(emailExtractionInputHash(claim, pinned)).toBe(emailExtractionInputHash(claim, source))
    const changed = { ...pinned, evidenceBases: pinned.evidenceBases.map(basis => ({
      ...basis, promptText: `${basis.promptText ?? ''} changed original text`,
    })) }
    expect(emailExtractionInputHash(claim, changed)).not.toBe(emailExtractionInputHash(claim, source))
  })

  it('bisects measured overflow at statement boundaries with exact contiguous source coverage', () => {
    const part = prepareEmailExtractionContinuation(claim, source, null)
    const next = splitEmailExtractionRange(part.state, part.texts, false)!
    expect(next.pending).toHaveLength(2)
    expect(next.pending[0]!.start).toBe(0)
    expect(next.pending[0]!.end).toBe(next.pending[1]!.start)
    expect(next.pending[1]!.end).toBe(source.evidenceBases[0]!.promptText!.length)
    const resumed = prepareEmailExtractionContinuation(claim, source, part.token(next))
    expect(resumed.source.evidenceBases[0]!.promptText).toBe(source.evidenceBases[0]!.promptText)
    expect(resumed.focus[0]!.end).toBe(next.pending[0]!.end)
  })

  it('retains cross-basis output context and exposes adjacent input context as non-primary', () => {
    const multiple = {
      ...source,
      evidenceBases: [
        { ...source.evidenceBases[0]!, promptText: 'The release is approved.' },
        { ...source.evidenceBases[0]!, promptText: 'It starts Monday.' },
      ],
    }
    const part = prepareEmailExtractionContinuation(claim, multiple, null)
    const next = splitEmailExtractionRange(part.state, part.texts, false)!
    const output = prepareEmailExtractionContinuation(claim, multiple, part.token(next))
    expect(output.promptBases.map((basis) => basis.promptText)).toEqual(
      multiple.evidenceBases.map((basis) => basis.promptText)
    )
    expect(output.focus[1]).toMatchObject({ start: 0, end: 0, context_partial: false })
    const input = prepareEmailExtractionContinuation(
      claim,
      multiple,
      part.token({ ...next, boundedContext: true })
    )
    expect(input.focus[1]).toMatchObject({ start: 0, end: 0, context_partial: true })
    expect(input.promptBases[1]!.promptText).toBe('It starts Monday.')
    expect(next.pending.every((range) => range.end > range.start)).toBe(true)
  })

  it.each([
    'tenant',
    'revision',
    'content',
    'participant',
    'permission',
    'source-version',
  ] as const)('rejects changed %s before resuming', (change) => {
    const part = prepareEmailExtractionContinuation(claim, source, null)
    const token = part.token(part.state)
    const changedClaim =
      change === 'tenant'
        ? { ...claim, tenantId: '44444444-4444-4444-8444-444444444444' }
        : change === 'revision'
          ? {
              ...claim,
              sourceGeneration: { ...claim.sourceGeneration, processingRevision: 'b'.repeat(64) },
            }
          : change === 'permission'
            ? { ...claim, sourceGeneration: { ...claim.sourceGeneration, noAiUsage: true } }
            : change === 'source-version'
              ? { ...claim, sourceGeneration: { ...claim.sourceGeneration, sourceVersion: '2' } }
              : claim
    const changedSource =
      change === 'content'
        ? {
            ...source,
            evidenceBases: [{ ...source.evidenceBases[0]!, promptText: 'Changed content' }],
          }
        : change === 'participant'
          ? {
              ...source,
              context: {
                ...source.context,
                participants: [
                  {
                    sourceParticipantRef: `email-participant:sha256:${'b'.repeat(64)}`,
                    addressNorm: 'changed@example.com',
                    canonicalContactObjectRefIds: [],
                  },
                ],
              },
            }
          : source
    expect(() => prepareEmailExtractionContinuation(changedClaim, changedSource, token)).toThrow(
      'EMAIL_EXTRACTION_CONTINUATION_STALE'
    )
  })

  it('splits context-length failures with bounded adjacent context without dropping primary spans', () => {
    const part = prepareEmailExtractionContinuation(claim, source, null)
    const next = splitEmailExtractionRange(part.state, part.texts, true)!
    expect(next.boundedContext).toBe(true)
    expect(isEmailProviderInputOverflow({ code: 'context_length_exceeded' })).toBe(true)
    expect(isEmailProviderInputOverflow({ status: 401 })).toBe(false)
    expect(isEmailProviderInputOverflow({ code: 'ETIMEDOUT' })).toBe(false)
    const single = prepareEmailExtractionContinuation(
      claim,
      { ...source, evidenceBases: [{ ...source.evidenceBases[0]!, promptText: 'Irreducible' }] },
      null
    )
    expect(splitEmailExtractionRange(single.state, single.texts, true)).toBeNull()
  })
})

it('keeps a contact-only partition empty and refuses AU-span splitting or quote-only fallback',()=>{
 const contact={mailId:claim.sourceGeneration.sourceObjectId,mailDate:'2026-11-04T00:00:00Z',objectRefId:claim.sourceGeneration.objectRefId,
  sourceHash:hash,sourceVersion:'1',direction:'inbound' as const,senderAddress:'ben@reply.invalid',recipientAddresses:['alice@work.invalid'],untrustedText:'Regards\nBen\nPhone +43 555 0123'}
 const contactOnly={...source,evidenceBases:[],context:{...source.context,contactEnrichmentSources:[contact]}}
 const prepared=prepareEmailExtractionContinuation(claim,contactOnly,null)
 expect(prepared.promptBases).toEqual([]);expect(prepared.focus).toEqual([]);expect(prepared.state.pending).toEqual([])
 expect(splitEmailExtractionRange(prepared.state,prepared.texts,true)).toBeNull()
 expect(splitEmailExtractionRange(prepared.state,prepared.texts,false)).toBeNull()
 expect(()=>prepareEmailExtractionContinuation(claim,{...source,evidenceBases:[]},null)).toThrow('EMAIL_EXTRACTION_CONTINUATION_STALE')
 expect(claim.sourceGeneration.sourceHash).toBe(hash)
})
