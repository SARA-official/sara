import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import { getDatabase } from '../../config/database'
import {
  TOOL_BROKER_WRITE_COMMAND_SCHEMA,
  TOOL_BROKER_WRITE_PROPOSAL_SCHEMA,
  toolBrokerWriteMechanicsSchema,
  hashToolBrokerWriteValue,
  type ToolBrokerGovernedWriteResult,
  type ToolBrokerWriteMechanics,
  type ToolBrokerResolvedWriteProposalInput,
  type ToolBrokerWriteActor,
  type ToolBrokerWriteCommandArtifact,
  type ToolBrokerWritePolicySnapshot,
  type ToolBrokerWriteProposalArtifact,
} from './contracts'
import { ToolBrokerWriteError } from './errors'

type Db = Kysely<any>
type Trx = Transaction<any>

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? null)}::jsonb`
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function actorFromColumns(type: unknown, id: unknown): ToolBrokerWriteActor | null {
  if ((type === 'human' || type === 'agent' || type === 'system') && typeof id === 'string') {
    return { type, id }
  }
  return null
}

function proposalConnectionId(row: any, mechanics: ToolBrokerWriteMechanics): string {
  if (mechanics.kind === 'connector_binding') {
    if (row.connection_id !== mechanics.legacy_connection_id) {
      throw new ToolBrokerWriteError(
        'WRITE_ARTIFACT_INVALID',
        'The connector binding does not match the proposal legacy connection reference.'
      )
    }
    return mechanics.connection_id
  }
  if (row.connection_id !== mechanics.connection_id) {
    throw new ToolBrokerWriteError(
      'WRITE_ARTIFACT_INVALID',
      'The historical uconnector mechanics do not match the proposal connection reference.'
    )
  }
  return row.connection_id
}

function mapProposal(row: any, mechanics: ToolBrokerWriteMechanics): ToolBrokerWriteProposalArtifact {
  return {
    schema: TOOL_BROKER_WRITE_PROPOSAL_SCHEMA,
    id: row.id,
    tenant_id: row.tenant_id,
    created_by: { type: row.created_by_type, id: row.created_by_id },
    origin: row.origin_json,
    capability: {
      id: row.capability_id,
      version: row.capability_version,
      graph_snapshot_id: row.capability_graph_snapshot_id,
      graph_hash: row.capability_graph_hash,
    },
    target: {
      provider_key: row.provider_key,
      connection_id: proposalConnectionId(row, mechanics),
      resource_key: row.resource_key,
      action_key: row.action_key,
    },
    risk: row.risk_class,
    confirmation_policy: row.confirmation_policy_json,
    status: row.status,
    parameters: row.parameters_json,
    preconditions: row.preconditions_json,
    preview: row.preview_json,
    idempotency_key: row.idempotency_key,
    proposal_hash: row.proposal_hash,
    expires_at: iso(row.expires_at)!,
    confirmed_by: actorFromColumns(row.confirmed_by_type, row.confirmed_by_id),
    confirmed_at: iso(row.confirmed_at),
    cancelled_by: actorFromColumns(row.cancelled_by_type, row.cancelled_by_id),
    cancelled_at: iso(row.cancelled_at),
    created_at: iso(row.created_at)!,
    updated_at: iso(row.updated_at)!,
  }
}

function mapCommand(row: any): ToolBrokerWriteCommandArtifact {
  return {
    schema: TOOL_BROKER_WRITE_COMMAND_SCHEMA,
    id: row.id,
    tenant_id: row.tenant_id,
    proposal_id: row.proposal_id,
    status: row.status,
    idempotency_key: row.idempotency_key,
    command_hash: row.command_hash,
    action_log_id: row.action_log_id,
    trace_id: row.trace_id,
    result: row.result_json,
    error: row.error_json,
    provider_request_started_at: iso(row.provider_request_started_at),
    completed_at: iso(row.completed_at),
    created_at: iso(row.created_at)!,
    updated_at: iso(row.updated_at)!,
  }
}

export interface StoredToolBrokerWriteBundle {
  proposal: ToolBrokerWriteProposalArtifact
  command: ToolBrokerWriteCommandArtifact | null
  mechanics: ToolBrokerWriteMechanics
}

export interface CreateStoredWriteProposalInput {
  id: string
  resolved: ToolBrokerResolvedWriteProposalInput
  policy: ToolBrokerWritePolicySnapshot
  createdAt: Date
  expiresAt: Date
  proposalHash: string
  parametersHash: string
  preconditionsHash: string
  previewHash: string
  mechanicsHash: string
}

export type ClaimToolBrokerWriteResult =
  | {
      kind: 'claimed'
      bundle: StoredToolBrokerWriteBundle
      actionLogId: string
      traceId: string
    }
  | { kind: 'replay'; bundle: StoredToolBrokerWriteBundle }
  | { kind: 'in_progress'; bundle: StoredToolBrokerWriteBundle }
  | { kind: 'terminal'; bundle: StoredToolBrokerWriteBundle }

export interface ToolBrokerWriteArtifactRepository {
  create(input: CreateStoredWriteProposalInput): Promise<StoredToolBrokerWriteBundle>
  get(tenantId: string, proposalId: string): Promise<StoredToolBrokerWriteBundle | null>
  confirm(input: {
    tenantId: string
    proposalId: string
    expectedProposalHash: string
    actor: ToolBrokerWriteActor
    now: Date
  }): Promise<StoredToolBrokerWriteBundle>
  cancel(input: {
    tenantId: string
    proposalId: string
    actor: ToolBrokerWriteActor
    now: Date
  }): Promise<StoredToolBrokerWriteBundle>
  expire(input: {
    tenantId: string
    proposalId: string
    now: Date
  }): Promise<StoredToolBrokerWriteBundle>
  markStale(input: {
    tenantId: string
    proposalId: string
    issues: Array<Record<string, unknown>>
    now: Date
  }): Promise<StoredToolBrokerWriteBundle>
  recoverStaleExecution(input: {
    tenantId: string
    proposalId: string
    now: Date
    executionTimeoutMs: number
  }): Promise<StoredToolBrokerWriteBundle | null>
  claim(input: {
    tenantId: string
    proposalId: string
    executionActor: ToolBrokerWriteActor
    hatId: string
    now: Date
  }): Promise<ClaimToolBrokerWriteResult>
  finalize(input: {
    tenantId: string
    proposalId: string
    actionLogId: string
    traceId: string
    result: ToolBrokerGovernedWriteResult
    now: Date
  }): Promise<StoredToolBrokerWriteBundle>
}

export class ToolBrokerWriteArtifactStore implements ToolBrokerWriteArtifactRepository {
  constructor(private readonly db: Db = getDatabase() as any) {}

  private async getInDb(
    db: Db | Trx,
    tenantId: string,
    proposalId: string,
    lock = false
  ): Promise<StoredToolBrokerWriteBundle | null> {
    let proposalQuery = (db as any)
      .selectFrom('tool_broker_write_proposal')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', proposalId)
    if (lock) proposalQuery = proposalQuery.forUpdate()
    const proposalRow = await proposalQuery.executeTakeFirst()
    if (!proposalRow) return null

    let commandQuery = (db as any)
      .selectFrom('tool_broker_write_command')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('proposal_id', '=', proposalId)
    if (lock) commandQuery = commandQuery.forUpdate()
    const commandRow = await commandQuery.executeTakeFirst()
    const mechanics = toolBrokerWriteMechanicsSchema.parse(proposalRow.mechanics_json)
    return {
      proposal: mapProposal(proposalRow, mechanics),
      command: commandRow ? mapCommand(commandRow) : null,
      mechanics,
    }
  }

  async get(tenantId: string, proposalId: string): Promise<StoredToolBrokerWriteBundle | null> {
    return this.getInDb(this.db, tenantId, proposalId)
  }

  async create(input: CreateStoredWriteProposalInput): Promise<StoredToolBrokerWriteBundle> {
    const semantic = input.resolved.semantic
    const mechanics = input.resolved.mechanics
    const storedConnectionId = mechanics.kind === 'connector_binding'
      ? mechanics.legacy_connection_id
      : mechanics.connection_id
    const now = input.createdAt
    const inserted = await (this.db as any)
      .insertInto('tool_broker_write_proposal')
      .values({
        id: input.id,
        tenant_id: semantic.tenant_id,
        created_by_type: semantic.created_by.type,
        created_by_id: semantic.created_by.id,
        origin_json: jsonb(semantic.origin),
        origin_hash: hashToolBrokerWriteValue(semantic.origin),
        capability_id: semantic.capability.id,
        capability_version: semantic.capability.version,
        capability_graph_snapshot_id: semantic.capability.graph_snapshot_id,
        capability_graph_hash: semantic.capability.graph_hash,
        provider_key: semantic.target.provider_key,
        connection_id: storedConnectionId,
        resource_key: semantic.target.resource_key,
        action_key: semantic.target.action_key,
        risk_class: semantic.risk,
        confirmation_policy_json: jsonb(input.policy),
        policy_hash: input.policy.hash,
        status: 'awaiting_confirmation',
        idempotency_key: semantic.idempotency_key,
        proposal_hash: input.proposalHash,
        parameters_hash: input.parametersHash,
        preconditions_hash: input.preconditionsHash,
        preview_hash: input.previewHash,
        mechanics_hash: input.mechanicsHash,
        parameters_json: jsonb(semantic.parameters),
        preconditions_json: jsonb(semantic.preconditions),
        preview_json: jsonb(semantic.preview),
        mechanics_json: jsonb(mechanics),
        expires_at: input.expiresAt,
        created_at: now,
        updated_at: now,
      })
      .onConflict((conflict: any) => conflict.columns(['tenant_id', 'idempotency_key']).doNothing())
      .returningAll()
      .executeTakeFirst()

    if (inserted) {
      return {
        proposal: mapProposal(inserted, mechanics),
        command: null,
        mechanics,
      }
    }

    const existing = await (this.db as any)
      .selectFrom('tool_broker_write_proposal')
      .selectAll()
      .where('tenant_id', '=', semantic.tenant_id)
      .where('idempotency_key', '=', semantic.idempotency_key)
      .executeTakeFirstOrThrow()
    if (existing.proposal_hash !== input.proposalHash) {
      throw new ToolBrokerWriteError(
        'WRITE_IDEMPOTENCY_CONFLICT',
        'The write proposal idempotency key is already bound to different semantics.'
      )
    }
    return (await this.get(semantic.tenant_id, existing.id))!
  }

  async confirm(input: {
    tenantId: string
    proposalId: string
    expectedProposalHash: string
    actor: ToolBrokerWriteActor
    now: Date
  }): Promise<StoredToolBrokerWriteBundle> {
    const outcome = await this.db.transaction().execute(async (trx) => {
      const bundle = await this.getInDb(trx, input.tenantId, input.proposalId, true)
      if (!bundle) {
        throw new ToolBrokerWriteError('WRITE_PROPOSAL_NOT_FOUND', 'Write proposal not found.')
      }
      if (bundle.proposal.proposal_hash !== input.expectedProposalHash) {
        throw new ToolBrokerWriteError(
          'WRITE_PROPOSAL_CHANGED',
          'The write proposal changed after it was displayed.'
        )
      }
      if (bundle.proposal.status === 'cancelled') {
        throw new ToolBrokerWriteError('WRITE_PROPOSAL_CANCELLED', 'Write proposal was cancelled.')
      }
      if (bundle.command && bundle.command.status !== 'confirmed') {
        return { kind: 'bundle' as const, bundle }
      }
      if (new Date(bundle.proposal.expires_at).getTime() <= input.now.getTime()) {
        await (trx as any)
          .updateTable('tool_broker_write_proposal')
          .set({ status: 'expired', updated_at: input.now })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.proposalId)
          .execute()
        return { kind: 'expired' as const }
      }
      if (bundle.command) return { kind: 'bundle' as const, bundle }
      if (bundle.proposal.status !== 'awaiting_confirmation') {
        throw new ToolBrokerWriteError(
          'WRITE_EXECUTION_TERMINAL',
          `Write proposal cannot be confirmed from status ${bundle.proposal.status}.`
        )
      }

      const commandId = randomUUID()
      const idempotencyKey = `toolbroker-write:${bundle.proposal.id}`
      const commandHash = hashToolBrokerWriteValue({
        schema: TOOL_BROKER_WRITE_COMMAND_SCHEMA,
        proposal_hash: bundle.proposal.proposal_hash,
        confirmed_by: input.actor,
        policy_hash: bundle.proposal.confirmation_policy.hash,
        idempotency_key: idempotencyKey,
      })
      await (trx as any)
        .updateTable('tool_broker_write_proposal')
        .set({
          status: 'confirmed',
          confirmed_by_type: input.actor.type,
          confirmed_by_id: input.actor.id,
          confirmed_at: input.now,
          updated_at: input.now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.proposalId)
        .execute()
      await (trx as any)
        .insertInto('tool_broker_write_command')
        .values({
          id: commandId,
          tenant_id: input.tenantId,
          proposal_id: input.proposalId,
          status: 'confirmed',
          idempotency_key: idempotencyKey,
          command_hash: commandHash,
          created_at: input.now,
          updated_at: input.now,
        })
        .execute()
      return {
        kind: 'bundle' as const,
        bundle: (await this.getInDb(trx, input.tenantId, input.proposalId))!,
      }
    })
    if (outcome.kind === 'expired') {
      throw new ToolBrokerWriteError('WRITE_PROPOSAL_EXPIRED', 'Write proposal has expired.')
    }
    return outcome.bundle
  }

  async cancel(input: {
    tenantId: string
    proposalId: string
    actor: ToolBrokerWriteActor
    now: Date
  }): Promise<StoredToolBrokerWriteBundle> {
    return this.db.transaction().execute(async (trx) => {
      const bundle = await this.getInDb(trx, input.tenantId, input.proposalId, true)
      if (!bundle) {
        throw new ToolBrokerWriteError('WRITE_PROPOSAL_NOT_FOUND', 'Write proposal not found.')
      }
      if (bundle.proposal.status === 'cancelled') {
        return bundle
      }
      if (!['awaiting_confirmation', 'confirmed'].includes(bundle.proposal.status)) {
        throw new ToolBrokerWriteError(
          'WRITE_EXECUTION_TERMINAL',
          `Write proposal cannot be cancelled from status ${bundle.proposal.status}.`
        )
      }
      await (trx as any)
        .updateTable('tool_broker_write_proposal')
        .set({
          status: 'cancelled',
          cancelled_by_type: input.actor.type,
          cancelled_by_id: input.actor.id,
          cancelled_at: input.now,
          updated_at: input.now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.proposalId)
        .execute()
      if (bundle.command && bundle.command.status === 'confirmed') {
        await (trx as any)
          .updateTable('tool_broker_write_command')
          .set({ status: 'cancelled', completed_at: input.now, updated_at: input.now })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', bundle.command.id)
          .execute()
      }
      return (await this.getInDb(trx, input.tenantId, input.proposalId))!
    })
  }

  async expire(input: {
    tenantId: string
    proposalId: string
    now: Date
  }): Promise<StoredToolBrokerWriteBundle> {
    return this.db.transaction().execute(async (trx) => {
      const bundle = await this.getInDb(trx, input.tenantId, input.proposalId, true)
      if (!bundle) {
        throw new ToolBrokerWriteError('WRITE_PROPOSAL_NOT_FOUND', 'Write proposal not found.')
      }
      if (
        bundle.proposal.status === 'awaiting_confirmation' ||
        bundle.proposal.status === 'confirmed'
      ) {
        await (trx as any)
          .updateTable('tool_broker_write_proposal')
          .set({ status: 'expired', updated_at: input.now })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.proposalId)
          .execute()
        if (bundle.command?.status === 'confirmed') {
          await (trx as any)
            .updateTable('tool_broker_write_command')
            .set({ status: 'expired', completed_at: input.now, updated_at: input.now })
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', bundle.command.id)
            .execute()
        }
      }
      return (await this.getInDb(trx, input.tenantId, input.proposalId))!
    })
  }

  async markStale(input: {
    tenantId: string
    proposalId: string
    issues: Array<Record<string, unknown>>
    now: Date
  }): Promise<StoredToolBrokerWriteBundle> {
    return this.db.transaction().execute(async (trx) => {
      const bundle = await this.getInDb(trx, input.tenantId, input.proposalId, true)
      if (!bundle) {
        throw new ToolBrokerWriteError('WRITE_PROPOSAL_NOT_FOUND', 'Write proposal not found.')
      }
      if (bundle.proposal.status === 'confirmed' && bundle.command?.status === 'confirmed') {
        const error = {
          code: 'WRITE_REVALIDATION_FAILED',
          issues: input.issues,
        }
        await (trx as any)
          .updateTable('tool_broker_write_proposal')
          .set({ status: 'stale', terminal_error_json: jsonb(error), updated_at: input.now })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.proposalId)
          .execute()
        await (trx as any)
          .updateTable('tool_broker_write_command')
          .set({
            status: 'stale',
            error_json: jsonb(error),
            completed_at: input.now,
            updated_at: input.now,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', bundle.command.id)
          .execute()
      }
      return (await this.getInDb(trx, input.tenantId, input.proposalId))!
    })
  }

  async recoverStaleExecution(input: {
    tenantId: string
    proposalId: string
    now: Date
    executionTimeoutMs: number
  }): Promise<StoredToolBrokerWriteBundle | null> {
    const timeoutMs = Math.max(60_000, Math.min(input.executionTimeoutMs, 24 * 60 * 60_000))
    return this.db.transaction().execute(async (trx) => {
      const bundle = await this.getInDb(trx, input.tenantId, input.proposalId, true)
      if (!bundle?.command || bundle.command.status !== 'executing') return bundle

      const startedAt = bundle.command.provider_request_started_at
      if (!startedAt || new Date(startedAt).getTime() > input.now.getTime() - timeoutMs) {
        return bundle
      }
      if (!bundle.command.action_log_id || !bundle.command.trace_id) {
        throw new ToolBrokerWriteError(
          'WRITE_EXECUTION_STATE_INVALID',
          'The executing write is missing its CoreEngine ownership linkage.'
        )
      }

      const safeResult = {
        provider_outcome: 'unknown',
        automatic_retry_allowed: false,
        recovery_reason: 'execution_timeout',
      }
      const safeError = {
        code: 'WRITE_PROVIDER_OUTCOME_AMBIGUOUS',
        message:
          'The controlled write exceeded its execution window. The provider outcome is unknown and automatic replay is blocked.',
      }

      await (trx as any)
        .updateTable('tool_broker_write_command')
        .set({
          status: 'ambiguous',
          result_json: jsonb(safeResult),
          error_json: jsonb(safeError),
          completed_at: input.now,
          updated_at: input.now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', bundle.command.id)
        .where('status', '=', 'executing')
        .execute()
      await (trx as any)
        .updateTable('tool_broker_write_proposal')
        .set({
          status: 'ambiguous',
          terminal_result_json: jsonb(safeResult),
          terminal_error_json: jsonb(safeError),
          updated_at: input.now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.proposalId)
        .where('status', '=', 'executing')
        .execute()
      await (trx as any)
        .updateTable('tool_broker_write_audit')
        .set({
          status: 'ambiguous',
          result_hash: hashToolBrokerWriteValue(safeResult),
          error_code: safeError.code,
          completed_at: input.now,
          updated_at: input.now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('command_id', '=', bundle.command.id)
        .where('action_log_id', '=', bundle.command.action_log_id)
        .where('status', '=', 'executing')
        .execute()
      await (trx as any)
        .updateTable('action_log')
        .set({
          status: 'error',
          result_json: jsonb({
            schema: 'sara.coreengine.controlled-write-result.v1',
            proposal_id: bundle.proposal.id,
            command_id: bundle.command.id,
            outcome: 'ambiguous',
            external_ref: null,
            result: safeResult,
          }),
          error: jsonb(safeError),
          updated_at: input.now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', bundle.command.action_log_id)
        .where('status', '=', 'queued')
        .execute()

      return this.getInDb(trx, input.tenantId, input.proposalId)
    })
  }

  async claim(input: {
    tenantId: string
    proposalId: string
    executionActor: ToolBrokerWriteActor
    hatId: string
    now: Date
  }): Promise<ClaimToolBrokerWriteResult> {
    const outcome = await this.db.transaction().execute(async (trx) => {
      const bundle = await this.getInDb(trx, input.tenantId, input.proposalId, true)
      if (!bundle) {
        throw new ToolBrokerWriteError('WRITE_PROPOSAL_NOT_FOUND', 'Write proposal not found.')
      }
      if (!bundle.command) {
        throw new ToolBrokerWriteError(
          'WRITE_CONFIRMATION_REQUIRED',
          'Write proposal must be confirmed before execution.'
        )
      }
      if (bundle.command.status === 'succeeded') {
        return { kind: 'claim' as const, value: { kind: 'replay' as const, bundle } }
      }
      if (bundle.command.status === 'executing') {
        return { kind: 'claim' as const, value: { kind: 'in_progress' as const, bundle } }
      }
      if (bundle.command.status !== 'confirmed' || bundle.proposal.status !== 'confirmed') {
        return { kind: 'claim' as const, value: { kind: 'terminal' as const, bundle } }
      }
      if (new Date(bundle.proposal.expires_at).getTime() <= input.now.getTime()) {
        await (trx as any)
          .updateTable('tool_broker_write_proposal')
          .set({ status: 'expired', updated_at: input.now })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.proposalId)
          .execute()
        await (trx as any)
          .updateTable('tool_broker_write_command')
          .set({ status: 'expired', completed_at: input.now, updated_at: input.now })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', bundle.command.id)
          .execute()
        return { kind: 'expired' as const }
      }

      const actionLogId = randomUUID()
      const traceId = randomUUID()
      const source = input.executionActor.type === 'agent' ? 'agent' : 'ui'
      const actorType = input.executionActor.type === 'human' ? 'user' : input.executionActor.type
      await (trx as any)
        .insertInto('action_log')
        .values({
          id: actionLogId,
          tenant_id: input.tenantId,
          hat_id: input.hatId,
          agent_id: input.executionActor.type === 'agent' ? input.executionActor.id : null,
          agent_loop_version: 'toolbroker-m14-v1',
          trace_id: traceId,
          source,
          actor_type: actorType,
          actor_id: input.executionActor.id,
          injection_hash: null,
          tool_schema_hash: null,
          idempotency_key: bundle.command.idempotency_key,
          intent_json: jsonb({
            origin: bundle.proposal.origin,
            capability: bundle.proposal.capability,
            target: bundle.proposal.target,
            parameters: bundle.proposal.parameters,
          }),
          plan_json: jsonb({
            proposal_id: bundle.proposal.id,
            command_id: bundle.command.id,
            proposal_hash: bundle.proposal.proposal_hash,
            command_hash: bundle.command.command_hash,
            preview: bundle.proposal.preview,
          }),
          result_json: null,
          status: 'queued',
          approval_state: 'approved',
          approved_by: bundle.proposal.confirmed_by?.id ?? null,
          approved_at: bundle.proposal.confirmed_at ? new Date(bundle.proposal.confirmed_at) : null,
          error: null,
          created_at: input.now,
          updated_at: input.now,
        })
        .execute()
      await (trx as any)
        .updateTable('tool_broker_write_command')
        .set({
          status: 'executing',
          action_log_id: actionLogId,
          trace_id: traceId,
          provider_request_started_at: input.now,
          updated_at: input.now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', bundle.command.id)
        .execute()
      await (trx as any)
        .updateTable('tool_broker_write_proposal')
        .set({ status: 'executing', updated_at: input.now })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.proposalId)
        .execute()
      await (trx as any)
        .insertInto('tool_broker_write_audit')
        .values({
          tenant_id: input.tenantId,
          proposal_id: bundle.proposal.id,
          command_id: bundle.command.id,
          action_log_id: actionLogId,
          trace_id: traceId,
          status: 'executing',
          execution_actor_type: input.executionActor.type,
          execution_actor_id: input.executionActor.id,
          hat_id: input.hatId,
          provider_key: bundle.proposal.target.provider_key,
          resource_key: bundle.proposal.target.resource_key,
          action_key: bundle.proposal.target.action_key,
          proposal_hash: bundle.proposal.proposal_hash,
          command_hash: bundle.command.command_hash,
          started_at: input.now,
          created_at: input.now,
          updated_at: input.now,
        })
        .execute()
      const claimed = (await this.getInDb(trx, input.tenantId, input.proposalId))!
      return {
        kind: 'claim' as const,
        value: {
          kind: 'claimed' as const,
          bundle: claimed,
          actionLogId,
          traceId,
        },
      }
    })
    if (outcome.kind === 'expired') {
      throw new ToolBrokerWriteError('WRITE_PROPOSAL_EXPIRED', 'Write proposal has expired.')
    }
    return outcome.value
  }

  async finalize(input: {
    tenantId: string
    proposalId: string
    actionLogId: string
    traceId: string
    result: ToolBrokerGovernedWriteResult
    now: Date
  }): Promise<StoredToolBrokerWriteBundle> {
    return this.db.transaction().execute(async (trx) => {
      const bundle = await this.getInDb(trx, input.tenantId, input.proposalId, true)
      if (!bundle?.command) {
        throw new ToolBrokerWriteError('WRITE_PROPOSAL_NOT_FOUND', 'Write command not found.')
      }
      if (bundle.command.status === 'succeeded') return bundle
      if (
        bundle.command.status !== 'executing' ||
        bundle.command.action_log_id !== input.actionLogId ||
        bundle.command.trace_id !== input.traceId
      ) {
        throw new ToolBrokerWriteError(
          'WRITE_EXECUTION_TERMINAL',
          'Write command no longer owns the claimed CoreEngine execution.'
        )
      }

      const status = input.result.outcome
      const actionStatus = status === 'succeeded' ? 'success' : 'error'
      const error = input.result.safe_error
      await (trx as any)
        .updateTable('tool_broker_write_command')
        .set({
          status,
          result_json: jsonb(input.result.safe_result),
          error_json: error ? jsonb(error) : null,
          completed_at: input.now,
          updated_at: input.now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', bundle.command.id)
        .execute()
      await (trx as any)
        .updateTable('tool_broker_write_proposal')
        .set({
          status,
          terminal_result_json: jsonb(input.result.safe_result),
          terminal_error_json: error ? jsonb(error) : null,
          updated_at: input.now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.proposalId)
        .execute()
      await (trx as any)
        .updateTable('tool_broker_write_audit')
        .set({
          status,
          external_ref: input.result.external_ref,
          result_hash: hashToolBrokerWriteValue(input.result.safe_result),
          error_code: error && typeof error.code === 'string' ? error.code.slice(0, 160) : null,
          completed_at: input.now,
          updated_at: input.now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('command_id', '=', bundle.command.id)
        .where('action_log_id', '=', input.actionLogId)
        .execute()
      await (trx as any)
        .updateTable('action_log')
        .set({
          status: actionStatus,
          result_json: jsonb({
            schema: 'sara.coreengine.controlled-write-result.v1',
            proposal_id: bundle.proposal.id,
            command_id: bundle.command.id,
            outcome: status,
            external_ref: input.result.external_ref,
            result: input.result.safe_result,
          }),
          error: error ? jsonb(error) : null,
          updated_at: input.now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.actionLogId)
        .execute()
      return (await this.getInDb(trx, input.tenantId, input.proposalId))!
    })
  }
}
