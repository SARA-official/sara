import { describe, expect, it } from 'vitest'

import deKnowledge from '../../../../../messages/de/knowledge.json'
import enKnowledge from '../../../../../messages/en/knowledge.json'
import {
  embeddingRevisionSummary,
  REPRESENTATION_LABEL_KEYS,
  representationArtifactStatusKey,
  representationEmptyReasonKey,
  representationExposureStateKey,
  representationOmissionKey,
  representationOwnerKindKey,
  confirmationStateLabel,
  locatorTypeLabel,
  objectTypeCitationLabel,
  shortRef,
  sourceRoleLabel,
  supportStateLabel,
  trustTierLabel,
} from '@/lib/knowledge/citation-labels'

/**
 * Coverage over the *database* vocabularies, not over the labels we happen to have written.
 *
 * The lists below mirror their vocabularies at the cited source lines -- `database.ts` for the
 * table unions, `AtomicUnitTypes.ts` for the trust tier, which `database.ts` types only as a
 * string. A
 * label map that has drifted from its enum shows a reader a raw code like `prepared_observation`
 * where a sentence belongs, and nothing else in the suite would notice -- the fallback makes the
 * gap invisible. So the assertion is deliberately "the label differs from the code", which is only
 * true when a member has actually been mapped.
 */

/** `AtomicUnitSourceRole` — database.ts:7534-7540. */
const SOURCE_ROLES = [
  'origin',
  'derivation',
  'context',
  'canonical_snapshot',
  'prepared_observation',
  'terminal_artifact',
] as const

/** `AtomicUnitEvidenceRole` — database.ts:7551-7556. */
const EVIDENCE_ROLES = [
  'supporting',
  'contradicting',
  'contextual',
  'independent_confirmation',
  'visual_confirmation',
] as const

/** `AtomicUnitEvidenceLocatorType` — database.ts:7542-7549. */
const LOCATOR_TYPES = [
  'whole_object',
  'structured_field',
  'text_span',
  'document_page',
  'table_cell',
  'event_record',
  'tool_artifact',
] as const

/** `AtomicUnitSupportState` — database.ts:7527-7532. */
const SUPPORT_STATES = [
  'supported',
  'partially_supported',
  'unknown',
  'contradicted',
  'not_supported',
] as const

/** `AtomicUnitAssessmentTable.confirmation_state` — database.ts:7796-7798. */
const CONFIRMATION_STATES = [
  'unreviewed',
  'system_confirmed',
  'user_confirmed',
  'user_rejected',
  'review_required',
] as const

/**
 * `TrustTierSchema` — `apps/core/src/services/atomic-units/AtomicUnitTypes.ts:613-621`.
 * Deliberately NOT `database.ts`: `trust_tier` is a plain string column there, so mirroring the
 * table type would have pinned nothing. `system` and `external` are emitted by `sourceTrustTier()`
 * (`AtomicUnitDamPreparedRuntime.ts:690-699`).
 */
const TRUST_TIERS = [
  'system',
  'first_party',
  'tenant_internal',
  'connected_provider',
  'external',
  'untrusted',
  'malicious_suspected',
] as const

/** `object_ref.object_type` values the Atomic Unit read path cites. */
const OBJECT_TYPES = [
  'asset',
  'asset_version',
  'calendar_event',
  'chat_message',
  'chat_run',
  'chat_thread',
  'chat_turn',
  'company',
  'contact',
  'document',
  'email_attachment',
  'email_message',
  'email_thread',
  'initiative',
  'note',
  'prepared_document_page',
  'task',
  'user',
] as const

function expectHumanLabel(code: string, label: string) {
  expect(label, `"${code}" has no human label`).not.toBe(code)
  expect(label.length).toBeGreaterThan(1)
  expect(label).not.toContain('_')
}

describe('Atomic Unit citation vocabularies cover their database enums', () => {
  it.each(SOURCE_ROLES)('labels the source role %s', (code) => {
    expectHumanLabel(code, sourceRoleLabel(code))
  })

  it.each(EVIDENCE_ROLES)('labels the evidence role %s', (code) => {
    expectHumanLabel(code, sourceRoleLabel(code))
  })

  it.each(LOCATOR_TYPES)('labels the locator type %s', (code) => {
    expectHumanLabel(code, locatorTypeLabel(code))
  })

  it.each(SUPPORT_STATES)('labels the support state %s', (code) => {
    expectHumanLabel(code, supportStateLabel(code))
  })

  it.each(CONFIRMATION_STATES)('labels the confirmation state %s', (code) => {
    expectHumanLabel(code, confirmationStateLabel(code))
  })

  it.each(TRUST_TIERS)('labels the trust tier %s', (code) => {
    expectHumanLabel(code, trustTierLabel(code))
  })

  it.each(OBJECT_TYPES)('labels the object type %s', (code) => {
    expectHumanLabel(code, objectTypeCitationLabel(code))
  })
})

describe('Atomic Unit citation fallbacks', () => {
  it('shows an unknown code verbatim rather than guessing or hiding it', () => {
    for (const label of [
      sourceRoleLabel('telepathic_recall'),
      locatorTypeLabel('crater_id'),
      supportStateLabel('vibes'),
      confirmationStateLabel('vibes'),
      trustTierLabel('lunar'),
      objectTypeCitationLabel('moon_phase'),
    ]) {
      expect(label).toMatch(/^(telepathic_recall|crater_id|vibes|lunar|moon_phase)$/)
    }
  })

  it('renders an em dash, never an empty string, for a missing code', () => {
    expect(sourceRoleLabel(null)).toBe('—')
    expect(trustTierLabel(undefined)).toBe('—')
    expect(shortRef(null)).toBe('—')
  })

  it('shortens an identifier and never returns it whole', () => {
    expect(shortRef('80000000-0000-4000-8000-000000000001')).toBe('80000000')
    expect(shortRef('abc')).toBe('abc')
  })
})

/**
 * The representation vocabularies (`AU5 C13-b2`), mirrored at their sources.
 *
 * Two failure modes are covered that nothing else would catch: a vocabulary member with no message
 * key (which the fallback would render as a raw enum in front of a reader), and a message key that
 * only one of the two catalogues defines (which renders as the key itself in the other locale --
 * i18n parity checks key *sets* per file, not that a key a component asks for exists at all).
 */
const REPRESENTATION_OWNER_KINDS = ['stored_unit', 'virtual_unit'] as const
/** `AtomicUnitRepresentationExposureState` — `apps/core/src/config/database.ts`. */
const REPRESENTATION_EXPOSURE_STATES = ['pending', 'active', 'stale', 'blocked', 'hidden'] as const
/** The projection's artifact vocabulary — `KnowledgeRetrievalTracePresentationService.ts`. */
const REPRESENTATION_ARTIFACT_STATUSES = [
  'none',
  'available',
  'superseded',
  'missing',
  'unreadable',
] as const
const REPRESENTATION_EMPTY_REASONS = [
  'unit_unknown',
  'capability_not_enabled',
  'store_absent',
  'store_unavailable',
  'no_bindings',
] as const
const REPRESENTATION_OMISSION_CODES = [
  'rollout_unreadable',
  'unit_unverified',
  'representation_store_absent',
  'representation_store_unavailable',
  'binding_invalid',
] as const

function messageAt(catalogue: Record<string, unknown>, key: string): unknown {
  return key
    .split('.')
    .reduce<unknown>(
      (node, segment) =>
        node && typeof node === 'object' ? (node as Record<string, unknown>)[segment] : undefined,
      catalogue
    )
}

function expectTranslatedKey(key: string | null) {
  expect(key).not.toBeNull()
  for (const catalogue of [enKnowledge, deKnowledge]) {
    const message = messageAt(catalogue as unknown as Record<string, unknown>, key as string)
    expect(typeof message).toBe('string')
    expect((message as string).length).toBeGreaterThan(0)
  }
}

describe('Atomic Unit representation vocabularies', () => {
  it.each(REPRESENTATION_OWNER_KINDS)('keys the owner kind %s in both catalogues', (code) => {
    expectTranslatedKey(representationOwnerKindKey(code))
  })

  it.each(REPRESENTATION_EXPOSURE_STATES)(
    'keys the exposure state %s in both catalogues',
    (code) => {
      expectTranslatedKey(representationExposureStateKey(code))
    }
  )

  it.each(REPRESENTATION_ARTIFACT_STATUSES)(
    'keys the artifact status %s in both catalogues',
    (code) => {
      expectTranslatedKey(representationArtifactStatusKey(code))
    }
  )

  it.each(REPRESENTATION_EMPTY_REASONS)('keys the empty reason %s in both catalogues', (code) => {
    expectTranslatedKey(representationEmptyReasonKey(code))
  })

  it.each(REPRESENTATION_OMISSION_CODES)('keys the omission %s in both catalogues', (code) => {
    expectTranslatedKey(representationOmissionKey(code))
  })

  it('covers each vocabulary exactly, with no member the map invented', () => {
    expect(Object.keys(REPRESENTATION_LABEL_KEYS.ownerKind).sort()).toEqual(
      [...REPRESENTATION_OWNER_KINDS].sort()
    )
    expect(Object.keys(REPRESENTATION_LABEL_KEYS.exposureState).sort()).toEqual(
      [...REPRESENTATION_EXPOSURE_STATES].sort()
    )
    expect(Object.keys(REPRESENTATION_LABEL_KEYS.artifactStatus).sort()).toEqual(
      [...REPRESENTATION_ARTIFACT_STATUSES].sort()
    )
    expect(Object.keys(REPRESENTATION_LABEL_KEYS.emptyReason).sort()).toEqual(
      [...REPRESENTATION_EMPTY_REASONS].sort()
    )
    expect(Object.keys(REPRESENTATION_LABEL_KEYS.omission).sort()).toEqual(
      [...REPRESENTATION_OMISSION_CODES].sort()
    )
  })

  it('returns null for a code it does not know, so the caller can show it verbatim', () => {
    expect(representationOwnerKindKey('holographic_unit')).toBeNull()
    expect(representationExposureStateKey('quantum')).toBeNull()
    expect(representationEmptyReasonKey(null)).toBeNull()
  })

  it('summarises an embedding revision as model and dimensionality, and null when there is none', () => {
    expect(embeddingRevisionSummary({ model: 'jina-embeddings-v3', dimensions: 1024 })).toBe(
      'jina-embeddings-v3 · 1024'
    )
    expect(embeddingRevisionSummary({ model: 'jina-embeddings-v3', dimensions: null })).toBe(
      'jina-embeddings-v3'
    )
    expect(embeddingRevisionSummary(null)).toBeNull()
    expect(embeddingRevisionSummary({ model: '  ', dimensions: 1024 })).toBeNull()
  })
})
