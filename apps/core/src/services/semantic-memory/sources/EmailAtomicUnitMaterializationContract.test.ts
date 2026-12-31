import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { AI_WORKLOAD_CATALOG_VERSION } from '../../../ai-runtime/workloads/catalog'
import {
  PREPARATION_LANE_REGISTRY_HASH,
  PREPARATION_LANE_REGISTRY_VERSION,
} from '../../prepared-work/PreparationLaneRegistry'
import {
  EMAIL_ATOMIC_UNIT_EXTRACTION_MAX_OUTPUT_TOKENS_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_EXTRACTOR_IDENTITY_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_POLICY_VERSION,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
  EMAIL_ATOMIC_UNIT_RUNTIME_PROFILE,
  EMAIL_ATOMIC_UNIT_SOURCE_ADAPTER_VERSION_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_SOURCE_FAMILY_REGISTRY_VERSION,
  EmailSourceContinuationSchema,
} from '../../atomic-units/EmailAtomicUnitMaterializationContract'

import { EmailSourceContinuationSchema as sourceOwnerContinuationSchema } from './EmailSemanticSourceContracts'

describe('Email Atomic Unit materialization contract', () => {
  it('re-exports the exact source-owner continuation schema through the reviewed seam', () => {
    expect(EmailSourceContinuationSchema).toBe(sourceOwnerContinuationSchema)
  })
  it('freezes one capability identity per source family', () => {
    expect(EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY).toEqual({
      email_message: 'atomic-units.email-message-extraction',
      email_thread: 'atomic-units.email-thread-extraction',
      email_attachment: 'atomic-units.email-attachment-visual',
    })
    expect(EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION).toBe('1.0.0')
    expect(EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY).toEqual({
      email_message: 'email-message-extraction.v11',
      email_thread: 'email-thread-extraction.v10',
    })
    expect(EMAIL_ATOMIC_UNIT_EXTRACTOR_IDENTITY_BY_FAMILY.email_attachment).toEqual({
      kind: 'deterministic',
      key: 'email.attachment.visual-state',
      version: '1',
    })
  })

  it('derives the processing revision from every governed generation component', () => {
    const expected = createHash('sha256')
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
          extraction_output_budget: EMAIL_ATOMIC_UNIT_EXTRACTION_MAX_OUTPUT_TOKENS_BY_FAMILY,
        })
      )
      .digest('hex')

    expect(EMAIL_ATOMIC_UNIT_PROCESSING_REVISION).toMatch(/^[a-f0-9]{64}$/)
    expect(EMAIL_ATOMIC_UNIT_PROCESSING_REVISION).toBe(expected)
    expect(EMAIL_ATOMIC_UNIT_RUNTIME_PROFILE).toBe('knowledge.generation')

    for (const family of ['email_message', 'email_thread', 'email_attachment'] as const) {
      const currentIdentity = EMAIL_ATOMIC_UNIT_EXTRACTOR_IDENTITY_BY_FAMILY[family]
      const changed = createHash('sha256')
        .update(
          JSON.stringify({
            source_family_registry: EMAIL_ATOMIC_UNIT_SOURCE_FAMILY_REGISTRY_VERSION,
            adapter: EMAIL_ATOMIC_UNIT_SOURCE_ADAPTER_VERSION_BY_FAMILY,
            extractor: {
              ...EMAIL_ATOMIC_UNIT_EXTRACTOR_IDENTITY_BY_FAMILY,
              [family]: { ...currentIdentity, version: `${currentIdentity.version}.changed` },
            },
            profile: EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY,
            policy: EMAIL_ATOMIC_UNIT_MATERIALIZATION_POLICY_VERSION,
            preparation_lane_registry: {
              version: PREPARATION_LANE_REGISTRY_VERSION,
              hash: PREPARATION_LANE_REGISTRY_HASH,
            },
            workload_catalog: AI_WORKLOAD_CATALOG_VERSION,
            runtime_profile: EMAIL_ATOMIC_UNIT_RUNTIME_PROFILE,
            extraction_output_budget: EMAIL_ATOMIC_UNIT_EXTRACTION_MAX_OUTPUT_TOKENS_BY_FAMILY,
          })
        )
        .digest('hex')

      expect(changed).not.toBe(EMAIL_ATOMIC_UNIT_PROCESSING_REVISION)
    }
  })

  it('treats the provider output budget as generation identity', () => {
    // Ledger issues 0803/0806 sized the single-proposal v1 budget from measurement; 0814 resized
    // it for the multi-proposal v2 prompt (person layer, validity windows) — the calibration
    // notes live on EMAIL_ATOMIC_UNIT_EXTRACTION_MAX_OUTPUT_TOKENS_BY_FAMILY itself. A budget
    // change moves the processing revision so every email source is re-admitted under fresh
    // idempotency keys.
    expect(EMAIL_ATOMIC_UNIT_EXTRACTION_MAX_OUTPUT_TOKENS_BY_FAMILY).toEqual({
      email_message: 32_000,
      email_thread: 32_000,
    })
    const changedBudget = createHash('sha256')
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
          extraction_output_budget: {
            ...EMAIL_ATOMIC_UNIT_EXTRACTION_MAX_OUTPUT_TOKENS_BY_FAMILY,
            email_message:
              EMAIL_ATOMIC_UNIT_EXTRACTION_MAX_OUTPUT_TOKENS_BY_FAMILY.email_message + 1,
          },
        })
      )
      .digest('hex')
    expect(changedBudget).not.toBe(EMAIL_ATOMIC_UNIT_PROCESSING_REVISION)
  })
})
