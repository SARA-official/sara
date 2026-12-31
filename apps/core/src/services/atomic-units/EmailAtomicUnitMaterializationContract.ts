import { createHash } from 'node:crypto'

import { AI_WORKLOAD_CATALOG_VERSION } from '../../ai-runtime/workloads/catalog'
import {
  PREPARATION_LANE_REGISTRY_HASH,
  PREPARATION_LANE_REGISTRY_VERSION,
} from '../prepared-work/PreparationLaneRegistry'
import {
  EMAIL_VISUAL_PRODUCER_KEY,
  EMAIL_VISUAL_PRODUCER_VERSION,
} from '../prepared-work/GovernedEmailAtomicUnitPolicy'
import {
  EMAIL_ATOMIC_UNIT_EXTRACTION_MAX_OUTPUT_TOKENS_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY,
} from '../semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'

export * from '../semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'

// Preserve the source owner's exact schema binding through the reviewed consumer seam.
export {
  EmailSourceContinuationSchema,
  type EmailExtractionContinuation,
  type EmailSourceContinuation,
} from '../semantic-memory/sources/EmailSemanticSourceContracts'

export const EMAIL_ATOMIC_UNIT_SOURCE_FAMILY_REGISTRY_VERSION =
  'atomic-unit-source-families.v1' as const
export const EMAIL_ATOMIC_UNIT_SOURCE_ADAPTER_VERSION_BY_FAMILY = Object.freeze({
  email_message: 'email-message-semantic-source-adapter.v1',
  email_thread: 'email-thread-semantic-source-adapter.v1',
  email_attachment: 'email-attachment-semantic-source-adapter.v1',
})
// v2: `email.pending_action` gained its `action.v1` qualifier schema in the Atomic label
// registry (the email compiler always emitted it; the registry entry was the gap). Vocabulary is
// generation identity, so the bump moves EMAIL_ATOMIC_UNIT_PROCESSING_REVISION and re-admits
// every email source under fresh idempotency keys -- same rule as the output budget.
// v3 (quality wave 2): the shared person.* human-knowledge vocabulary became extractable from
// emails (deterministic sender binding to the Contact, thread fallback), the envelope moved to a
// bounded multi-proposal shape, and reconciliation FINGERPRINT_COLLISION became a per-candidate
// skip. Same rule: vocabulary and output contract are generation identity.
// v4: every person.* candidate now carries the about-subject as a
// `person_subject.v1` qualifier instead of the empty set, and the label registry admits it.
// The compiled candidate shape is part of the output contract, so it is generation identity too.
export const EMAIL_ATOMIC_UNIT_MATERIALIZATION_POLICY_VERSION =
  'email-atomic-unit-materialization.v4' as const
export const EMAIL_ATOMIC_UNIT_RUNTIME_PROFILE = 'knowledge.generation' as const
export const EMAIL_ATOMIC_UNIT_EXTRACTOR_IDENTITY_BY_FAMILY = Object.freeze({
  email_message: Object.freeze({
    kind: 'model_prompt' as const,
    version: EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY.email_message,
  }),
  email_thread: Object.freeze({
    kind: 'model_prompt' as const,
    version: EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY.email_thread,
  }),
  email_attachment: Object.freeze({
    kind: 'deterministic' as const,
    key: EMAIL_VISUAL_PRODUCER_KEY,
    version: EMAIL_VISUAL_PRODUCER_VERSION,
  }),
})

/**
 * Exact generation identity for all email Atomic Unit materialization families.
 * Family-specific admission policy hashes remain an additional generation fence;
 * changing any shared extraction component deliberately invalidates every family.
 */
export const EMAIL_ATOMIC_UNIT_PROCESSING_REVISION = createHash('sha256')
  .update(
    JSON.stringify({
      source_family_registry: EMAIL_ATOMIC_UNIT_SOURCE_FAMILY_REGISTRY_VERSION,
      adapter: EMAIL_ATOMIC_UNIT_SOURCE_ADAPTER_VERSION_BY_FAMILY,
      extractor: EMAIL_ATOMIC_UNIT_EXTRACTOR_IDENTITY_BY_FAMILY,
      profile: EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY,
      policy: EMAIL_ATOMIC_UNIT_MATERIALIZATION_POLICY_VERSION,
      preparation_lane_registry: {
        version: PREPARATION_LANE_REGISTRY_VERSION,
        hash: PREPARATION_LANE_REGISTRY_HASH,
      },
      workload_catalog: AI_WORKLOAD_CATALOG_VERSION,
      runtime_profile: EMAIL_ATOMIC_UNIT_RUNTIME_PROFILE,
      // Output truncation changes what a generation contains, so the budget is generation
      // identity: raising it deliberately re-admits every email source under
      // fresh idempotency keys instead of leaving truncated-abstention settlements authoritative.
      extraction_output_budget: EMAIL_ATOMIC_UNIT_EXTRACTION_MAX_OUTPUT_TOKENS_BY_FAMILY,
    })
  )
  .digest('hex')
