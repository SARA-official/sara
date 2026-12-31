import { createHash } from 'node:crypto'

import { AI_WORKLOAD_CATALOG_VERSION } from '../../ai-runtime/workloads/catalog'
import {
  PREPARATION_LANE_REGISTRY_HASH,
  PREPARATION_LANE_REGISTRY_VERSION,
} from '../prepared-work/PreparationLaneRegistry'

export const CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID =
  'atomic-units.chat-explicit-materialization' as const
export const CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION = '1.0.0' as const
export const CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID =
  'chat-explicit-materialization.v1' as const
export const CHAT_ATOMIC_UNIT_MATERIALIZATION_IDEMPOTENCY_PREFIX =
  'chat-explicit-materialization:' as const
/**
 * Extractor prompt identity. `v2` additionally lets the model name the object an assertion is
 * ABOUT (`about: { kind, name }`); the server, never the model, resolves that name to an
 * `object_ref` and binds the unit's subject to it.
 *
 * `v3` adds the person-knowledge categories (`person.relation`, `person.attribute`,
 * `person.biography_event`, `person.style_note`). The first live probe of v2 could only ever
 * produce work state — a wiki page asking "who is Nora" got back "what is Fabian working on" —
 * because the vocabulary held nothing else. These categories require `about`, and
 * `person.biography_event` may carry the time the user stated, which the server compiles into the
 * assertion's valid time. Everything stays user-explicit; nothing here lets the model infer.
 *
 * `v4` gives chat the two owner-ruled rules email received (the
 * "chat validity-window parity" follow-up): time-bound statements ("am Montag", "diese Woche")
 * resolve `valid_from`/`valid_until` as whole calendar days from the user message's stated time,
 * compiled server-side into Europe/Vienna whole-day `valid_time` via the shared
 * `compileWholeDayValidityWindow`; and every summary must be self-contained — referents resolved
 * from the conversation, or the statement is not proposed.
 *
 * `v5` preserves full source/context and every proposal, and reports unsupported statements
 * explicitly instead of discarding facts that do not fit the ontology. Invalid or truncated
 * provider output and unresolved materialization keep source completeness open.
 *
 * `v6` starts a fresh candidate lifetime at materialization while preserving historical source
 * observations. Its new producer generation does not renew expired records from earlier versions.
 *
 * This identifier is deliberately NOT the capability version: the rollout grant for
 * `atomic-units.chat-explicit-materialization` is stored per capability VERSION, so bumping
 * `CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION` would silently disable every tenant that
 * already has a `default` decision. The prompt identifier feeds both the processing revision and
 * compiler producer identity, allowing canonical re-admission under a new generation. It does not
 * itself rescan already drained historical discovery windows.
 */
export const CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION =
  'chat-explicit-materialization-extractor.v14' as const
export const CHAT_ATOMIC_UNIT_MATERIALIZATION_ARTIFACT_SCHEMA =
  'sara.prepared-atomic-unit-chat-materialization-artifact.v1' as const
export const CHAT_ATOMIC_UNIT_SOURCE_FAMILY_REGISTRY_VERSION =
  'atomic-unit-source-families.v1' as const
export const CHAT_ATOMIC_UNIT_SOURCE_ADAPTER_VERSION = 'chat-terminal-turn.v1' as const

/**
 * Exact extraction-generation identity for the current chat materializer.
 * Provider/model selection remains owned by the named runtime profile; its
 * catalog/runtime key is part of this digest and profile changes must create a
 * new contract revision before historical reprocessing is enabled.
 */
export const CHAT_ATOMIC_UNIT_PROCESSING_REVISION = createHash('sha256')
  .update(
    JSON.stringify({
      source_family_registry: CHAT_ATOMIC_UNIT_SOURCE_FAMILY_REGISTRY_VERSION,
      adapter: CHAT_ATOMIC_UNIT_SOURCE_ADAPTER_VERSION,
      extractor: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION,
      continuation_partition: 'chat-source-grapheme-boundary.v1',
      lifecycle_continuation: 'chat-incomplete-span-continuation.v1',
      profile: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
      policy: 'chat-explicit-user-only.v1',
      preparation_lane_registry: {
        version: PREPARATION_LANE_REGISTRY_VERSION,
        hash: PREPARATION_LANE_REGISTRY_HASH,
      },
      workload_catalog: AI_WORKLOAD_CATALOG_VERSION,
      runtime_profile: 'knowledge.generation',
    })
  )
  .digest('hex')

export type ChatAtomicUnitMaterializationDispatchResult =
  | {
      readonly status: 'queued'
      readonly preparedJobId: string
      readonly idempotent: boolean
    }
  | {
      readonly status: 'skipped'
      readonly reason:
        | 'missing_actor'
        | 'source_not_registered'
        | 'source_generation_changed'
        | 'thread_archived'
        | 'source_policy_blocked'
        | 'capability_disabled'
        | 'memory_pass_owns_knowledge'
    }
  | { readonly status: 'failed'; readonly reason: string }
