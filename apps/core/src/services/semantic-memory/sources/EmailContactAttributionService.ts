import { z } from 'zod'

import type {
  ObjectIdentityResolveInput,
  ObjectIdentityResolverService,
} from '../../memory/ObjectIdentityResolverService'
import {
  EmailSourceParticipantRefSchema,
  EmailSubjectResolutionSchema,
  type EmailSourceParticipantRef,
  type EmailSubjectResolution,
} from './EmailSemanticSourceContracts'

const MAX_CANONICAL_CONTACT_CANDIDATES = 20

const CanonicalResolverResultSchema = z
  .object({
    schema: z.literal('sara.object-identity-resolution.v1'),
    matches: z
      .array(
        z
          .object({
            object_ref_id: z.string().uuid(),
            object_type: z.literal('contact'),
            object_id: z.string().uuid(),
            tier: z.enum(['deterministic', 'structured_match', 'contextual_link']),
            score: z.number().min(0).max(1),
            deterministic_key: z.string().min(1).max(1024).nullable(),
            evidence_refs: z.array(z.string().min(1).max(1024)).max(100),
            conflict_flags: z.array(z.string().min(1).max(256)).max(100),
          })
          .strict()
      )
      .max(MAX_CANONICAL_CONTACT_CANDIDATES),
    ambiguous: z.boolean(),
    coverage: z
      .object({
        deterministic_checked: z.boolean(),
        structured_signal_count: z.number().int().min(0),
        contextual_candidate_count: z.number().int().min(0),
      })
      .strict(),
  })
  .strict()

const RequestedSubjectResolutionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('deterministic'), contactId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal('confirmed'), contactId: z.string().uuid() }).strict(),
  z
    .object({
      kind: z.literal('plausible'),
      candidateContactIds: z.array(z.string().uuid()).min(1).max(MAX_CANONICAL_CONTACT_CANDIDATES),
    })
    .strict(),
  z
    .object({
      kind: z.literal('ambiguous'),
      candidateContactIds: z.array(z.string().uuid()).min(2).max(MAX_CANONICAL_CONTACT_CANDIDATES),
    })
    .strict(),
  z.object({ kind: z.literal('unresolved') }).strict(),
])

export type RequestedEmailSubjectResolution = z.infer<typeof RequestedSubjectResolutionSchema>

export interface EmailContactAttributionInput {
  readonly tenantId: string
  readonly sourceParticipantRef: EmailSourceParticipantRef
  readonly sourceProvider?: string | null
  readonly sourceExternalId?: string | null
  readonly structuredSignals?: ObjectIdentityResolveInput['structuredSignals']
  readonly contextualCandidateRefs?: ObjectIdentityResolveInput['contextualCandidateRefs']
  /**
   * Extractor/model selection. IDs are treated only as selections over the resolver result; this
   * value is never trusted as identity authority.
   */
  readonly requestedResolution: RequestedEmailSubjectResolution
}

export interface EmailContactAttributionResult {
  readonly subjectResolution: EmailSubjectResolution
  readonly currentContactFactEligible: boolean
  readonly canonicalCandidateContactIds: readonly string[]
  /**
   * The one Contact the canonical resolver proved deterministically (single `deterministic`-tier
   * match with a deterministic key, no conflicts, resolution not ambiguous), independent of what
   * the extractor requested. `null` whenever that proof does not exist. This is advisory output
   * of the resolver, never extractor input, so it can carry person-knowledge subject binding
   * without granting the model identity authority.
   */
  readonly deterministicSenderContactId: string | null
}

export type EmailContactAttributionErrorCode =
  | 'EMAIL_CONTACT_ATTRIBUTION_INPUT_INVALID'
  | 'EMAIL_CONTACT_ID_NOT_SUPPLIED_BY_RESOLVER'
  | 'EMAIL_CONTACT_DETERMINISTIC_MATCH_NOT_PROVEN'
  | 'EMAIL_CONTACT_RESOLVER_OUTPUT_INVALID'

export class EmailContactAttributionError extends Error {
  constructor(readonly code: EmailContactAttributionErrorCode) {
    super(code)
    this.name = 'EmailContactAttributionError'
  }
}

export interface CanonicalContactIdentityResolverPort {
  resolve(input: ObjectIdentityResolveInput): ReturnType<ObjectIdentityResolverService['resolve']>
}

/**
 * Converts an extractor's Contact selection into subject attribution without granting it identity
 * authority. The injected canonical resolver remains the only producer of accepted Contact IDs.
 * This service neither creates Contacts nor writes relationships or Atomic Units.
 */
export class EmailContactAttributionService {
  constructor(private readonly resolver: CanonicalContactIdentityResolverPort) {}

  async attribute(input: EmailContactAttributionInput): Promise<EmailContactAttributionResult> {
    const parsed = parseInput(input)
    const rawResolution = await this.resolver.resolve({
      tenantId: parsed.tenantId,
      objectType: 'contact',
      sourceProvider: parsed.sourceProvider,
      sourceExternalId: parsed.sourceExternalId,
      structuredSignals: parsed.structuredSignals,
      contextualCandidateRefs: parsed.contextualCandidateRefs,
      limit: MAX_CANONICAL_CONTACT_CANDIDATES,
    })
    const resolution = requireResolverResult(rawResolution)
    const matches = resolution.matches
    const contactIds = unique(matches.map((match) => match.object_id))
    const requested = parsed.requestedResolution
    const provenDeterministicIds = unique(
      matches
        .filter(
          (match) =>
            match.tier === 'deterministic' &&
            Boolean(match.deterministic_key) &&
            match.conflict_flags.length === 0
        )
        .map((match) => match.object_id)
    )
    const deterministicSenderContactId =
      !resolution.ambiguous && provenDeterministicIds.length === 1
        ? provenDeterministicIds[0]!
        : null

    if (requested.kind === 'unresolved') {
      return {
        subjectResolution: EmailSubjectResolutionSchema.parse({
          kind: 'unresolved',
          sourceParticipantRef: parsed.sourceParticipantRef,
        }),
        currentContactFactEligible: false,
        canonicalCandidateContactIds: contactIds,
        deterministicSenderContactId,
      }
    }

    if (requested.kind === 'deterministic' || requested.kind === 'confirmed') {
      requireSuppliedContactIds([requested.contactId], contactIds)
      if (requested.kind === 'deterministic') {
        const deterministicMatches = matches.filter(
          (match) =>
            match.object_id === requested.contactId &&
            match.tier === 'deterministic' &&
            Boolean(match.deterministic_key) &&
            match.conflict_flags.length === 0
        )
        if (resolution.ambiguous || deterministicMatches.length !== 1) {
          throw new EmailContactAttributionError('EMAIL_CONTACT_DETERMINISTIC_MATCH_NOT_PROVEN')
        }
      }
      return {
        subjectResolution: EmailSubjectResolutionSchema.parse(requested),
        currentContactFactEligible: true,
        canonicalCandidateContactIds: contactIds,
        deterministicSenderContactId,
      }
    }

    const selected = unique(requested.candidateContactIds)
    requireSuppliedContactIds(selected, contactIds)
    const kind = requested.kind === 'ambiguous' || selected.length > 1 ? 'ambiguous' : 'plausible'
    return {
      subjectResolution: EmailSubjectResolutionSchema.parse({
        kind,
        candidateContactIds: selected,
      }),
      currentContactFactEligible: false,
      canonicalCandidateContactIds: contactIds,
      deterministicSenderContactId,
    }
  }
}

const AttributionInputSchema = z
  .object({
    tenantId: z.string().uuid(),
    sourceParticipantRef: EmailSourceParticipantRefSchema,
    sourceProvider: z.string().trim().min(1).max(128).nullable().optional(),
    sourceExternalId: z.string().trim().min(1).max(512).nullable().optional(),
    structuredSignals: z
      .array(
        z
          .object({
            key: z.string().trim().min(1).max(128),
            value: z.string().trim().min(1).max(512),
            weight: z.number().positive().max(10).optional(),
          })
          .strict()
      )
      .max(32)
      .optional(),
    contextualCandidateRefs: z.array(z.string().uuid()).max(100).optional(),
    requestedResolution: RequestedSubjectResolutionSchema,
  })
  .strict()

function parseInput(input: EmailContactAttributionInput): z.infer<typeof AttributionInputSchema> {
  const parsed = AttributionInputSchema.safeParse(input)
  if (!parsed.success) {
    throw new EmailContactAttributionError('EMAIL_CONTACT_ATTRIBUTION_INPUT_INVALID')
  }
  return parsed.data
}

function requireResolverResult(
  result: Awaited<ReturnType<ObjectIdentityResolverService['resolve']>>
): z.infer<typeof CanonicalResolverResultSchema> {
  const parsed = CanonicalResolverResultSchema.safeParse(result)
  if (!parsed.success) {
    throw new EmailContactAttributionError('EMAIL_CONTACT_RESOLVER_OUTPUT_INVALID')
  }
  return parsed.data
}

function requireSuppliedContactIds(
  requestedContactIds: readonly string[],
  suppliedContactIds: readonly string[]
): void {
  const supplied = new Set(suppliedContactIds)
  if (requestedContactIds.some((contactId) => !supplied.has(contactId))) {
    throw new EmailContactAttributionError('EMAIL_CONTACT_ID_NOT_SUPPLIED_BY_RESOLVER')
  }
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}
