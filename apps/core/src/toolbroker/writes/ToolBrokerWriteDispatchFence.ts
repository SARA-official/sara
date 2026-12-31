import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import { getDatabase } from '../../config/database'
import {
  toolBrokerRolloutLockKey,
  ToolBrokerRolloutService,
} from '../rollout/ToolBrokerRolloutService'
import {
  ToolBrokerWriteArtifactStore,
  type StoredToolBrokerWriteBundle,
} from './ToolBrokerWriteArtifactStore'
import { isToolBrokerControlledWriteEnabled } from './ToolBrokerControlledWriteRuntimePolicy'
import { ToolBrokerWritePreconditionValidator } from './ToolBrokerWritePreconditionValidator'
import type { ToolBrokerWritePreconditionValidatorPort } from './ToolBrokerWritePreconditionValidator'
import {
  hashToolBrokerWriteValue,
  toolBrokerWriteMechanicsSchema,
  type ToolBrokerConnectorBindingMechanics,
  type ToolBrokerWriteMechanics,
} from './contracts'
import { ToolBrokerWriteError } from './errors'

type Db = Kysely<any>
type Trx = Transaction<any>

export const TOOL_BROKER_WRITE_DISPATCH_CLAIM_SCHEMA =
  'sara.toolbroker.write-dispatch-claim.v1' as const

export interface ToolBrokerWriteDispatchClaim {
  schema: typeof TOOL_BROKER_WRITE_DISPATCH_CLAIM_SCHEMA
  state: 'in_flight'
  claim_id: string
  tenant_id: string
  proposal_id: string
  proposal_hash: string
  command_id: string
  command_hash: string
  action_log_id: string
  idempotency_key: string
  capability_id: string
  capability_version: string
  capability_graph_snapshot_id: string
  capability_graph_hash: string
  expected_decision_id: string | null
  connection_id: string
  connection_updated_at: string
  credential_api_key_id: string | null
  credential_updated_at: string | null
  credential_revision: number
  write_authorization_revision: number
  activation_id?: string
  activation_updated_at?: string
  operation_binding_id?: string
  binding_updated_at?: string
  target_record_id?: string | null
  target_record_payload_hash?: string | null
  claimed_at: string
  /** Present only for the additive canonical connector-binding mechanics variant. */
  mechanics_kind?: 'connector_binding'
  mechanics_hash?: string
  legacy_connection_id?: string
  definition_id?: string
  definition_hash?: string
  adapter_id?: string
  adapter_version?: string
  adapter_manifest_hash?: string
  operation_key?: 'deal.update'
  external_target?: { resource_key: 'deal'; external_id: string }
  parameters?: { status: 'open' | 'won' | 'lost' }
  config_revision?: number
  auth_verified_revision?: number
  auth_config_fingerprint?: string
  canonical_account_updated_at?: string
  legacy_connection_updated_at?: string
  oauth_secret_id?: string | null
  oauth_secret_updated_at?: string | null
}

export function matchesToolBrokerWriteDispatchClaim(
  value: unknown,
  expected: ToolBrokerWriteDispatchClaim
): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const claim = value as Record<string, unknown>
  return (Object.keys(expected) as Array<keyof ToolBrokerWriteDispatchClaim>).every(
    (key) => {
      const actual = claim[key]
      const wanted = expected[key]
      if (
        actual !== null && wanted !== null &&
        typeof actual === 'object' && typeof wanted === 'object'
      ) {
        return hashToolBrokerWriteValue(actual) === hashToolBrokerWriteValue(wanted)
      }
      return actual === wanted
    }
  )
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

function iso(value: unknown): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString()
}

interface DispatchIdentity {
  tenantId: string
  proposalId: string
  commandId: string
  actionLogId: string
}

interface LockedDispatchState {
  db: Db
  bundle: StoredToolBrokerWriteBundle
}

interface LockedProviderDispatchState extends LockedDispatchState {
  claim: ToolBrokerWriteDispatchClaim
}

interface LockedDispatchEpoch {
  connectionId: string
  connectionUpdatedAt: string
  credentialApiKeyId: string | null
  credentialUpdatedAt: string | null
  canonicalAccountUpdatedAt?: string
  legacyConnectionUpdatedAt?: string
  oauthSecretId?: string | null
  oauthSecretUpdatedAt?: string | null
}

export interface ToolBrokerWriteDispatchFenceStore {
  withLockedState<T>(
    input: DispatchIdentity,
    operation: (state: LockedDispatchState) => Promise<T>
  ): Promise<{ value: T; claim: ToolBrokerWriteDispatchClaim }>
  withProviderDispatchFence<T>(
    input: DispatchIdentity & { claim: ToolBrokerWriteDispatchClaim },
    operation: (state: LockedProviderDispatchState) => Promise<T>
  ): Promise<T>
}

async function lockMutableDispatchState(
  trx: Trx,
  tenantId: string,
  mechanics: ToolBrokerWriteMechanics
): Promise<LockedDispatchEpoch> {
  await (trx as any)
    .selectFrom('tool_broker_capability_graph_head')
    .select('snapshot_id')
    .where('tenant_id', '=', tenantId)
    .forUpdate()
    .executeTakeFirst()

  if (mechanics.kind === 'connector_binding') {
    return lockConnectorBindingDispatchState(trx, tenantId, mechanics)
  }

  const connection = await (trx as any)
    .selectFrom('uconnector_connection')
    .select(['id', 'updated_at', 'credential_api_key_id'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', mechanics.connection_id)
    .forUpdate()
    .executeTakeFirst()

  let credential: { id: string; updated_at: Date | string } | null = null
  if (connection?.credential_api_key_id) {
    credential =
      (await (trx as any)
        .selectFrom('tenant_api_keys')
        .select(['id', 'updated_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', connection.credential_api_key_id)
        .forUpdate()
        .executeTakeFirst()) ?? null
  }

  await (trx as any)
    .selectFrom('uconnector_resource_activation')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('connection_id', '=', mechanics.connection_id)
    .where('id', '=', mechanics.activation_id)
    .forUpdate()
    .executeTakeFirst()
  await (trx as any)
    .selectFrom('uconnector_operation_binding')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('activation_id', '=', mechanics.activation_id)
    .where('id', '=', mechanics.operation_binding_id)
    .forUpdate()
    .executeTakeFirst()
  if (mechanics.target_record_id) {
    await (trx as any)
      .selectFrom('uconnector_record')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('activation_id', '=', mechanics.activation_id)
      .where('id', '=', mechanics.target_record_id)
      .forUpdate()
      .executeTakeFirst()
  }

  const connectionUpdatedAt = iso(connection?.updated_at)
  const credentialUpdatedAt = iso(credential?.updated_at)
  if (!connection || !connectionUpdatedAt) {
    throw new ToolBrokerWriteError(
      'WRITE_REVALIDATION_FAILED',
      'The provider connection disappeared before dispatch.'
    )
  }
  if (connection.credential_api_key_id && (!credential || !credentialUpdatedAt)) {
    throw new ToolBrokerWriteError(
      'WRITE_REVALIDATION_FAILED',
      'The exact provider credential disappeared before dispatch.'
    )
  }
  if (
    credentialUpdatedAt &&
    new Date(credentialUpdatedAt).getTime() > new Date(connectionUpdatedAt).getTime()
  ) {
    throw new ToolBrokerWriteError(
      'WRITE_REVALIDATION_FAILED',
      'The provider credential changed before its connection authorization revision advanced.'
    )
  }

  return {
    connectionId: connection.id,
    connectionUpdatedAt,
    credentialApiKeyId: connection.credential_api_key_id ?? null,
    credentialUpdatedAt,
  }
}

async function lockConnectorBindingDispatchState(
  trx: Trx,
  tenantId: string,
  mechanics: ToolBrokerConnectorBindingMechanics
): Promise<LockedDispatchEpoch> {
  const unavailable = () =>
    new ToolBrokerWriteError(
      'WRITE_REVALIDATION_FAILED',
      'The exact connector account, credential, definition, or write grant changed before dispatch.'
    )
  const legacy = await (trx as any)
    .selectFrom('uconnector_connection')
    .select([
      'id',
      'canonical_account_id',
      'updated_at',
      'status',
      'credential_api_key_id',
      'credential_revision',
      'auth_mode',
      'auth_state',
      'auth_config_fingerprint',
      'auth_verified_revision',
      'auth_verified_config_fingerprint',
      'writes_enabled',
      'write_authorization_revision',
    ])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', mechanics.legacy_connection_id)
    .forUpdate()
    .executeTakeFirst()
  if (
    !legacy ||
    legacy.id !== mechanics.legacy_connection_id ||
    legacy.canonical_account_id !== mechanics.connection_id ||
    legacy.status !== 'connected' ||
    legacy.auth_state !== 'verified' ||
    legacy.writes_enabled !== true ||
    Number(legacy.write_authorization_revision ?? 0) !== mechanics.write_authorization_revision ||
    Number(legacy.credential_revision) !== mechanics.credential_revision ||
    Number(legacy.auth_verified_revision) !== mechanics.auth_verified_revision ||
    legacy.auth_config_fingerprint !== mechanics.auth_config_fingerprint ||
    legacy.auth_verified_config_fingerprint !== mechanics.auth_config_fingerprint
  ) {
    throw unavailable()
  }

  const account = await (trx as any)
    .selectFrom('integration_account')
    .select([
      'id',
      'tenant_id',
      'provider',
      'scope_type',
      'user_id',
      'connector_key',
      'connector_definition_revision_id',
      'config_revision',
      'status',
      'deleted_at',
      'updated_at',
    ])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', mechanics.connection_id)
    .forUpdate()
    .executeTakeFirst()
  if (
    !account ||
    account.provider !== null ||
    account.id !== mechanics.connection_id ||
    account.connector_definition_revision_id !== mechanics.definition.id ||
    Number(account.config_revision) !== mechanics.config_revision ||
    account.status !== 'active' ||
    account.deleted_at !== null ||
    (account.scope_type === 'tenant' && account.user_id !== null) ||
    (account.scope_type === 'user' && !account.user_id) ||
    (account.scope_type !== 'tenant' && account.scope_type !== 'user')
  ) {
    throw unavailable()
  }

  const definition = await (trx as any)
    .selectFrom('connector_definition_revision')
    .select(['id', 'owner_scope', 'tenant_id', 'connector_key', 'content_hash', 'state'])
    .where('id', '=', mechanics.definition.id)
    .forUpdate()
    .executeTakeFirst()
  if (
    !definition ||
    definition.state !== 'published' ||
    definition.content_hash !== mechanics.definition.hash ||
    definition.connector_key !== account.connector_key ||
    (definition.owner_scope === 'tenant' &&
      (definition.tenant_id !== tenantId || account.scope_type !== 'tenant')) ||
    (definition.owner_scope !== 'tenant' && definition.owner_scope !== 'platform') ||
    (definition.owner_scope === 'platform' && definition.tenant_id !== null)
  ) {
    throw unavailable()
  }

  const connectionUpdatedAt = iso(legacy.updated_at)
  const canonicalAccountUpdatedAt = iso(account.updated_at)
  if (!connectionUpdatedAt || !canonicalAccountUpdatedAt) throw unavailable()

  let credentialUpdatedAt: string | null = null
  let oauthSecretId: string | null = null
  let oauthSecretUpdatedAt: string | null = null
  if (legacy.credential_api_key_id) {
    const credential = await (trx as any)
      .selectFrom('tenant_api_keys')
      .select(['id', 'updated_at', 'provider_type', 'provider_name', 'is_active'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', legacy.credential_api_key_id)
      .forUpdate()
      .executeTakeFirst()
    credentialUpdatedAt = iso(credential?.updated_at)
    if (
      !credential ||
      credential.provider_type !== 'uconnector' ||
      credential.provider_name !== `uconnector.${legacy.id}` ||
      credential.is_active !== true ||
      !credentialUpdatedAt ||
      new Date(credentialUpdatedAt).getTime() > new Date(connectionUpdatedAt).getTime()
    ) {
      throw unavailable()
    }
  } else if (account.connector_key === 'pipedrive' && legacy.auth_mode === 'bearer') {
    const secret = await (trx as any)
      .selectFrom('integration_secret')
      .select(['id', 'updated_at', 'metadata'])
      .where('integration_account_id', '=', account.id)
      .where('secret_kind', '=', 'oauth2')
      .orderBy('updated_at', 'desc')
      .forUpdate()
      .executeTakeFirst()
    const metadata = secret?.metadata && typeof secret.metadata === 'object'
      ? secret.metadata as Record<string, unknown>
      : {}
    oauthSecretId = typeof secret?.id === 'string' ? secret.id : null
    oauthSecretUpdatedAt = iso(secret?.updated_at)
    if (
      !oauthSecretId ||
      !oauthSecretUpdatedAt ||
      metadata.oauth_provider !== 'pipedrive' ||
      Number(metadata.credential_revision) !== mechanics.credential_revision
    ) {
      throw unavailable()
    }
  } else {
    throw unavailable()
  }

  return {
    connectionId: account.id,
    connectionUpdatedAt,
    credentialApiKeyId: legacy.credential_api_key_id ?? null,
    credentialUpdatedAt,
    canonicalAccountUpdatedAt,
    legacyConnectionUpdatedAt: connectionUpdatedAt,
    oauthSecretId,
    oauthSecretUpdatedAt,
  }
}

function claimMatchesBundle(
  claim: ToolBrokerWriteDispatchClaim,
  input: DispatchIdentity & { expectedDecisionId?: string | null },
  bundle: StoredToolBrokerWriteBundle,
  epoch?: LockedDispatchEpoch
): boolean {
  const command = bundle.command
  const mechanics = bundle.mechanics
  const common = Boolean(
    command &&
    claim.schema === TOOL_BROKER_WRITE_DISPATCH_CLAIM_SCHEMA &&
    claim.state === 'in_flight' &&
    claim.tenant_id === input.tenantId &&
    claim.proposal_id === input.proposalId &&
    claim.proposal_hash === bundle.proposal.proposal_hash &&
    claim.command_id === input.commandId &&
    claim.command_hash === command.command_hash &&
    claim.action_log_id === input.actionLogId &&
    claim.idempotency_key === command.idempotency_key &&
    claim.capability_id === bundle.proposal.capability.id &&
    claim.capability_version === bundle.proposal.capability.version &&
    claim.capability_graph_snapshot_id === bundle.proposal.capability.graph_snapshot_id &&
    claim.capability_graph_hash === bundle.proposal.capability.graph_hash &&
    claim.expected_decision_id ===
      (input.expectedDecisionId ?? bundle.proposal.preconditions.expected_decision_id) &&
    claim.credential_revision === mechanics.credential_revision &&
    claim.write_authorization_revision === mechanics.write_authorization_revision
  )
  if (!common) return false
  if (mechanics.kind === 'uconnector') {
    return claim.mechanics_kind === undefined &&
      claim.connection_id === mechanics.connection_id &&
      claim.activation_id === mechanics.activation_id &&
      claim.activation_updated_at === mechanics.activation_updated_at &&
      claim.operation_binding_id === mechanics.operation_binding_id &&
      claim.binding_updated_at === mechanics.binding_updated_at &&
      claim.target_record_id === mechanics.target_record_id &&
      claim.target_record_payload_hash === mechanics.target_record_payload_hash &&
      (!epoch ||
        (claim.connection_id === epoch.connectionId &&
          claim.connection_updated_at === epoch.connectionUpdatedAt &&
          claim.credential_api_key_id === epoch.credentialApiKeyId &&
          claim.credential_updated_at === epoch.credentialUpdatedAt))
  }
  return claim.mechanics_kind === mechanics.kind &&
    claim.mechanics_hash === hashToolBrokerWriteValue(mechanics) &&
    claim.connection_id === mechanics.connection_id &&
    claim.legacy_connection_id === mechanics.legacy_connection_id &&
    claim.definition_id === mechanics.definition.id &&
    claim.definition_hash === mechanics.definition.hash &&
    claim.adapter_id === mechanics.adapter.id &&
    claim.adapter_version === mechanics.adapter.version &&
    claim.adapter_manifest_hash === mechanics.adapter.manifest_hash &&
    claim.operation_key === mechanics.operation_key &&
    hashToolBrokerWriteValue(claim.external_target) ===
      hashToolBrokerWriteValue(mechanics.external_target) &&
    hashToolBrokerWriteValue(claim.parameters) === hashToolBrokerWriteValue(mechanics.parameters) &&
    claim.config_revision === mechanics.config_revision &&
    claim.auth_verified_revision === mechanics.auth_verified_revision &&
    claim.auth_config_fingerprint === mechanics.auth_config_fingerprint &&
    (!epoch ||
      (claim.connection_id === epoch.connectionId &&
        claim.connection_updated_at === epoch.connectionUpdatedAt &&
        claim.legacy_connection_id === mechanics.legacy_connection_id &&
        claim.legacy_connection_updated_at === epoch.legacyConnectionUpdatedAt &&
        claim.canonical_account_updated_at === epoch.canonicalAccountUpdatedAt &&
        claim.credential_api_key_id === epoch.credentialApiKeyId &&
        claim.credential_updated_at === epoch.credentialUpdatedAt &&
        claim.oauth_secret_id === epoch.oauthSecretId &&
        claim.oauth_secret_updated_at === epoch.oauthSecretUpdatedAt))
}

export class KyselyToolBrokerWriteDispatchFenceStore implements ToolBrokerWriteDispatchFenceStore {
  constructor(private readonly db: Db = getDatabase() as any) {}

  async withLockedState<T>(
    input: DispatchIdentity,
    operation: (state: LockedDispatchState) => Promise<T>
  ): Promise<{ value: T; claim: ToolBrokerWriteDispatchClaim }> {
    return this.db.transaction().execute(async (transaction) => {
      const trx = transaction as Trx
      const identity = await (trx as any)
        .selectFrom('tool_broker_write_command as command')
        .innerJoin('tool_broker_write_proposal as proposal', 'proposal.id', 'command.proposal_id')
        .select(['proposal.capability_id', 'proposal.capability_version'])
        .where('command.tenant_id', '=', input.tenantId)
        .where('command.id', '=', input.commandId)
        .where('proposal.id', '=', input.proposalId)
        .executeTakeFirst()
      if (!identity) {
        throw new ToolBrokerWriteError('WRITE_PROPOSAL_NOT_FOUND', 'Write command not found.')
      }

      const lockKey = toolBrokerRolloutLockKey(
        input.tenantId,
        identity.capability_id,
        identity.capability_version
      )
      await sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(trx)

      const claimed = await (trx as any)
        .selectFrom('tool_broker_write_command as command')
        .innerJoin('tool_broker_write_proposal as proposal', 'proposal.id', 'command.proposal_id')
        .innerJoin('tool_broker_write_audit as audit', 'audit.command_id', 'command.id')
        .innerJoin('action_log as action', 'action.id', 'command.action_log_id')
        .select([
          'command.status as command_status',
          'command.action_log_id',
          'command.result_json as command_result',
          'command.error_json as command_error',
          'command.completed_at as command_completed_at',
          'proposal.status as proposal_status',
          'proposal.capability_id',
          'proposal.capability_version',
          'proposal.mechanics_json',
          'audit.status as audit_status',
          'action.status as action_status',
        ])
        .where('command.tenant_id', '=', input.tenantId)
        .where('command.id', '=', input.commandId)
        .where('proposal.id', '=', input.proposalId)
        .where('command.action_log_id', '=', input.actionLogId)
        .where('audit.action_log_id', '=', input.actionLogId)
        .forUpdate()
        .executeTakeFirst()
      if (
        !claimed ||
        claimed.capability_id !== identity.capability_id ||
        claimed.capability_version !== identity.capability_version ||
        claimed.command_status !== 'executing' ||
        claimed.proposal_status !== 'executing' ||
        claimed.audit_status !== 'executing' ||
        claimed.action_status !== 'queued' ||
        claimed.command_result !== null ||
        claimed.command_error !== null ||
        claimed.command_completed_at !== null
      ) {
        throw new ToolBrokerWriteError(
          'WRITE_EXECUTION_STATE_INVALID',
          'The CoreEngine write claim changed before dispatch.'
        )
      }

      const mechanics = toolBrokerWriteMechanicsSchema.parse(claimed.mechanics_json)
      const epoch = await lockMutableDispatchState(trx, input.tenantId, mechanics)
      const bundle = await new ToolBrokerWriteArtifactStore(trx as any).get(
        input.tenantId,
        input.proposalId
      )
      if (!bundle?.command) {
        throw new ToolBrokerWriteError('WRITE_PROPOSAL_NOT_FOUND', 'Write command not found.')
      }
      const value = await operation({ db: trx as any, bundle })

      const claimedAt = new Date()
      const claim: ToolBrokerWriteDispatchClaim = {
        schema: TOOL_BROKER_WRITE_DISPATCH_CLAIM_SCHEMA,
        state: 'in_flight',
        claim_id: randomUUID(),
        tenant_id: input.tenantId,
        proposal_id: input.proposalId,
        proposal_hash: bundle.proposal.proposal_hash,
        command_id: input.commandId,
        command_hash: bundle.command.command_hash,
        action_log_id: input.actionLogId,
        idempotency_key: bundle.command.idempotency_key,
        capability_id: bundle.proposal.capability.id,
        capability_version: bundle.proposal.capability.version,
        capability_graph_snapshot_id: bundle.proposal.capability.graph_snapshot_id,
        capability_graph_hash: bundle.proposal.capability.graph_hash,
        expected_decision_id: bundle.proposal.preconditions.expected_decision_id,
        connection_id: bundle.mechanics.connection_id,
        connection_updated_at: epoch.connectionUpdatedAt,
        credential_api_key_id: epoch.credentialApiKeyId,
        credential_updated_at: epoch.credentialUpdatedAt,
        credential_revision: bundle.mechanics.credential_revision,
        write_authorization_revision: bundle.mechanics.write_authorization_revision,
        claimed_at: claimedAt.toISOString(),
        ...(bundle.mechanics.kind === 'uconnector'
          ? {
              activation_id: bundle.mechanics.activation_id,
              activation_updated_at: bundle.mechanics.activation_updated_at,
              operation_binding_id: bundle.mechanics.operation_binding_id,
              binding_updated_at: bundle.mechanics.binding_updated_at,
              target_record_id: bundle.mechanics.target_record_id,
              target_record_payload_hash: bundle.mechanics.target_record_payload_hash,
            }
          : {
              mechanics_kind: bundle.mechanics.kind,
              mechanics_hash: hashToolBrokerWriteValue(bundle.mechanics),
              legacy_connection_id: bundle.mechanics.legacy_connection_id,
              definition_id: bundle.mechanics.definition.id,
              definition_hash: bundle.mechanics.definition.hash,
              adapter_id: bundle.mechanics.adapter.id,
              adapter_version: bundle.mechanics.adapter.version,
              adapter_manifest_hash: bundle.mechanics.adapter.manifest_hash,
              operation_key: bundle.mechanics.operation_key,
              external_target: bundle.mechanics.external_target,
              parameters: bundle.mechanics.parameters,
              config_revision: bundle.mechanics.config_revision,
              auth_verified_revision: bundle.mechanics.auth_verified_revision,
              auth_config_fingerprint: bundle.mechanics.auth_config_fingerprint,
              canonical_account_updated_at: epoch.canonicalAccountUpdatedAt,
              legacy_connection_updated_at: epoch.legacyConnectionUpdatedAt,
              oauth_secret_id: epoch.oauthSecretId,
              oauth_secret_updated_at: epoch.oauthSecretUpdatedAt,
            }),
      }
      const consumed = await (trx as any)
        .updateTable('tool_broker_write_command')
        .set({ result_json: jsonb(claim), updated_at: claimedAt })
        .where('tenant_id', '=', input.tenantId)
        .where('proposal_id', '=', input.proposalId)
        .where('id', '=', input.commandId)
        .where('action_log_id', '=', input.actionLogId)
        .where('status', '=', 'executing')
        .where('result_json', 'is', null)
        .where('error_json', 'is', null)
        .where('completed_at', 'is', null)
        .returning('id')
        .executeTakeFirst()
      if (!consumed) {
        throw new ToolBrokerWriteError(
          'WRITE_EXECUTION_STATE_INVALID',
          'The provider dispatch claim was already consumed or changed.'
        )
      }
      return { value, claim }
    })
  }

  async withProviderDispatchFence<T>(
    input: DispatchIdentity & { claim: ToolBrokerWriteDispatchClaim },
    operation: (state: LockedProviderDispatchState) => Promise<T>
  ): Promise<T> {
    return this.db.transaction().execute(async (transaction) => {
      const trx = transaction as Trx
      const lockKey = toolBrokerRolloutLockKey(
        input.tenantId,
        input.claim.capability_id,
        input.claim.capability_version
      )
      await sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(trx)

      const claimed = await (trx as any)
        .selectFrom('tool_broker_write_command as command')
        .innerJoin('tool_broker_write_proposal as proposal', 'proposal.id', 'command.proposal_id')
        .innerJoin('tool_broker_write_audit as audit', 'audit.command_id', 'command.id')
        .innerJoin('action_log as action', 'action.id', 'command.action_log_id')
        .select([
          'command.status as command_status',
          'command.result_json as command_result',
          'command.error_json as command_error',
          'command.completed_at as command_completed_at',
          'proposal.status as proposal_status',
          'proposal.mechanics_json',
          'audit.status as audit_status',
          'action.status as action_status',
        ])
        .where('command.tenant_id', '=', input.tenantId)
        .where('command.id', '=', input.commandId)
        .where('proposal.id', '=', input.proposalId)
        .where('command.action_log_id', '=', input.actionLogId)
        .where('audit.action_log_id', '=', input.actionLogId)
        .forUpdate()
        .executeTakeFirst()
      if (
        !claimed ||
        claimed.command_status !== 'executing' ||
        claimed.proposal_status !== 'executing' ||
        claimed.audit_status !== 'executing' ||
        claimed.action_status !== 'queued' ||
        claimed.command_error !== null ||
        claimed.command_completed_at !== null ||
        !matchesToolBrokerWriteDispatchClaim(claimed.command_result, input.claim)
      ) {
        throw new ToolBrokerWriteError(
          'WRITE_EXECUTION_STATE_INVALID',
          'The exact provider dispatch claim is no longer active.'
        )
      }

      const mechanics = toolBrokerWriteMechanicsSchema.parse(claimed.mechanics_json)
      const epoch = await lockMutableDispatchState(trx, input.tenantId, mechanics)
      const bundle = await new ToolBrokerWriteArtifactStore(trx as any).get(
        input.tenantId,
        input.proposalId
      )
      if (!bundle || !claimMatchesBundle(input.claim, input, bundle, epoch)) {
        throw new ToolBrokerWriteError(
          'WRITE_EXECUTION_STATE_INVALID',
          'The durable provider dispatch claim no longer matches the locked authorization epoch.'
        )
      }
      return operation({ db: trx as any, bundle, claim: input.claim })
    })
  }
}

export class ToolBrokerWriteDispatchFence {
  constructor(
    private readonly store: ToolBrokerWriteDispatchFenceStore = new KyselyToolBrokerWriteDispatchFenceStore(),
    private readonly executionEnabledForTenant: (tenantId: string) => boolean = () =>
      isToolBrokerControlledWriteEnabled(),
    private readonly createValidator: (db: Db) => ToolBrokerWritePreconditionValidatorPort = (db) =>
      new ToolBrokerWritePreconditionValidator(db, new ToolBrokerRolloutService(db))
  ) {}

  private async validateLockedState(input: {
    tenantId: string
    commandId: string
    actionLogId: string
    expectedDecisionId: string | null
    db: Db
    bundle: StoredToolBrokerWriteBundle
  }): Promise<void> {
    if (!this.executionEnabledForTenant(input.tenantId)) {
      throw new ToolBrokerWriteError(
        'WRITE_EXECUTION_DISABLED',
        'Controlled Tool Broker writes were disabled before provider dispatch.'
      )
    }
    if (
      input.bundle.proposal.preconditions.expected_decision_id !== input.expectedDecisionId ||
      input.bundle.proposal.preconditions.expected_write_authorization_revision !==
        input.bundle.mechanics.write_authorization_revision ||
      !input.bundle.command ||
      input.bundle.command.id !== input.commandId ||
      input.bundle.command.action_log_id !== input.actionLogId
    ) {
      throw new ToolBrokerWriteError(
        'WRITE_REVALIDATION_FAILED',
        'The exact confirmed command, rollout decision, or write authorization changed.'
      )
    }

    const validation = await this.createValidator(input.db).validate({
      tenantId: input.tenantId,
      bundle: input.bundle,
      now: new Date(),
    })
    if (!validation.valid) {
      throw new ToolBrokerWriteError(
        'WRITE_REVALIDATION_FAILED',
        'The controlled write became stale before provider dispatch.',
        { issues: validation.issues }
      )
    }
  }

  async dispatch<T>(input: {
    tenantId: string
    proposalId: string
    commandId: string
    actionLogId: string
    expectedDecisionId: string | null
    operation: (
      bundle: StoredToolBrokerWriteBundle,
      claim: ToolBrokerWriteDispatchClaim,
      db: Db
    ) => Promise<T>
  }): Promise<T> {
    const claimed = await this.store.withLockedState(input, async ({ db, bundle }) => {
      await this.validateLockedState({ ...input, db, bundle })
      return bundle
    })
    if (!claimMatchesBundle(claimed.claim, input, claimed.value)) {
      throw new ToolBrokerWriteError(
        'WRITE_EXECUTION_STATE_INVALID',
        'The durable provider dispatch claim does not match the locked command.'
      )
    }

    return this.store.withProviderDispatchFence(
      { ...input, claim: claimed.claim },
      async ({ db, bundle, claim }) => {
        if (!claimMatchesBundle(claim, input, bundle)) {
          throw new ToolBrokerWriteError(
            'WRITE_EXECUTION_STATE_INVALID',
            'The provider dispatch claim changed before final validation.'
          )
        }
        await this.validateLockedState({ ...input, db, bundle })
        return input.operation(bundle, claim, db)
      }
    )
  }
}
