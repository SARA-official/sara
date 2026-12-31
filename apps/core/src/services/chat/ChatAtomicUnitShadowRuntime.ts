import { sql, type Kysely, type Selectable } from 'kysely'

import type { Database } from '../../config/database'
import {
  AtomicUnitCandidateRecordFactory,
  type AtomicUnitCandidateRecordFactoryInput,
  type ResolvedAtomicUnitSourceContext,
} from '../atomic-units/AtomicUnitCandidateRecordFactory'
import {
  AtomicUnitChatPilotService,
  type AtomicUnitChatPilotSourceReader,
  type AtomicUnitChatTerminalArtifactFence,
  type AtomicUnitChatUserMessageFence,
} from '../atomic-units/AtomicUnitChatPilotService'
import { AtomicUnitToolBrokerDecisionStore } from '../atomic-units/AtomicUnitRolloutDecisionStore'
import { AtomicUnitRolloutService } from '../atomic-units/AtomicUnitRolloutService'
import { createAtomicUnitFingerprintRuntime } from '../atomic-units/AtomicUnitRuntimeFactory'
import {
  AtomicUnitStore,
  KyselyAtomicUnitPersistenceAdapter,
  type AtomicObjectRef,
  type AtomicUnitCandidateRecord,
  type SourcePolicySnapshot,
} from '../atomic-units/AtomicUnitStore'
import {
  evidenceRefAddress,
  objectRefAddress,
  type AtomicEvidenceRefV1,
  type AtomicUnitCandidateV1,
  type ObjectRef,
} from '../atomic-units/AtomicUnitTypes'
import { ToolBrokerRolloutService } from '../../toolbroker/rollout/ToolBrokerRolloutService'
import {
  ChatAtomicUnitShadowHookService,
  type ChatAtomicUnitShadowDelivery,
} from './ChatAtomicUnitShadowHookService'

type AtomicPersistenceDatabase = ConstructorParameters<typeof KyselyAtomicUnitPersistenceAdapter>[0]
type ObjectRefRow = Selectable<Database['object_ref']>

interface ChatAtomicUnitRuntimeComponents {
  readonly factory: AtomicUnitCandidateRecordFactory
  readonly store: AtomicUnitStore
  readonly fingerprints: ReturnType<typeof createAtomicUnitFingerprintRuntime>['fingerprints']
  ensureTenantKey(tenantId: string): Promise<void>
}

/**
 * Production AU2 chat bridge. It reads only canonical chat/runtime rows and
 * already-registered object refs; it never parses prose or creates source
 * objects while finalizing a reply.
 */
export class ChatAtomicUnitShadowRuntime {
  private runtime: ChatAtomicUnitRuntimeComponents | null = null
  private readonly sources: KyselyChatAtomicUnitSourceReader
  private readonly hook: ChatAtomicUnitShadowHookService

  constructor(private readonly db: Kysely<Database>) {
    const rollout = new AtomicUnitRolloutService(
      new AtomicUnitToolBrokerDecisionStore(new ToolBrokerRolloutService(db as any))
    )
    this.sources = new KyselyChatAtomicUnitSourceReader(db)
    const pilot = new AtomicUnitChatPilotService(
      rollout,
      this.sources,
      {
        create: (input) => this.createCandidateRecord(input),
      },
      {
        intakeCandidate: (candidate) => this.intakeCandidate(candidate),
      }
    )
    this.hook = new ChatAtomicUnitShadowHookService(rollout, pilot)
  }

  dispatch(input: { readonly delivery: ChatAtomicUnitShadowDelivery; readonly payload: unknown }) {
    return this.hook.dispatch(input)
  }

  private async createCandidateRecord(
    input: AtomicUnitCandidateRecordFactoryInput
  ): Promise<AtomicUnitCandidateRecord> {
    const runtime = await this.getRuntime(input.tenantId)
    const semanticFingerprint = await runtime.fingerprints.semanticFingerprint({
      tenantId: input.tenantId,
      workspaceKey: input.workspaceKey,
      primaryScope: input.candidate.scopes.primary,
      meaning: input.candidate.meaning,
    })
    return runtime.factory.create({
      ...input,
      candidate: {
        ...input.candidate,
        semantic_fingerprint: semanticFingerprint.value,
      },
    })
  }

  private async intakeCandidate(
    candidate: AtomicUnitCandidateRecord
  ): Promise<AtomicUnitCandidateRecord> {
    const runtime = await this.getRuntime(candidate.tenantId)
    return runtime.store.intakeCandidate(candidate)
  }

  private async getRuntime(tenantId: string): Promise<ChatAtomicUnitRuntimeComponents> {
    if (!this.runtime) {
      const fingerprintRuntime = createAtomicUnitFingerprintRuntime(this.db)
      const adapter = new KyselyAtomicUnitPersistenceAdapter(
        this.db as unknown as AtomicPersistenceDatabase,
        {
          readSourcePolicy: ({ tenantId: boundaryTenantId, source }) =>
            this.sources.readSourcePolicy(boundaryTenantId, source.object.objectRefId),
          readOriginFence: ({ candidate }) => this.sources.readOriginFence(candidate),
        }
      )
      this.runtime = {
        fingerprints: fingerprintRuntime.fingerprints,
        factory: new AtomicUnitCandidateRecordFactory(fingerprintRuntime.fingerprints),
        store: new AtomicUnitStore(adapter),
        ensureTenantKey: (boundaryTenantId) => fingerprintRuntime.ensureTenantKey(boundaryTenantId),
      }
    }
    await this.runtime.ensureTenantKey(tenantId)
    return this.runtime
  }
}

export function createChatAtomicUnitShadowHook(db: Kysely<Database>) {
  return new ChatAtomicUnitShadowRuntime(db)
}

export class KyselyChatAtomicUnitSourceReader implements AtomicUnitChatPilotSourceReader {
  constructor(private readonly db: Kysely<Database>) {}

  async getUserMessageFence(input: {
    tenant_id: string
    thread_id: string
    message_id: string
  }): Promise<Readonly<AtomicUnitChatUserMessageFence> | null> {
    const row = await this.db
      .selectFrom('chat_messages as message')
      .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
      .select([
        'message.id',
        'message.role',
        'message.ai_context_enabled',
        'message.ai_context_toggled_at',
        'message.ai_context_toggled_by',
        'thread.id as thread_id',
        'thread.tenant_id',
        'thread.is_archived',
      ])
      .where('thread.tenant_id', '=', input.tenant_id)
      .where('thread.id', '=', input.thread_id)
      .where('message.id', '=', input.message_id)
      .where(sql<boolean>`message.deleted_at IS NULL`)
      .executeTakeFirst()
    if (!row) return null
    return {
      tenant_id: row.tenant_id,
      thread_id: row.thread_id,
      message_id: row.id,
      role: row.role,
      persisted: true,
      current: !row.is_archived,
      deleted: false,
      invalidated: false,
      context_inclusion: contextInclusion(row),
    }
  }

  async getTerminalArtifactFence(input: {
    tenant_id: string
    thread_id: string
    message_id: string | null
    turn_id: string
    run_id: string
    terminal_artifact_id: string
  }): Promise<Readonly<AtomicUnitChatTerminalArtifactFence> | null> {
    if (input.terminal_artifact_id !== input.turn_id) return null
    const row = await this.db
      .selectFrom('chat_turn as turn')
      .innerJoin('chat_threads as thread', (join) =>
        join
          .onRef('thread.id', '=', 'turn.thread_id')
          .onRef('thread.tenant_id', '=', 'turn.tenant_id')
      )
      .leftJoin('chat_messages as message', 'message.id', 'turn.final_message_id')
      .select([
        'turn.id',
        'turn.tenant_id',
        'turn.thread_id',
        'turn.status',
        'turn.terminal_reason',
        'turn.final_message_id',
        'turn.cancel_requested_at',
        'turn.completed_at',
        'thread.is_archived',
        'message.id as message_id',
        'message.agent_session_run_id',
        'message.ai_context_enabled',
        'message.ai_context_toggled_at',
        'message.ai_context_toggled_by',
      ])
      .where('turn.tenant_id', '=', input.tenant_id)
      .where('turn.thread_id', '=', input.thread_id)
      .where('turn.id', '=', input.turn_id)
      .executeTakeFirst()
    if (!row || row.message_id !== input.message_id || row.agent_session_run_id !== input.run_id) {
      return null
    }
    const state = terminalState(row.status, row.terminal_reason)
    const completedAt = row.completed_at?.getTime() ?? 0
    return {
      tenant_id: row.tenant_id,
      thread_id: row.thread_id,
      message_id: row.message_id,
      turn_id: row.id,
      run_id: input.run_id,
      terminal_artifact_id: row.id,
      state,
      exactly_once:
        state === 'completed' &&
        row.final_message_id === row.message_id &&
        row.terminal_reason === 'assistant_reply_persisted',
      current: !row.is_archived,
      superseded: false,
      invalidated: false,
      terminal_sequence: 1,
      cancellation_version: row.cancel_requested_at ? 1 : 0,
      ownership_epoch: completedAt,
      context_inclusion: contextInclusion(row),
    }
  }

  async getCandidateValidationContext(input: {
    tenant_id: string
    candidate: Readonly<AtomicUnitCandidateV1>
  }) {
    const refs = candidateObjectRefs(input.candidate)
    const resolved = await Promise.all(refs.map((ref) => this.resolveObjectRef(ref)))
    const allResolved = resolved.every(Boolean)
    const evidencePairs = await Promise.all(
      [...input.candidate.source_refs, ...input.candidate.evidence_refs].map(async (ref) => {
        const context = await this.resolveSourceContext(ref, 'evidence')
        return context
          ? ([
              evidenceRefAddress(ref),
              {
                source_class:
                  input.candidate.reason_code === 'explicit_source_statement'
                    ? ('user_explicit' as const)
                    : ('model_inferred' as const),
                freshness: 'current' as const,
                source_lineage: context.sourceHash,
                no_ai_usage: context.noAiUsage,
                locator_valid: true,
              },
            ] as const)
          : null
      })
    )
    const evidence = Object.fromEntries(
      evidencePairs.filter((pair): pair is NonNullable<typeof pair> => Boolean(pair))
    )
    const evidenceComplete = Object.keys(evidence).length === evidencePairs.length
    return {
      subject_resolution: allResolved ? ('resolved' as const) : ('missing' as const),
      scope_resolution: allResolved ? ('resolved' as const) : ('missing' as const),
      known_refs: new Set(refs.map(objectRefAddress)),
      evidence,
      coverage: evidenceComplete ? ('complete' as const) : ('partial' as const),
      confirmation:
        input.candidate.reason_code === 'explicit_source_statement'
          ? ('user_confirmed' as const)
          : ('unreviewed' as const),
      temporal_applicability: 'current' as const,
      actor_competent: input.candidate.reason_code === 'explicit_source_statement',
      policy_gate_satisfied: allResolved && evidenceComplete,
      authority_tied: false,
      canonical_state_current: false,
    }
  }

  async resolveObjectRef(ref: ObjectRef): Promise<AtomicObjectRef | undefined> {
    const row = await this.db
      .selectFrom('object_ref')
      .select(['id', 'object_type', 'object_id'])
      .where('tenant_id', '=', ref.tenant_id)
      .where('object_type', '=', ref.object_type)
      .where('object_id', '=', ref.object_id)
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .executeTakeFirst()
    if (!row || row.object_type !== ref.object_type || row.object_id !== ref.object_id) {
      return undefined
    }
    return { objectRefId: row.id, objectType: ref.object_type, objectId: ref.object_id }
  }

  async resolveSourceContext(
    ref: AtomicEvidenceRefV1,
    kind: 'source' | 'evidence'
  ): Promise<ResolvedAtomicUnitSourceContext | undefined> {
    const resolved = await this.resolveObjectRef(ref.object)
    if (!resolved) return undefined
    const row = await this.db
      .selectFrom('object_ref')
      .selectAll()
      .where('tenant_id', '=', ref.object.tenant_id)
      .where('id', '=', resolved.objectRefId)
      .executeTakeFirst()
    if (!row) return undefined
    return {
      sourceVersion: String(row.source_version),
      sourceHash: row.source_hash.toLowerCase(),
      observedAt: row.updated_at,
      sourceRole: kind === 'source' ? 'derivation' : 'terminal_artifact',
      policyVersion: 1,
      policySnapshot: sourcePolicySnapshot(row),
      exists: true,
      visible: row.deleted_at === null && !row.no_ai_usage,
      deleted: row.deleted_at !== null,
      noAiUsage: row.no_ai_usage,
      sensitivity: sourceSensitivity(row.privacy_flags),
      trustTier: sourceTrustTier(row.source_kind),
      visibilityScope: sourceVisibility(row.visibility_scope),
      allowedUse: ['candidate_generation', 'audit'],
    }
  }

  async readSourcePolicy(
    tenantId: string,
    objectRefId: string
  ): Promise<SourcePolicySnapshot | undefined> {
    const row = await this.db
      .selectFrom('object_ref')
      .select(['source_version', 'source_hash', 'deleted_at', 'no_ai_usage'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', objectRefId)
      .executeTakeFirst()
    if (!row) return undefined
    return {
      exists: true,
      visible: row.deleted_at === null && !row.no_ai_usage,
      noAiUsage: row.no_ai_usage,
      deleted: row.deleted_at !== null,
      sourceVersion: String(row.source_version),
      sourceHash: row.source_hash.toLowerCase(),
      policyVersion: 1,
    }
  }

  async readOriginFence(candidate: AtomicUnitCandidateRecord) {
    const fence = candidate.originFence
    const terminalArtifact = candidate.terminalArtifact
    if (
      !fence?.originRunId ||
      !fence.terminalArtifactId ||
      !terminalArtifact ||
      terminalArtifact.objectType !== 'chat_turn' ||
      terminalArtifact.objectRefId !== fence.terminalArtifactId
    ) {
      return undefined
    }
    const row = await this.db
      .selectFrom('chat_turn as turn')
      .leftJoin('chat_messages as message', 'message.id', 'turn.final_message_id')
      .select([
        'turn.id',
        'turn.status',
        'turn.terminal_reason',
        'turn.cancel_requested_at',
        'turn.completed_at',
        'message.agent_session_run_id',
      ])
      .where('turn.tenant_id', '=', candidate.tenantId)
      .where('turn.id', '=', terminalArtifact.objectId)
      .executeTakeFirst()
    if (
      !row ||
      row.status !== 'completed' ||
      row.terminal_reason !== 'assistant_reply_persisted' ||
      row.agent_session_run_id !== fence.originRunId ||
      !row.completed_at
    ) {
      return undefined
    }
    return {
      originRunId: fence.originRunId,
      terminalArtifactId: terminalArtifact.objectRefId,
      terminalSequence: 1,
      cancellationVersion: row.cancel_requested_at ? 1 : 0,
      ownershipEpoch: row.completed_at.getTime(),
    }
  }
}

function contextInclusion(row: {
  ai_context_enabled: boolean | null
  ai_context_toggled_at: Date | string | null
  ai_context_toggled_by: string | null
}) {
  return {
    enabled: row.ai_context_enabled !== false,
    toggled_at: row.ai_context_toggled_at
      ? new Date(row.ai_context_toggled_at).toISOString()
      : null,
    toggled_by: row.ai_context_toggled_by,
  }
}

function terminalState(
  status: Database['chat_turn']['status'],
  reason: string | null
): AtomicUnitChatTerminalArtifactFence['state'] {
  if (status === 'completed' && reason === 'assistant_reply_persisted') return 'completed'
  if (status === 'cancelled') return 'cancelled'
  if (status === 'failed') return reason?.includes('timeout') ? 'timed_out' : 'failed'
  return status === 'completed' ? 'stale' : 'non_terminal'
}

function candidateObjectRefs(candidate: Readonly<AtomicUnitCandidateV1>): ObjectRef[] {
  const refs = [
    candidate.meaning.subject,
    candidate.scopes.primary.ref,
    ...candidate.source_refs.map((ref) => ref.object),
    ...candidate.evidence_refs.map((ref) => ref.object),
    ...candidate.contradiction_refs.map((ref) => ref.object),
  ]
  if (candidate.origin_run) refs.push(candidate.origin_run)
  if (candidate.origin_turn) refs.push(candidate.origin_turn)
  if (candidate.terminal_artifact) refs.push(candidate.terminal_artifact)
  return [...new Map(refs.map((ref) => [objectRefAddress(ref), ref])).values()]
}

function sourcePolicySnapshot(row: ObjectRefRow): Readonly<Record<string, unknown>> {
  return {
    object_ref_id: row.id,
    source_version: row.source_version,
    source_hash: row.source_hash,
    visibility_scope: row.visibility_scope,
    no_ai_usage: row.no_ai_usage,
    deleted: row.deleted_at !== null,
  }
}

function sourceSensitivity(
  privacyFlags: Record<string, unknown>
): ResolvedAtomicUnitSourceContext['sensitivity'] {
  const value = privacyFlags?.sensitivity
  return value === 'sensitive' || value === 'restricted' ? value : 'internal'
}

function sourceVisibility(value: string): ResolvedAtomicUnitSourceContext['visibilityScope'] {
  return value === 'scope' || value === 'tenant' || value === 'restricted' || value === 'audit_only'
    ? value
    : 'restricted'
}

function sourceTrustTier(
  sourceKind: ObjectRefRow['source_kind']
): ResolvedAtomicUnitSourceContext['trustTier'] {
  if (sourceKind === 'system_created') return 'system'
  if (sourceKind === 'user_created') return 'first_party'
  if (sourceKind === 'provider_synced') return 'connected_provider'
  if (sourceKind === 'agent_created') return 'tenant_internal'
  if (sourceKind === 'imported') return 'external'
  return 'untrusted'
}
