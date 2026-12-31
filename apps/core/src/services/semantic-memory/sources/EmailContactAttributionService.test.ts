import { describe, expect, it, type Mock, vi } from 'vitest'

import type { ObjectIdentityMatch } from '../../memory/ObjectIdentityResolverService'
import {
  EmailContactAttributionError,
  EmailContactAttributionService,
  type CanonicalContactIdentityResolverPort,
} from './EmailContactAttributionService'
import { deriveEmailSourceParticipantRef } from './EmailSemanticSourceContracts'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const CONTACT_A = '22222222-2222-4222-8222-222222222222'
const CONTACT_B = '33333333-3333-4333-8333-333333333333'
const OBJECT_REF_A = '44444444-4444-4444-8444-444444444444'
const OBJECT_REF_B = '55555555-5555-4555-8555-555555555555'
const INVENTED_CONTACT = '66666666-6666-4666-8666-666666666666'
const PARTICIPANT = deriveEmailSourceParticipantRef({
  tenantId: TENANT_ID,
  sourceProvider: 'google',
  externalParticipantKey: 'participant@example.com',
})

function match(
  objectId: string,
  objectRefId: string,
  overrides: Partial<ObjectIdentityMatch> = {}
): ObjectIdentityMatch {
  return {
    object_ref_id: objectRefId,
    object_type: 'contact',
    object_id: objectId,
    tier: 'structured_match',
    score: 0.8,
    deterministic_key: null,
    evidence_refs: [`object_ref:${objectRefId}`],
    conflict_flags: [],
    ...overrides,
  }
}

function resolver(
  matches: ObjectIdentityMatch[],
  ambiguous = false
): CanonicalContactIdentityResolverPort & {
  resolve: Mock<
    Parameters<CanonicalContactIdentityResolverPort['resolve']>,
    ReturnType<CanonicalContactIdentityResolverPort['resolve']>
  >
} {
  return {
    resolve: vi.fn<
      Parameters<CanonicalContactIdentityResolverPort['resolve']>,
      ReturnType<CanonicalContactIdentityResolverPort['resolve']>
    >(async () => ({
      schema: 'sara.object-identity-resolution.v1',
      matches,
      ambiguous,
      coverage: {
        deterministic_checked: true,
        structured_signal_count: 1,
        contextual_candidate_count: 0,
      },
    })),
  }
}

function input(
  requestedResolution:
    | { kind: 'deterministic' | 'confirmed'; contactId: string }
    | { kind: 'plausible' | 'ambiguous'; candidateContactIds: string[] }
    | { kind: 'unresolved' }
) {
  return {
    tenantId: TENANT_ID,
    sourceParticipantRef: PARTICIPANT,
    sourceProvider: 'google',
    sourceExternalId: 'provider-person-1',
    structuredSignals: [{ key: 'email', value: 'participant@example.com' }],
    requestedResolution,
  }
}

describe('EmailContactAttributionService', () => {
  it('accepts one conflict-free deterministic Contact supplied by the canonical resolver', async () => {
    const identityResolver = resolver([
      match(CONTACT_A, OBJECT_REF_A, {
        tier: 'deterministic',
        score: 1,
        deterministic_key: 'google:provider-person-1',
      }),
    ])
    const result = await new EmailContactAttributionService(identityResolver).attribute(
      input({ kind: 'deterministic', contactId: CONTACT_A })
    )

    expect(result).toEqual({
      subjectResolution: { kind: 'deterministic', contactId: CONTACT_A },
      currentContactFactEligible: true,
      canonicalCandidateContactIds: [CONTACT_A],
      deterministicSenderContactId: CONTACT_A,
    })
    expect(identityResolver.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        objectType: 'contact',
        sourceProvider: 'google',
        sourceExternalId: 'provider-person-1',
        limit: 20,
      })
    )
  })

  it('accepts confirmed identity only when the resolver supplied that Contact', async () => {
    const result = await new EmailContactAttributionService(
      resolver([match(CONTACT_A, OBJECT_REF_A)])
    ).attribute(input({ kind: 'confirmed', contactId: CONTACT_A }))

    expect(result.subjectResolution).toEqual({ kind: 'confirmed', contactId: CONTACT_A })
    expect(result.currentContactFactEligible).toBe(true)
  })

  it('rejects extractor or model Contact IDs absent from canonical resolver output', async () => {
    const service = new EmailContactAttributionService(resolver([match(CONTACT_A, OBJECT_REF_A)]))

    await expect(
      service.attribute(input({ kind: 'confirmed', contactId: INVENTED_CONTACT }))
    ).rejects.toEqual(
      expect.objectContaining<Partial<EmailContactAttributionError>>({
        code: 'EMAIL_CONTACT_ID_NOT_SUPPLIED_BY_RESOLVER',
      })
    )
    await expect(
      service.attribute(
        input({ kind: 'plausible', candidateContactIds: [CONTACT_A, INVENTED_CONTACT] })
      )
    ).rejects.toEqual(
      expect.objectContaining<Partial<EmailContactAttributionError>>({
        code: 'EMAIL_CONTACT_ID_NOT_SUPPLIED_BY_RESOLVER',
      })
    )
  })

  it('does not promote ambiguous deterministic resolver output', async () => {
    const service = new EmailContactAttributionService(
      resolver(
        [
          match(CONTACT_A, OBJECT_REF_A, {
            tier: 'deterministic',
            score: 1,
            deterministic_key: 'google:duplicate',
          }),
          match(CONTACT_B, OBJECT_REF_B, {
            tier: 'deterministic',
            score: 1,
            deterministic_key: 'google:duplicate',
          }),
        ],
        true
      )
    )

    await expect(
      service.attribute(input({ kind: 'deterministic', contactId: CONTACT_A }))
    ).rejects.toEqual(
      expect.objectContaining<Partial<EmailContactAttributionError>>({
        code: 'EMAIL_CONTACT_DETERMINISTIC_MATCH_NOT_PROVEN',
      })
    )
  })

  it('retains plausible and ambiguous resolver candidates without current Contact eligibility', async () => {
    const identityResolver = resolver([
      match(CONTACT_A, OBJECT_REF_A),
      match(CONTACT_B, OBJECT_REF_B, { score: 0.75 }),
    ])
    const service = new EmailContactAttributionService(identityResolver)

    await expect(
      service.attribute(input({ kind: 'plausible', candidateContactIds: [CONTACT_A] }))
    ).resolves.toEqual({
      subjectResolution: { kind: 'plausible', candidateContactIds: [CONTACT_A] },
      currentContactFactEligible: false,
      canonicalCandidateContactIds: [CONTACT_A, CONTACT_B],
      deterministicSenderContactId: null,
    })
    await expect(
      service.attribute(
        input({ kind: 'ambiguous', candidateContactIds: [CONTACT_A, CONTACT_B, CONTACT_A] })
      )
    ).resolves.toEqual({
      subjectResolution: {
        kind: 'ambiguous',
        candidateContactIds: [CONTACT_A, CONTACT_B],
      },
      currentContactFactEligible: false,
      canonicalCandidateContactIds: [CONTACT_A, CONTACT_B],
      deterministicSenderContactId: null,
    })
  })

  it('preserves the stable source-participant reference when identity remains unresolved', async () => {
    const result = await new EmailContactAttributionService(resolver([])).attribute(
      input({ kind: 'unresolved' })
    )

    expect(result).toEqual({
      subjectResolution: { kind: 'unresolved', sourceParticipantRef: PARTICIPANT },
      currentContactFactEligible: false,
      canonicalCandidateContactIds: [],
      deterministicSenderContactId: null,
    })
  })

  it('reports the proven deterministic sender Contact even for an unresolved request', async () => {
    const provenSingle = await new EmailContactAttributionService(
      resolver([
        match(CONTACT_A, OBJECT_REF_A, {
          tier: 'deterministic',
          score: 1,
          deterministic_key: 'google:provider-person-1',
        }),
      ])
    ).attribute(input({ kind: 'unresolved' }))
    expect(provenSingle).toEqual({
      subjectResolution: { kind: 'unresolved', sourceParticipantRef: PARTICIPANT },
      currentContactFactEligible: false,
      canonicalCandidateContactIds: [CONTACT_A],
      deterministicSenderContactId: CONTACT_A,
    })

    const twoDeterministic = await new EmailContactAttributionService(
      resolver([
        match(CONTACT_A, OBJECT_REF_A, {
          tier: 'deterministic',
          score: 1,
          deterministic_key: 'google:provider-person-1',
        }),
        match(CONTACT_B, OBJECT_REF_B, {
          tier: 'deterministic',
          score: 1,
          deterministic_key: 'google:provider-person-2',
        }),
      ])
    ).attribute(input({ kind: 'unresolved' }))
    expect(twoDeterministic.deterministicSenderContactId).toBeNull()

    const structuredOnly = await new EmailContactAttributionService(
      resolver([match(CONTACT_A, OBJECT_REF_A)])
    ).attribute(input({ kind: 'unresolved' }))
    expect(structuredOnly.deterministicSenderContactId).toBeNull()
  })

  it('fails closed when the injected resolver returns a non-Contact object', async () => {
    const nonContact = match(CONTACT_A, OBJECT_REF_A)
    nonContact.object_type = 'company'

    await expect(
      new EmailContactAttributionService(resolver([nonContact])).attribute(
        input({ kind: 'plausible', candidateContactIds: [CONTACT_A] })
      )
    ).rejects.toEqual(
      expect.objectContaining<Partial<EmailContactAttributionError>>({
        code: 'EMAIL_CONTACT_RESOLVER_OUTPUT_INVALID',
      })
    )
  })

  it('fails closed when the injected resolver returns a malformed canonical envelope', async () => {
    const malformed = resolver([match(CONTACT_A, OBJECT_REF_A)])
    malformed.resolve.mockResolvedValueOnce({
      schema: 'sara.object-identity-resolution.v1',
      matches: [match(CONTACT_A, OBJECT_REF_A)],
      ambiguous: false,
      coverage: {
        deterministic_checked: true,
        structured_signal_count: -1,
        contextual_candidate_count: 0,
      },
    })

    await expect(
      new EmailContactAttributionService(malformed).attribute(
        input({ kind: 'plausible', candidateContactIds: [CONTACT_A] })
      )
    ).rejects.toEqual(
      expect.objectContaining<Partial<EmailContactAttributionError>>({
        code: 'EMAIL_CONTACT_RESOLVER_OUTPUT_INVALID',
      })
    )
  })
})
