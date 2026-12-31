import { createHash } from 'node:crypto'

import {
  CHAT_ATOMIC_UNIT_SOURCE_ADAPTER_VERSION,
  CHAT_ATOMIC_UNIT_SOURCE_FAMILY_REGISTRY_VERSION,
} from '../chat/ChatAtomicUnitMaterializationContract'

export const SEMANTIC_SOURCE_ADMISSION_CHECKPOINT_SCHEMA =
  'sara.semantic-source-admission-checkpoint.v1' as const
export const TENANT_WIDE_SEMANTIC_WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000' as const
export const CHAT_SOURCE_ADMISSION_POLICY_REVISION = 'chat-explicit-user-only.v1' as const

const CHAT_SOURCE_ADMISSION_POLICY_PAYLOAD = Object.freeze({
  schema: 'sara.semantic-source-admission-policy.v1',
  source_family_registry: CHAT_ATOMIC_UNIT_SOURCE_FAMILY_REGISTRY_VERSION,
  source_family: 'chat',
  source_adapter: CHAT_ATOMIC_UNIT_SOURCE_ADAPTER_VERSION,
  policy: CHAT_SOURCE_ADMISSION_POLICY_REVISION,
})

export const CHAT_SOURCE_ADMISSION_POLICY_HASH = createHash('sha256')
  .update(JSON.stringify(CHAT_SOURCE_ADMISSION_POLICY_PAYLOAD))
  .digest('hex')

export const SEMANTIC_SOURCE_COVERAGE_STATES = [
  'idle',
  'scanning',
  'current',
  'coverage_expanding',
  'stale_reprocess_required',
  'partial',
  'blocked',
  'failed',
  'invalidating',
  'paused',
  'cancelled',
] as const

export const SEMANTIC_SOURCE_POLICY_CHANGE_KINDS = [
  'none',
  'contraction',
  'expansion',
  'profile_change',
] as const

export const SEMANTIC_SOURCE_CONTROL_STATES = ['active', 'paused', 'cancel_requested'] as const

export const SEMANTIC_SOURCE_PROVIDER_CURSOR_STATES = [
  'not_applicable',
  'available',
  'exhausted',
  'blocked',
] as const

export type SemanticSourceCoverageState = (typeof SEMANTIC_SOURCE_COVERAGE_STATES)[number]
export type SemanticSourcePolicyChangeKind = (typeof SEMANTIC_SOURCE_POLICY_CHANGE_KINDS)[number]
export type SemanticSourceControlState = (typeof SEMANTIC_SOURCE_CONTROL_STATES)[number]
export type SemanticSourceProviderCursorState =
  (typeof SEMANTIC_SOURCE_PROVIDER_CURSOR_STATES)[number]

/**
 * The gap-code vocabulary `semantic_source_admission_checkpoint.gap_codes` carries for source
 * discovery.
 *
 * A gap code names what is not yet covered, so it is also the field a reader queries to tell a
 * checkpoint that is merely busy from one that is waiting, failed, or recovering. They live here
 * rather than next to any single writer because the discovery executor, the historical backfill
 * claim and the stuck-cursor recovery claim all write and clear the same strings, and a second
 * spelling of one of them would silently disable a claim.
 */
export const SOURCE_DISCOVERY_PENDING_GAP_CODE = 'source_discovery_pending' as const
export const SOURCE_DISCOVERY_FAILED_GAP_CODE = 'source_discovery_failed' as const
export const HISTORICAL_DISCOVERY_INCOMPLETE_GAP_CODE =
  'historical_source_discovery_incomplete' as const
/**
 * Written by `AtomicUnitSourceDiscoveryRecoveryService` when it discards a stuck cursor.
 *
 * It is the field the recovery is visible in. Between the claim and the next drained window the
 * checkpoint is `coverage_state = 'scanning'` like any other busy checkpoint, so without this code
 * a reopened window is indistinguishable from an ordinary scan — which is exactly the condition
 * that let a dead family look alive for four days. `finishScan` clears it, so the code is present
 * for as long as the recovery is unproven and gone once the reopened window actually drains.
 */
export const SOURCE_DISCOVERY_CURSOR_RESET_GAP_CODE = 'source_discovery_cursor_reset' as const
