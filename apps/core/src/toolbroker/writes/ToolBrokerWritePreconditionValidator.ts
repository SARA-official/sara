import type { Kysely } from 'kysely'
import { getDatabase } from '../../config/database'
import { hashToolBrokerWriteValue, type ToolBrokerWriteCommandArtifact } from './contracts'
import type { StoredToolBrokerWriteBundle } from './ToolBrokerWriteArtifactStore'
import { resolveToolBrokerWritePolicy } from './policy'
import { ToolBrokerRolloutService } from '../rollout/ToolBrokerRolloutService'
import type { ToolBrokerRolloutStage } from '../rollout/types'

export interface ToolBrokerWriteRevalidationIssue {
  code: string
  field: string
  message: string
  expected?: unknown
  observed?: unknown
}

export interface ToolBrokerWriteRevalidationResult {
  valid: boolean
  issues: ToolBrokerWriteRevalidationIssue[]
}

export interface ToolBrokerWritePreconditionValidatorPort {
  validate(input: {
    tenantId: string
    bundle: StoredToolBrokerWriteBundle
    now: Date
  }): Promise<ToolBrokerWriteRevalidationResult>
}

export interface ToolBrokerWriteRolloutPort {
  getEffectiveRollout(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string,
    options?: { executionRole?: 'system' | 'user' }
  ): Promise<{
    execution_allowed: boolean
    stage: ToolBrokerRolloutStage | null
    emergency_disabled: boolean
    decision_id: string | null
  }>
}

function iso(value: unknown): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString()
}

function issue(
  code: string,
  field: string,
  message: string,
  expected?: unknown,
  observed?: unknown
): ToolBrokerWriteRevalidationIssue {
  return { code, field, message, expected, observed }
}

export class ToolBrokerWritePreconditionValidator implements ToolBrokerWritePreconditionValidatorPort {
  constructor(
    private readonly db: Kysely<any> = getDatabase() as any,
    private readonly rollout: ToolBrokerWriteRolloutPort = new ToolBrokerRolloutService(db)
  ) {}

  async validate(input: {
    tenantId: string
    bundle: StoredToolBrokerWriteBundle
    now: Date
  }): Promise<ToolBrokerWriteRevalidationResult> {
    const { proposal, command, mechanics } = input.bundle
    const issues: ToolBrokerWriteRevalidationIssue[] = []

    if (!command) {
      issues.push(
        issue(
          'CONFIRMATION_MISSING',
          'command',
          'No immutable command artifact exists for this proposal.'
        )
      )
      return { valid: false, issues }
    }
    if (mechanics.kind === 'connector_binding') {
      const preimage = mechanics.preimage
      if (!preimage) {
        return { valid: false, issues: [issue(
          'TARGET_PREIMAGE_MISSING', 'mechanics.preimage',
          'Create a new proposal with a captured remote state before confirmation or execution.'
        )] }
      }
      const compensation = proposal.preconditions.compensation
      const change = proposal.preview.changes[0]
      if (
        proposal.preview.changes.length !== 1 || change?.field !== 'status' ||
        change.before !== preimage.values.status || change.after !== mechanics.parameters.status ||
        compensation.strategy !== 'restore_previous_state' ||
        compensation.previous_values?.status !== preimage.values.status ||
        compensation.remote_preimage_hash !== preimage.remote_hash
      ) {
        return { valid: false, issues: [issue(
          'TARGET_PREIMAGE_MISMATCH', 'preconditions.compensation',
          'The preview and restoration state must match the immutable remote preimage.'
        )] }
      }
    }
    if (proposal.confirmed_by?.type !== 'human' || !proposal.confirmed_at) {
      issues.push(
        issue(
          'HUMAN_CONFIRMATION_MISSING',
          'confirmed_by',
          'The proposal does not contain explicit human confirmation.'
        )
      )
    }
    if (new Date(proposal.expires_at).getTime() <= input.now.getTime()) {
      issues.push(issue('PROPOSAL_EXPIRED', 'expires_at', 'The proposal expired before execution.'))
    }

    const currentPolicy = resolveToolBrokerWritePolicy({
      risk: proposal.risk,
      capabilityId: proposal.capability.id,
      actionKey: proposal.target.action_key,
    })
    if (currentPolicy.hash !== proposal.confirmation_policy.hash) {
      issues.push(
        issue(
          'POLICY_CHANGED',
          'confirmation_policy',
          'The write policy changed after proposal creation.',
          proposal.confirmation_policy.hash,
          currentPolicy.hash
        )
      )
    }

    try {
      const effectiveRollout = await this.rollout.getEffectiveRollout(
        input.tenantId,
        proposal.capability.id,
        proposal.capability.version,
        { executionRole: 'user' }
      )
      if (!effectiveRollout.execution_allowed || effectiveRollout.emergency_disabled) {
        issues.push(
          issue(
            'ROLLOUT_EXECUTION_DISABLED',
            'capability.rollout',
            'The exact capability version is no longer enabled for user execution.',
            'execution_allowed',
            {
              stage: effectiveRollout.stage,
              emergency_disabled: effectiveRollout.emergency_disabled,
            }
          )
        )
      }
      const expectedDecisionId = proposal.preconditions.expected_decision_id ?? null
      if (effectiveRollout.decision_id !== expectedDecisionId) {
        issues.push(
          issue(
            'ROLLOUT_DECISION_CHANGED',
            'preconditions.expected_decision_id',
            'The governed rollout decision changed after proposal creation.',
            expectedDecisionId,
            effectiveRollout.decision_id
          )
        )
      }
    } catch {
      issues.push(
        issue(
          'ROLLOUT_STATE_UNAVAILABLE',
          'capability.rollout',
          'The current governed rollout state could not be verified.'
        )
      )
    }

    const legacyConnectionId = mechanics.kind === 'connector_binding'
      ? mechanics.legacy_connection_id
      : mechanics.connection_id
    const [head, snapshot, capabilityNode, connection, activation, binding, record, persisted, connectorAccount, connectorDefinition] =
      await Promise.all([
        (this.db as any)
          .selectFrom('tool_broker_capability_graph_head')
          .select(['snapshot_id'])
          .where('tenant_id', '=', input.tenantId)
          .executeTakeFirst(),
        (this.db as any)
          .selectFrom('tool_broker_capability_graph_snapshot')
          .select(['id', 'graph_hash'])
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', proposal.capability.graph_snapshot_id)
          .executeTakeFirst(),
        (this.db as any)
          .selectFrom('tool_broker_capability_graph_node')
          .select(['id', 'node_version'])
          .where('tenant_id', '=', input.tenantId)
          .where('snapshot_id', '=', proposal.capability.graph_snapshot_id)
          .where(
            'node_key',
            '=',
            `manifest:${proposal.capability.id}@${proposal.capability.version}`
          )
          .executeTakeFirst(),
        (this.db as any)
          .selectFrom('uconnector_connection')
          .select([
            'id',
            'canonical_account_id',
            'status',
            'credential_api_key_id',
            'credential_revision',
            'auth_state',
            'auth_verified_revision',
            'auth_config_fingerprint',
            'auth_verified_config_fingerprint',
            'writes_enabled',
            'write_authorization_revision',
          ])
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', legacyConnectionId)
          .executeTakeFirst(),
        mechanics.kind === 'uconnector'
          ? (this.db as any)
          .selectFrom('uconnector_resource_activation')
          .select(['id', 'status', 'updated_at'])
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', mechanics.activation_id)
          .where('connection_id', '=', mechanics.connection_id)
          .executeTakeFirst()
          : Promise.resolve(null),
        mechanics.kind === 'uconnector'
          ? (this.db as any)
          .selectFrom('uconnector_operation_binding')
          .select(['id', 'operation_role', 'method', 'enabled', 'updated_at'])
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', mechanics.operation_binding_id)
          .where('activation_id', '=', mechanics.activation_id)
          .executeTakeFirst()
          : Promise.resolve(null),
        mechanics.kind === 'uconnector' && mechanics.target_record_id
          ? (this.db as any)
              .selectFrom('uconnector_record')
              .select(['id', 'payload_hash', 'deleted_remote_at'])
              .where('tenant_id', '=', input.tenantId)
              .where('id', '=', mechanics.target_record_id)
              .where('activation_id', '=', mechanics.activation_id)
              .executeTakeFirst()
          : Promise.resolve(null),
        (this.db as any)
          .selectFrom('tool_broker_write_proposal as proposal')
          .innerJoin('tool_broker_write_command as command', 'command.proposal_id', 'proposal.id')
          .select([
            'proposal.origin_hash',
            'proposal.parameters_hash',
            'proposal.preconditions_hash',
            'proposal.preview_hash',
            'proposal.mechanics_hash',
            'proposal.policy_hash',
            'proposal.proposal_hash',
            'command.command_hash',
            'command.idempotency_key',
          ])
          .where('proposal.tenant_id', '=', input.tenantId)
          .where('proposal.id', '=', proposal.id)
          .where('command.id', '=', command.id)
          .executeTakeFirst(),
        mechanics.kind === 'connector_binding'
          ? (this.db as any)
              .selectFrom('integration_account')
              .select([
                'id',
                'provider',
                'scope_type',
                'user_id',
                'connector_key',
                'connector_definition_revision_id',
                'config_revision',
                'status',
                'deleted_at',
              ])
              .where('tenant_id', '=', input.tenantId)
              .where('id', '=', mechanics.connection_id)
              .executeTakeFirst()
          : Promise.resolve(null),
        mechanics.kind === 'connector_binding'
          ? (this.db as any)
              .selectFrom('connector_definition_revision')
              .select(['id', 'owner_scope', 'tenant_id', 'connector_key', 'content_hash', 'state'])
              .where('id', '=', mechanics.definition.id)
              .executeTakeFirst()
          : Promise.resolve(null),
      ])

    if (!head || head.snapshot_id !== proposal.capability.graph_snapshot_id) {
      issues.push(
        issue(
          'CAPABILITY_GRAPH_CHANGED',
          'capability.graph_snapshot_id',
          'The current capability graph no longer matches the confirmed proposal.',
          proposal.capability.graph_snapshot_id,
          head?.snapshot_id ?? null
        )
      )
    }
    if (!snapshot || snapshot.graph_hash !== proposal.capability.graph_hash) {
      issues.push(
        issue(
          'CAPABILITY_GRAPH_HASH_CHANGED',
          'capability.graph_hash',
          'The capability graph hash cannot be revalidated.',
          proposal.capability.graph_hash,
          snapshot?.graph_hash ?? null
        )
      )
    }
    if (!capabilityNode || capabilityNode.node_version !== proposal.capability.version) {
      issues.push(
        issue(
          'CAPABILITY_VERSION_UNAVAILABLE',
          'capability.version',
          'The confirmed capability version is not present in the current graph snapshot.',
          proposal.capability.version,
          capabilityNode?.node_version ?? null
        )
      )
    }

    if (!connection && mechanics.kind === 'uconnector') {
      issues.push(issue('CONNECTION_MISSING', 'connection', 'The provider connection is missing.'))
    } else if (connection && mechanics.kind === 'uconnector') {
      if (connection.status !== 'connected' || connection.auth_state !== 'verified') {
        issues.push(
          issue(
            'CONNECTION_NOT_VERIFIED',
            'connection.auth_state',
            'The provider connection is not currently verified for controlled writes.',
            'verified',
            connection.auth_state
          )
        )
      }
      if (connection.writes_enabled !== true) {
        issues.push(
          issue(
            'CONNECTION_WRITE_ACCESS_DISABLED',
            'connection.writes_enabled',
            'Write access was disabled for this uConnector connection.',
            true,
            connection.writes_enabled
          )
        )
      }
      const expectedWriteAuthorizationRevision = Number(
        proposal.preconditions.expected_write_authorization_revision
      )
      if (
        !Number.isInteger(expectedWriteAuthorizationRevision) ||
        Number(connection.write_authorization_revision ?? 0) !== expectedWriteAuthorizationRevision
      ) {
        issues.push(
          issue(
            'WRITE_AUTHORIZATION_CHANGED',
            'connection.write_authorization_revision',
            'The uConnector write authorization changed after proposal creation.',
            expectedWriteAuthorizationRevision,
            Number(connection.write_authorization_revision ?? 0)
          )
        )
      }
      if (
        Number(connection.credential_revision) !== mechanics.credential_revision ||
        Number(connection.auth_verified_revision) !== mechanics.credential_revision
      ) {
        issues.push(
          issue(
            'CREDENTIAL_ROTATED',
            'connection.credential_revision',
            'The provider credential revision changed after proposal creation.',
            mechanics.credential_revision,
            connection.credential_revision
          )
        )
      }
      if (
        connection.auth_config_fingerprint !== mechanics.auth_config_fingerprint ||
        connection.auth_verified_config_fingerprint !== mechanics.auth_config_fingerprint
      ) {
        issues.push(
          issue(
            'AUTH_CONFIG_CHANGED',
            'connection.auth_config_fingerprint',
            'The authenticated connection configuration changed after proposal creation.'
          )
        )
      }
    }

    if (mechanics.kind === 'uconnector' && (!activation || activation.status !== 'active')) {
      issues.push(
        issue('ACTIVATION_UNAVAILABLE', 'activation', 'The resource activation is not active.')
      )
    } else if (
      mechanics.kind === 'uconnector' && activation &&
      iso(activation.updated_at) !== mechanics.activation_updated_at
    ) {
      issues.push(
        issue(
          'ACTIVATION_CHANGED',
          'activation.updated_at',
          'The resource activation changed after proposal creation.',
          mechanics.activation_updated_at,
          iso(activation.updated_at)
        )
      )
    }

    if (
      mechanics.kind === 'uconnector' &&
      (!binding || !binding.enabled || binding.method === 'GET')
    ) {
      issues.push(
        issue(
          'WRITE_BINDING_UNAVAILABLE',
          'operation_binding',
          'The resolved write binding is missing, disabled, or read-only.'
        )
      )
    } else if (mechanics.kind === 'uconnector' && binding) {
      if (binding.operation_role !== mechanics.operation_role) {
        issues.push(
          issue(
            'WRITE_BINDING_ROLE_CHANGED',
            'operation_binding.operation_role',
            'The resolved write binding role changed after proposal creation.',
            mechanics.operation_role,
            binding.operation_role
          )
        )
      }
      if (iso(binding.updated_at) !== mechanics.binding_updated_at) {
        issues.push(
          issue(
            'WRITE_BINDING_CHANGED',
            'operation_binding.updated_at',
            'The resolved write binding changed after proposal creation.',
            mechanics.binding_updated_at,
            iso(binding.updated_at)
          )
        )
      }
    }

    if (mechanics.kind === 'uconnector' && mechanics.target_record_id) {
      if (!record || record.deleted_remote_at) {
        issues.push(
          issue('TARGET_RECORD_UNAVAILABLE', 'target_record', 'The target record is unavailable.')
        )
      } else if (
        mechanics.target_record_payload_hash &&
        record.payload_hash !== mechanics.target_record_payload_hash
      ) {
        issues.push(
          issue(
            'TARGET_RECORD_CHANGED',
            'target_record.payload_hash',
            'The target record changed after preview generation.',
            mechanics.target_record_payload_hash,
            record.payload_hash
          )
        )
      }
    }

    if (mechanics.kind === 'connector_binding') {
      if (
        !connection ||
        connection.id !== mechanics.legacy_connection_id ||
        connection.canonical_account_id !== mechanics.connection_id ||
        connection.status !== 'connected' ||
        connection.auth_state !== 'verified' ||
        connection.writes_enabled !== true ||
        Number(connection.write_authorization_revision ?? 0) !== mechanics.write_authorization_revision ||
        Number(connection.credential_revision) !== mechanics.credential_revision ||
        Number(connection.auth_verified_revision) !== mechanics.auth_verified_revision ||
        connection.auth_config_fingerprint !== mechanics.auth_config_fingerprint ||
        connection.auth_verified_config_fingerprint !== mechanics.auth_config_fingerprint
      ) {
        issues.push(
          issue(
            'CONNECTOR_BINDING_STALE',
            'mechanics',
            'The exact legacy connection, credential verification, or write grant changed after proposal creation.'
          )
        )
      }
      if (
        !connectorAccount ||
        connectorAccount.provider !== null ||
        connectorAccount.connector_key !== proposal.target.provider_key ||
        connectorAccount.connector_definition_revision_id !== mechanics.definition.id ||
        Number(connectorAccount.config_revision) !== mechanics.config_revision ||
        connectorAccount.status !== 'active' ||
        connectorAccount.deleted_at !== null ||
        (connectorAccount.scope_type === 'tenant' && connectorAccount.user_id !== null) ||
        (connectorAccount.scope_type === 'user' &&
          (!connectorAccount.user_id ||
            proposal.origin.requested_by_user_id !== connectorAccount.user_id))
      ) {
        issues.push(
          issue(
            'CONNECTOR_ACCOUNT_STALE',
            'mechanics.connection_id',
            'The canonical connector account is no longer the exact active pinned account.'
          )
        )
      }
      if (
        !connectorDefinition ||
        connectorDefinition.id !== mechanics.definition.id ||
        connectorDefinition.state !== 'published' ||
        connectorDefinition.content_hash !== mechanics.definition.hash ||
        connectorDefinition.connector_key !== proposal.target.provider_key ||
        (connectorDefinition.owner_scope !== 'tenant' &&
          connectorDefinition.owner_scope !== 'platform') ||
        (connectorDefinition.owner_scope === 'tenant' &&
          (connectorDefinition.tenant_id !== input.tenantId ||
            connectorAccount?.scope_type !== 'tenant')) ||
        (connectorDefinition.owner_scope === 'platform' && connectorDefinition.tenant_id !== null)
      ) {
        issues.push(
          issue(
            'CONNECTOR_DEFINITION_STALE',
            'mechanics.definition',
            'The exact published connector definition is no longer available to this account.'
          )
        )
      }
    }

    if (!persisted) {
      issues.push(
        issue('ARTIFACTS_MISSING', 'proposal', 'Persisted proposal and command hashes are missing.')
      )
    } else {
      const comparisons: Array<[string, string, string]> = [
        ['origin_hash', persisted.origin_hash, hashToolBrokerWriteValue(proposal.origin)],
        [
          'parameters_hash',
          persisted.parameters_hash,
          hashToolBrokerWriteValue(proposal.parameters),
        ],
        [
          'preconditions_hash',
          persisted.preconditions_hash,
          hashToolBrokerWriteValue(proposal.preconditions),
        ],
        ['preview_hash', persisted.preview_hash, hashToolBrokerWriteValue(proposal.preview)],
        ['mechanics_hash', persisted.mechanics_hash, hashToolBrokerWriteValue(mechanics)],
      ]
      for (const [field, expected, observed] of comparisons) {
        if (expected !== observed) {
          issues.push(
            issue(
              'ARTIFACT_HASH_MISMATCH',
              field,
              `Persisted ${field} no longer matches the immutable artifact.`,
              expected,
              observed
            )
          )
        }
      }
      if (persisted.policy_hash !== proposal.confirmation_policy.hash) {
        issues.push(
          issue(
            'POLICY_HASH_MISMATCH',
            'policy_hash',
            'The persisted policy hash no longer matches the confirmed policy snapshot.',
            persisted.policy_hash,
            proposal.confirmation_policy.hash
          )
        )
      }
      const expectedProposalHash = hashToolBrokerWriteValue({
        schema: proposal.schema,
        tenant_id: proposal.tenant_id,
        created_by: proposal.created_by,
        origin: proposal.origin,
        capability: proposal.capability,
        target: proposal.target,
        risk: proposal.risk,
        policy_hash: proposal.confirmation_policy.hash,
        idempotency_key: proposal.idempotency_key,
        parameters_hash: persisted.parameters_hash,
        preconditions_hash: persisted.preconditions_hash,
        preview_hash: persisted.preview_hash,
        mechanics_hash: persisted.mechanics_hash,
        lifetime_seconds:
          (new Date(proposal.expires_at).getTime() - new Date(proposal.created_at).getTime()) /
          1_000,
      })
      if (
        expectedProposalHash !== persisted.proposal_hash ||
        persisted.proposal_hash !== proposal.proposal_hash
      ) {
        issues.push(
          issue(
            'PROPOSAL_HASH_MISMATCH',
            'proposal_hash',
            'The immutable proposal hash no longer matches its semantic artifacts.',
            persisted.proposal_hash,
            expectedProposalHash
          )
        )
      }
      const expectedCommandHash = hashToolBrokerWriteValue({
        schema: 'sara.toolbroker.write-command.v1',
        proposal_hash: persisted.proposal_hash,
        confirmed_by: proposal.confirmed_by,
        policy_hash: proposal.confirmation_policy.hash,
        idempotency_key: persisted.idempotency_key,
      })
      if (expectedCommandHash !== (command as ToolBrokerWriteCommandArtifact).command_hash) {
        issues.push(
          issue(
            'COMMAND_HASH_MISMATCH',
            'command_hash',
            'The immutable command hash no longer matches its proposal.'
          )
        )
      }
    }

    return { valid: issues.length === 0, issues }
  }
}
