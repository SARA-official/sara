import { getConnectorOAuthProfile, type ConnectorOAuthProvider } from '../services/ConnectorOAuthProfiles'
import { randomUUID } from 'node:crypto'
import { UCONNECTOR_KEYLESS_WRITE_DISABLED_REASON } from '../services/uconnector/types'
import { type Kysely } from 'kysely'
import { getDatabase } from '../config/database'
import { assertHatBelongsToTenant, getOrCreateUnassignedHatId } from '../services/hat-context'
import { ConnectorDefinitionRepository } from './ConnectorDefinitionRepository'
import { parseConnectorDefinition } from './ConnectorDefinitionCompiler'
import { connectorAuthFingerprint } from './ConnectorAuthFingerprint'
import type { ConnectionHandle, ConnectorContext, ConnectionUse } from './contracts'

const LEGACY_CONNECTOR_KEY = 'legacy.uconnector'

export type GenericConnectionOwnerScope = 'tenant' | 'user'

export type UconnectorAuthMode = 'api_key_header' | 'api_key_query' | 'bearer' | 'none'
export type UconnectorAuthState =
  | 'missing'
  | 'unverified'
  | 'verifying'
  | 'verified'
  | 'limited_permissions'
  | 'rejected'
  | 'unreachable'
  | 'indeterminate'

/** Server-produced verification evidence; this deliberately has no raw credential field. */
export interface GenericConnectionVerificationResult {
  authState: UconnectorAuthState
  auth?: {
    mode: UconnectorAuthMode
    headerName?: string | null
    queryParamName?: string | null
    valueTemplate?: string | null
  }
  fingerprint?: string
  probe?: Record<string, unknown>
  error?: Record<string, unknown>
  verifiedAt?: Date
}

const LEGACY_TECHNICAL_COLUMNS = [
  'display_name',
  'base_url',
  'auth_mode',
  'auth_header_name',
  'auth_query_param_name',
  'auth_value_template',
  'credential_api_key_id',
  'credential_revision',
  'auth_state',
  'auth_verified_revision',
  'auth_config_fingerprint',
  'auth_verified_config_fingerprint',
  'auth_verified_at',
  'auth_stale_at',
  'health_checked_at',
  'health_probe_json',
  'health_error_json',
  'openapi_url',
  'postman_url',
  'docs_url',
  'status',
  'status_message',
  'last_tested_at',
  'last_discovered_at',
  'last_error_json',
  'metadata_json',
] as const

const GENERIC_CONNECTION_MUTABLE_COLUMNS = [
  'display_name',
  'base_url',
  'auth_mode',
  'auth_header_name',
  'auth_query_param_name',
  'auth_value_template',
  'credential_api_key_id',
  'credential_revision',
  'openapi_url',
  'postman_url',
  'docs_url',
  'status',
  'status_message',
  'metadata_json',
] as const

export interface LegacyConnectionRowInput {
  id: string
  display_name: string
  base_url: string
  auth_mode: 'api_key_header' | 'api_key_query' | 'bearer' | 'none'
  auth_header_name?: string | null
  auth_query_param_name?: string | null
  auth_value_template?: string | null
  credential_api_key_id?: string | null
  credential_revision?: number
  status: 'draft' | 'connected' | 'error' | 'paused'
  metadata_json?: Record<string, unknown>
  [column: string]: unknown
}

export interface ConnectionAccountIdentity {
  id: string
  tenant_id: string
  user_id: string | null
  provider: string | null
  scope_type: 'user' | 'tenant'
  connector_key: string | null
  connector_definition_revision_id: string | null
  config_revision: number
  status: 'active' | 'revoked' | 'error' | 'paused'
  account_label: string
  account_email: string | null
  provider_account_id: string | null
  provider_tenant_id: string | null
  deleted_at: string | null
  deleted_by: string | null
  purge_at: string | null
}

export interface ConnectionPageAccessScope {
  /** Derived by the caller from authenticated identity and existing workspace/Hat access. */
  userId: string
  /** Canonical account IDs for workspace legacy connections the caller may see. */
  workspaceAccountIds: readonly string[]
}

export interface ConnectionPage {
  items: ConnectionAccountIdentity[]
  page: {
    has_more: boolean
    next_cursor: string | null
    total_count: number | null
    count_complete: boolean
    truncated: boolean
  }
}

function statusForAccount(status: LegacyConnectionRowInput['status']): ConnectionAccountIdentity['status'] {
  if (status === 'connected') return 'active'
  if (status === 'error') return 'error'
  return 'paused'
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ created_at: createdAt.toISOString(), id })).toString('base64url')
}

function decodeCursor(cursor: string | null | undefined): { created_at: Date; id: string } | null {
  if (!cursor) return null
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      created_at?: unknown
      id?: unknown
    }
    const createdAt = new Date(String(value.created_at ?? ''))
    if (!Number.isFinite(createdAt.getTime()) || typeof value.id !== 'string' || !value.id) return null
    return { created_at: createdAt, id: value.id }
  } catch {
    return null
  }
}

/**
 * Owns canonical connection identity and the compatibility mapping to the retained
 * uconnector_connection store. Credentials remain in their existing stores.
 */
export class ConnectionRepository {
  constructor(private readonly db: Kysely<any> = getDatabase() as any) {}

  /**
   * Creates a definition-pinned generic connection and its retained technical row atomically.
   * Owner IDs are always derived from ConnectorContext; ownerScope is only the server-authorized
   * choice between workspace and personal ownership.
   */
  async createGenericConnection(input: {
    context: ConnectorContext
    ownerScope: GenericConnectionOwnerScope
    definitionRevisionId: string
    row: LegacyConnectionRowInput
    hatIds?: readonly string[]
  }): Promise<{ account: ConnectionAccountIdentity; legacyConnectionId: string }> {
    const tenantId = this.requireTenant(input.context)
    const userId = this.deriveOwnerUserId(input.context, input.ownerScope)
    if (!input.row.id?.trim()) throw new Error('A server-generated technical connection id is required.')
    const actorId = this.humanActorId(input.context)
    const now = new Date()

    return this.db.transaction().execute(async (trx) => {
      const revision = await new ConnectorDefinitionRepository(trx as any).getPublishedByIdVisibleToTenant(
        tenantId,
        input.definitionRevisionId
      )
      if (!revision) throw this.notFound()
      const manifest = parseConnectorDefinition(revision.manifest_json)
      if (
        manifest.supported_owner_scopes &&
        !manifest.supported_owner_scopes.includes(input.ownerScope)
      ) {
        throw new Error('Connector definition does not support this connection owner scope.')
      }
      if (revision.connector_key === LEGACY_CONNECTOR_KEY) {
        throw new Error('The legacy compatibility connector cannot be selected as a generic definition.')
      }

      await this.assertApiKeyLocator(trx, tenantId, input.row.credential_api_key_id ?? null, input.row.id)
      const initialLegacyStatus = input.row.status === 'paused' ? 'paused' : 'draft'

      const account = await (trx as any)
        .insertInto('integration_account')
        .values({
          id: randomUUID(),
          tenant_id: tenantId,
          user_id: userId,
          provider: null,
          scope_type: input.ownerScope,
          connector_key: revision.connector_key,
          connector_definition_revision_id: revision.id,
          config_revision: 1,
          account_email: null,
          account_label: input.row.display_name,
          provider_account_id: null,
          provider_tenant_id: null,
          oauth_client_config_id: null,
          is_primary: false,
          status: statusForAccount(initialLegacyStatus),
          enabled_products: { mail: false, contacts: false, calendar: false },
          capabilities: {},
          delta_cursor: {},
          heartbeat_sync_enabled: false,
          next_sync_at: now,
          processing_attempts: 0,
          last_heartbeat_error: null,
          created_at: now,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      const technicalValues: Record<string, unknown> = {}
      for (const column of LEGACY_TECHNICAL_COLUMNS) {
        if (Object.prototype.hasOwnProperty.call(input.row, column)) {
          technicalValues[column] = input.row[column]
        }
      }
      // A new connection starts unverified and can never create governed write authority.
      technicalValues.status = initialLegacyStatus
      technicalValues.auth_state = input.row.credential_api_key_id ? 'unverified' : 'missing'
      technicalValues.auth_config_fingerprint = connectorAuthFingerprint({
        base_url: input.row.base_url,
        auth_mode: input.row.auth_mode,
        auth_header_name: input.row.auth_header_name ?? null,
        auth_query_param_name: input.row.auth_query_param_name ?? null,
        auth_value_template: input.row.auth_value_template ?? null,
      })
      technicalValues.auth_verified_revision = null
      technicalValues.auth_verified_config_fingerprint = null
      technicalValues.auth_verified_at = null
      technicalValues.auth_stale_at = null
      technicalValues.reads_enabled = false
      technicalValues.read_authorization_revision = 0
      technicalValues.writes_enabled = false
      technicalValues.write_authorization_revision = 0
      technicalValues.writes_enabled_at = null
      technicalValues.writes_enabled_by = null

      await (trx as any)
        .insertInto('uconnector_connection')
        .values({
          ...technicalValues,
          id: input.row.id,
          tenant_id: tenantId,
          canonical_account_id: account.id,
          created_by: actorId,
          updated_by: actorId,
          created_at: now,
          updated_at: now,
        })
        .execute()

      // Personal generic connections remain private until an explicit sharing contract exists.
      if (input.ownerScope === 'tenant') {
        const assignments = input.hatIds?.length
          ? Array.from(new Set(input.hatIds))
          : [await getOrCreateUnassignedHatId(trx as any, tenantId)]
        for (const hatId of assignments) {
          await assertHatBelongsToTenant(trx as any, hatId, tenantId)
        }
        if (assignments.length) {
          await (trx as any)
            .insertInto('uconnector_hat_assignment')
            .values(assignments.map((hatId) => ({
              tenant_id: tenantId,
              connection_id: input.row.id,
              hat_id: hatId,
              created_by: actorId,
              created_at: now,
            })))
            .execute()
        }
      } else if (input.hatIds?.length) {
        throw new Error('Personal connections cannot be shared through workspace Hat assignments.')
      }

      return {
        account: this.mapAccount(account),
        legacyConnectionId: input.row.id,
      }
    })
  }

  async updateGenericConnection(input: {
    context: ConnectorContext
    handle: ConnectionHandle
    expectedConfigRevision: number
    expectedVerificationFence?: {
      credential_api_key_id: string | null
      credential_revision: number
      auth_config_fingerprint: string | null
    }
    expectedAuthState?: string | null
    patch: Record<string, unknown>
    hatIds?: readonly string[]
  }): Promise<ConnectionAccountIdentity> {
    return this.db.transaction().execute(async (trx) => {
      const { account, legacy } = await this.lockGenericPair(trx, input.context, input.handle)
      if (account.status === 'revoked') throw this.notFound()
      this.assertVerificationFence(legacy, input.expectedVerificationFence, input.expectedAuthState)
      if (Number(account.config_revision) !== input.expectedConfigRevision) {
        throw this.revisionConflict('Connection configuration changed; reload before updating.')
      }

      const patch = { ...input.patch }
      for (const key of Object.keys(patch)) {
        if (!GENERIC_CONNECTION_MUTABLE_COLUMNS.includes(key as (typeof GENERIC_CONNECTION_MUTABLE_COLUMNS)[number])) {
          throw new Error('Connection metadata patch contains an unsupported field.')
        }
      }
      if (patch.status !== undefined && patch.status !== 'draft' && patch.status !== 'paused') {
        throw new Error('Connection status is derived from verification and cannot be set directly.')
      }
      const credentialLocatorChanged =
        (Object.prototype.hasOwnProperty.call(patch, 'credential_api_key_id') &&
          patch.credential_api_key_id !== legacy.credential_api_key_id) ||
        (Object.prototype.hasOwnProperty.call(patch, 'credential_revision') &&
          Number(patch.credential_revision) !== Number(legacy.credential_revision ?? 0))
      if (credentialLocatorChanged) {
        if (Number(patch.credential_revision) !== Number(legacy.credential_revision ?? 0) + 1) {
          throw new Error('Credential revision must advance exactly once when the credential changes.')
        }
        const credentialId = Object.prototype.hasOwnProperty.call(patch, 'credential_api_key_id')
          ? patch.credential_api_key_id
          : legacy.credential_api_key_id
        if (credentialId !== null && credentialId !== undefined && typeof credentialId !== 'string') {
          throw new Error('Connection credential locator is invalid.')
        }
        await this.assertApiKeyLocator(
          trx,
          input.context.tenant_id,
          typeof credentialId === 'string' ? credentialId : null,
          legacy.id
        )
      }

      let desiredHatIds: string[] | undefined
      let hatPolicyChanged = false
      if (input.hatIds !== undefined) {
        if (account.scope_type === 'user' && input.hatIds.length > 0) {
          throw new Error('Personal connections cannot be shared through workspace Hat assignments.')
        }
        desiredHatIds = account.scope_type === 'tenant'
          ? input.hatIds.length
            ? Array.from(new Set(input.hatIds))
            : [await getOrCreateUnassignedHatId(trx as any, input.context.tenant_id)]
          : []
        for (const hatId of desiredHatIds) await assertHatBelongsToTenant(trx as any, hatId, input.context.tenant_id)
        const currentRows = await (trx as any)
          .selectFrom('uconnector_hat_assignment')
          .select('hat_id')
          .where('tenant_id', '=', input.context.tenant_id)
          .where('connection_id', '=', legacy.id)
          .execute()
        const currentHatIds = Array.from(new Set(currentRows.map((row: any) => String(row.hat_id)))).sort()
        const nextHatIds = [...desiredHatIds].sort()
        hatPolicyChanged =
          currentHatIds.length !== nextHatIds.length ||
          currentHatIds.some((hatId, index) => hatId !== nextHatIds[index])
      }

      const now = new Date()
      const next = { ...legacy, ...patch }
      const authorityChanged = [
        'base_url',
        'auth_mode',
        'auth_header_name',
        'auth_query_param_name',
        'auth_value_template',
        'credential_api_key_id',
        'credential_revision',
        'status',
        'metadata_json',
      ].some((key) => Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== legacy[key])
      const mutableMetadataChanged = GENERIC_CONNECTION_MUTABLE_COLUMNS.some(
        (key) => Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== legacy[key]
      )
      const revisionChanged = mutableMetadataChanged || hatPolicyChanged
      if (authorityChanged) {
        const fingerprintInput = {
          base_url: String(next.base_url ?? ''),
          auth_mode: next.auth_mode as UconnectorAuthMode,
          auth_header_name: next.auth_header_name as string | null,
          auth_query_param_name: next.auth_query_param_name as string | null,
          auth_value_template: next.auth_value_template as string | null,
          static_headers_json: (next.metadata_json as Record<string, any> | null)?.static_headers_json,
        }
        patch.auth_config_fingerprint = connectorAuthFingerprint(fingerprintInput)
        patch.auth_state = next.credential_api_key_id ? 'unverified' : 'missing'
        patch.auth_verified_revision = null
        patch.auth_verified_config_fingerprint = null
        patch.auth_verified_at = null
        patch.auth_stale_at = null
      }

      await (trx as any)
        .updateTable('uconnector_connection')
        .set({ ...patch, updated_by: this.humanActorId(input.context), updated_at: now })
        .where('tenant_id', '=', input.context.tenant_id)
        .where('id', '=', legacy.id)
        .execute()

      const updated = await (trx as any)
        .updateTable('integration_account')
        .set({
          account_label: next.display_name,
          status: statusForAccount(next.status),
          ...(revisionChanged ? { config_revision: Number(account.config_revision) + 1 } : {}),
          updated_at: now,
        })
        .where('tenant_id', '=', input.context.tenant_id)
        .where('id', '=', account.id)
        .where('config_revision', '=', input.expectedConfigRevision)
        .returningAll()
        .executeTakeFirst()
      if (!updated) throw this.revisionConflict('Connection configuration changed; reload before updating.')

      if (input.hatIds !== undefined) {
        await (trx as any)
          .deleteFrom('uconnector_hat_assignment')
          .where('tenant_id', '=', input.context.tenant_id)
          .where('connection_id', '=', legacy.id)
          .execute()
        if (desiredHatIds?.length) {
          await (trx as any)
            .insertInto('uconnector_hat_assignment')
            .values(desiredHatIds.map((hatId) => ({
              tenant_id: input.context.tenant_id,
              connection_id: legacy.id,
              hat_id: hatId,
              created_by: this.humanActorId(input.context),
              created_at: now,
            })))
            .execute()
        }
      }

      return this.mapAccount(updated)
    })
  }

  async archiveConnection(input: {
    context: ConnectorContext
    handle: ConnectionHandle
    expectedConfigRevision?: number
  }): Promise<ConnectionAccountIdentity> {
    return this.db.transaction().execute(async (trx) => {
      const { account, legacy } = await this.lockGenericPair(trx, input.context, input.handle)
      if (
        input.expectedConfigRevision !== undefined &&
        Number(account.config_revision) !== input.expectedConfigRevision
      ) {
        throw this.revisionConflict('Connection configuration changed; reload before archiving.')
      }
      const accountNeedsArchive =
        account.status !== 'revoked' ||
        account.heartbeat_sync_enabled !== false ||
        account.is_primary !== false
      const legacyNeedsArchive =
        legacy.status !== 'paused' ||
        legacy.writes_enabled !== false ||
        legacy.writes_enabled_at !== null ||
        legacy.writes_enabled_by !== null
      if (!accountNeedsArchive && !legacyNeedsArchive) return this.mapAccount(account)

      const now = new Date()
      if (legacyNeedsArchive) {
        const legacyUpdate: Record<string, unknown> = {
          status: 'paused',
          writes_enabled: false,
          writes_enabled_at: null,
          writes_enabled_by: null,
          updated_by: this.humanActorId(input.context),
          updated_at: now,
        }
        if (legacy.writes_enabled === true) {
          legacyUpdate.write_authorization_revision = Number(legacy.write_authorization_revision ?? 0) + 1
        }
        await (trx as any)
          .updateTable('uconnector_connection')
          .set(legacyUpdate)
          .where('tenant_id', '=', input.context.tenant_id)
          .where('id', '=', legacy.id)
          .execute()
      }
      if (accountNeedsArchive) {
        await (trx as any)
          .updateTable('integration_account')
          .set({
            status: 'revoked',
            heartbeat_sync_enabled: false,
            is_primary: false,
            config_revision: Number(account.config_revision) + 1,
            updated_at: now,
          })
          .where('tenant_id', '=', input.context.tenant_id)
          .where('id', '=', account.id)
          .where('config_revision', '=', account.config_revision)
          .execute()
      }
      const archived = await (trx as any)
        .selectFrom('integration_account')
        .selectAll()
        .where('tenant_id', '=', input.context.tenant_id)
        .where('id', '=', account.id)
        .executeTakeFirstOrThrow()
      return this.mapAccount(archived)
    })
  }

  async pinGenericDefinition(input: {
    context: ConnectorContext
    handle: ConnectionHandle
    expectedConfigRevision: number
    definitionRevisionId: string
  }): Promise<ConnectionAccountIdentity> {
    return this.db.transaction().execute(async (trx) => {
      const { account } = await this.lockGenericLifecyclePair(trx, input.context, input.handle)
      if (account.status === 'revoked' || account.deleted_at) throw this.notFound()
      if (Number(account.config_revision) !== input.expectedConfigRevision) {
        throw this.revisionConflict('Connection configuration changed; reload before pinning a definition.')
      }
      const revision = await new ConnectorDefinitionRepository(trx as any).getPublishedByIdVisibleToTenant(
        input.context.tenant_id,
        input.definitionRevisionId
      )
      if (!revision) throw this.notFound()
      const manifest = parseConnectorDefinition(revision.manifest_json)
      if (
        manifest.supported_owner_scopes &&
        !manifest.supported_owner_scopes.includes(account.scope_type)
      ) {
        throw new Error('Connector definition does not support this connection owner scope.')
      }
      if (revision.connector_key === LEGACY_CONNECTOR_KEY) {
        throw new Error('The legacy compatibility connector cannot be selected as a generic definition.')
      }
      const updated = await (trx as any)
        .updateTable('integration_account')
        .set({
          connector_key: revision.connector_key,
          connector_definition_revision_id: revision.id,
          config_revision: Number(account.config_revision) + 1,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', input.context.tenant_id)
        .where('id', '=', account.id)
        .where('config_revision', '=', input.expectedConfigRevision)
        .returningAll()
        .executeTakeFirst()
      if (!updated) throw this.revisionConflict('Connection configuration changed; reload before pinning a definition.')
      return this.mapAccount(updated)
    })
  }

  async createLegacyConnection(input: {
    tenantId: string
    actorId: string | null
    row: LegacyConnectionRowInput
    hatIds?: readonly string[]
  }): Promise<ConnectionAccountIdentity> {
    const canonicalId = randomUUID()
    const now = new Date()
    const row = { ...input.row }
    delete row.canonical_account_id
    return this.db.transaction().execute(async (trx) => {
      const account = await (trx as any)
        .insertInto('integration_account')
        .values({
          id: canonicalId,
          tenant_id: input.tenantId,
          user_id: null,
          provider: null,
          scope_type: 'tenant',
          connector_key: LEGACY_CONNECTOR_KEY,
          connector_definition_revision_id: null,
          config_revision: 1,
          account_email: null,
          account_label: row.display_name,
          provider_account_id: null,
          provider_tenant_id: null,
          oauth_client_config_id: null,
          is_primary: false,
          status: statusForAccount(row.status),
          enabled_products: { mail: false, contacts: false, calendar: false },
          capabilities: {},
          delta_cursor: {},
          heartbeat_sync_enabled: false,
          next_sync_at: now,
          processing_attempts: 0,
          last_heartbeat_error: null,
          created_at: now,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      await (trx as any)
        .insertInto('uconnector_connection')
        .values({
          ...row,
          reads_enabled: false,
          read_authorization_revision: 0,
          writes_enabled: false,
          write_authorization_revision: 0,
          writes_enabled_at: null,
          writes_enabled_by: null,
          tenant_id: input.tenantId,
          canonical_account_id: canonicalId,
          created_by: input.actorId,
          updated_by: input.actorId,
        })
        .execute()

      const assignments = input.hatIds?.length
        ? Array.from(new Set(input.hatIds))
        : [await getOrCreateUnassignedHatId(trx as any, input.tenantId)]
      for (const hatId of assignments) await assertHatBelongsToTenant(trx as any, hatId, input.tenantId)
      if (assignments.length) {
        await (trx as any)
          .insertInto('uconnector_hat_assignment')
          .values(assignments.map((hatId) => ({
            tenant_id: input.tenantId,
            connection_id: row.id,
            hat_id: hatId,
            created_by: input.actorId,
            created_at: now,
          })))
          .execute()
      }
      return this.mapAccount(account)
    })
  }

  async updateLegacyConnection(input: {
    tenantId: string
    actorId: string | null
    connectionId: string
    expectedConfigRevision?: number
    expectedVerificationFence?: {
      credential_api_key_id: string | null
      credential_revision: number
      auth_config_fingerprint: string | null
    }
    expectedAuthState?: string | null
    patch: Record<string, unknown>
    hatIds?: readonly string[]
    /** Server-only: materialize a replacement inside the same locked/CAS transaction. */
    replaceCredential?: (transaction: Kysely<any>) => Promise<string>
  }): Promise<ConnectionAccountIdentity> {
    return this.writeLegacyConnection(input)
  }

  /**
   * Applies server-produced verification evidence to an explicitly mapped generic account.
   * Caller-owned management/source authorization must be checked before invocation; this
   * method additionally enforces exact personal ownership and uses the shared fenced writer.
   */
  async recordGenericVerificationResult(input: {
    context: ConnectorContext
    legacyConnectionId: string
    expectedConfigRevision: number
    expectedVerificationFence: {
      credential_api_key_id: string | null
      credential_revision: number
      auth_config_fingerprint: string | null
    }
    expectedAuthState?: string | null
    result: GenericConnectionVerificationResult
  }): Promise<boolean> {
    const tenantId = this.requireTenant(input.context)
    const verifiedAt = input.result.verifiedAt ?? (input.result.authState === 'verified' ? new Date() : null)
    const status =
      input.result.authState === 'verified'
        ? 'connected'
        : input.result.authState === 'rejected' || input.result.authState === 'unreachable'
          ? 'error'
          : 'draft'
    const statusMessage =
      input.result.authState === 'verified'
        ? null
        : input.result.authState === 'missing'
          ? 'Credentials are required before verification.'
          : input.result.authState === 'rejected'
            ? 'Authentication verification failed.'
            : input.result.authState === 'unreachable'
              ? 'Provider was unreachable during verification.'
              : input.result.authState === 'limited_permissions'
                ? 'Credentials cannot read the verification resource.'
                : input.result.authState === 'verifying'
                  ? 'Verifying a protected authenticated read.'
                  : 'Connection requires a protected authenticated read verification.'
    const fingerprint = input.result.fingerprint ?? input.expectedVerificationFence.auth_config_fingerprint
    const patch: Record<string, unknown> = {
      auth_state: input.result.authState,
      status,
      status_message: statusMessage,
      health_checked_at: new Date(),
      last_tested_at: new Date(),
      health_probe_json: input.result.probe ?? {},
      health_error_json: input.result.error ?? null,
      last_error_json: input.result.error ?? null,
    }
    if (input.result.auth) {
      patch.auth_mode = input.result.auth.mode
      patch.auth_header_name =
        input.result.auth.mode === 'api_key_header' ? input.result.auth.headerName ?? null : null
      patch.auth_query_param_name =
        input.result.auth.mode === 'api_key_query' ? input.result.auth.queryParamName ?? null : null
      patch.auth_value_template = input.result.auth.valueTemplate ?? null
      patch.auth_config_fingerprint = fingerprint
    }
    if (input.result.authState === 'verified' && verifiedAt) {
      patch.auth_verified_revision = input.expectedVerificationFence.credential_revision
      patch.auth_verified_config_fingerprint = fingerprint
      patch.auth_verified_at = verifiedAt
      patch.auth_stale_at = null
    } else if (input.result.authState !== 'verifying') {
      patch.auth_verified_revision = null
      patch.auth_verified_config_fingerprint = null
      patch.auth_verified_at = null
      patch.auth_stale_at = null
    }

    try {
      await this.writeLegacyConnection({
        tenantId,
        actorId: this.humanActorId(input.context),
        connectionId: input.legacyConnectionId,
        expectedConfigRevision: input.expectedConfigRevision,
        expectedVerificationFence: input.expectedVerificationFence,
        expectedAuthState: input.expectedAuthState,
        patch,
      }, input.context)
      return true
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'CONNECTION_VERIFICATION_INVALIDATED' || code === 'CONNECTION_REVISION_CONFLICT') return false
      throw error
    }
  }

  private async writeLegacyConnection(input: {
    tenantId: string
    actorId: string | null
    connectionId: string
    expectedConfigRevision?: number
    expectedVerificationFence?: {
      credential_api_key_id: string | null
      credential_revision: number
      auth_config_fingerprint: string | null
    }
    expectedAuthState?: string | null
    patch: Record<string, unknown>
    hatIds?: readonly string[]
    replaceCredential?: (transaction: Kysely<any>) => Promise<string>
  }, context?: ConnectorContext): Promise<ConnectionAccountIdentity> {
    return this.db.transaction().execute(async (trx) => {
      if (context && this.requireTenant(context) !== input.tenantId) throw this.notFound()
      const legacy = await (trx as any)
        .selectFrom('uconnector_connection')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.connectionId)
        .forUpdate()
        .executeTakeFirst()
      if (!legacy) throw this.notFound()

      const fence = input.expectedVerificationFence
      const verificationChanged = Boolean(
        (fence &&
          ((legacy.credential_api_key_id ?? null) !== fence.credential_api_key_id ||
            Number(legacy.credential_revision ?? 0) !== fence.credential_revision ||
            (legacy.auth_config_fingerprint ?? null) !== fence.auth_config_fingerprint)) ||
          (input.expectedAuthState !== undefined && legacy.auth_state !== input.expectedAuthState)
      )
      if (verificationChanged) {
        const error = new Error('Connection verification was invalidated by a credential or state change.') as Error & {
          code?: string
          statusCode?: number
        }
        error.code = 'CONNECTION_VERIFICATION_INVALIDATED'
        error.statusCode = 409
        throw error
      }

      // Verification writes carry an authenticated generic context and require an existing
      // definition pin. Context-free legacy metadata writes may still lazily map old rows.
      if (context && !legacy.canonical_account_id) throw this.notFound()
      const account = legacy.canonical_account_id
        ? await (trx as any)
            .selectFrom('integration_account')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', legacy.canonical_account_id)
            .forUpdate()
            .executeTakeFirst()
        : await this.ensureLegacyAccountMapping(trx, input.tenantId, legacy)
      if (!account) throw this.notFound()
      if (
        context &&
        (account.provider !== null ||
          (account.scope_type !== 'tenant' && account.scope_type !== 'user') ||
          !account.connector_key ||
          account.connector_key === LEGACY_CONNECTOR_KEY ||
          !account.connector_definition_revision_id ||
          (account.scope_type === 'tenant' ? account.user_id !== null : !account.user_id))
      ) throw this.notFound()
      this.assertLegacyActorAndScope({
        tenantId: input.tenantId,
        actorId: input.actorId,
        account,
        context,
      })
      if (
        input.expectedConfigRevision !== undefined &&
        Number(account.config_revision) !== input.expectedConfigRevision
      ) {
        const error = new Error('Connection configuration changed; reload before updating.') as Error & {
          code?: string
          statusCode?: number
        }
        error.code = 'CONNECTION_REVISION_CONFLICT'
        error.statusCode = 409
        throw error
      }

      const patch = { ...input.patch }
      if (input.replaceCredential) {
        patch.credential_api_key_id = await input.replaceCredential(trx)
        patch.credential_revision = Number(legacy.credential_revision ?? 0) + 1
      }
      if (context && legacy.status === 'paused' && patch.status !== undefined) {
        patch.status = 'paused'
      }
      const writableColumns = new Set([
        'display_name', 'base_url', 'auth_mode', 'auth_header_name', 'auth_query_param_name',
        'auth_value_template', 'credential_api_key_id', 'credential_revision', 'auth_state',
        'auth_config_fingerprint', 'auth_verified_revision', 'auth_verified_config_fingerprint',
        'auth_verified_at', 'auth_stale_at', 'health_checked_at', 'health_probe_json',
        'health_error_json', 'writes_enabled', 'write_authorization_revision', 'writes_enabled_at',
        'writes_enabled_by', 'openapi_url', 'postman_url', 'docs_url', 'mcp_url', 'status', 'status_message',
        'last_tested_at', 'last_discovered_at', 'last_error_json', 'metadata_json',
      ])
      for (const key of Object.keys(patch)) if (!writableColumns.has(key)) delete patch[key]
      const next = { ...legacy, ...patch }
      const authorityChanged = [
        'base_url',
        'mcp_url',
        'auth_mode',
        'auth_header_name',
        'auth_query_param_name',
        'auth_value_template',
        'credential_api_key_id',
        'credential_revision',
        'status',
        'writes_enabled',
        'write_authorization_revision',
        'metadata_json',
      ].some((key) => Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== legacy[key])

      await (trx as any)
        .updateTable('uconnector_connection')
        .set({ ...patch, updated_by: input.actorId, updated_at: new Date() })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.connectionId)
        .execute()

      const accountUpdate: Record<string, unknown> = {
        account_label: next.display_name,
        status: statusForAccount(next.status),
        updated_at: new Date(),
      }
      if (authorityChanged) accountUpdate.config_revision = Number(account.config_revision) + 1
      await (trx as any)
        .updateTable('integration_account')
        .set(accountUpdate)
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', account.id)
        .execute()

      if (input.hatIds !== undefined) {
        await (trx as any)
          .deleteFrom('uconnector_hat_assignment')
          .where('tenant_id', '=', input.tenantId)
          .where('connection_id', '=', input.connectionId)
          .execute()
        const assignments = input.hatIds.length
          ? Array.from(new Set(input.hatIds))
          : [await getOrCreateUnassignedHatId(trx as any, input.tenantId)]
        for (const hatId of assignments) await assertHatBelongsToTenant(trx as any, hatId, input.tenantId)
        if (assignments.length) {
          await (trx as any)
            .insertInto('uconnector_hat_assignment')
            .values(assignments.map((hatId) => ({
              tenant_id: input.tenantId,
              connection_id: input.connectionId,
              hat_id: hatId,
              created_by: input.actorId,
              created_at: new Date(),
            })))
            .execute()
        }
      }

      const refreshed = await (trx as any)
        .selectFrom('integration_account')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', account.id)
        .executeTakeFirstOrThrow()
      return this.mapAccount(refreshed)
    })
  }

  async completePipedriveOAuthInTransaction(
    trx: Kysely<any>, input: Parameters<ConnectionRepository['completeConnectorOAuthInTransaction']>[1]
  ): Promise<ConnectionAccountIdentity> {
    return this.completeConnectorOAuthInTransaction(trx, { ...input, providerProfile: 'pipedrive', connectorKey: 'pipedrive' })
  }

  async completeConnectorOAuthInTransaction(
    trx: Kysely<any>,
    input: {
      providerProfile?: ConnectorOAuthProvider
      connectorKey?: string
      context: ConnectorContext
      handle: ConnectionHandle
      expectedConfigRevision: number
      apiDomain: string
      credentialRevision: number
      oauthClientConfigId: string
      oauthClientConfigVersion: number
      oauthClientConfigFingerprint: string
      providerAccountId: string
      providerTenantId: string
      accountEmail?: string | null
    }
  ): Promise<ConnectionAccountIdentity> {
    const providerProfile = input.providerProfile ?? 'pipedrive'
    const connectorKey = input.connectorKey ?? providerProfile
    const profile = getConnectorOAuthProfile(providerProfile)
    if (
      input.handle.kind !== 'legacy_uconnector' ||
      input.context.principal.kind !== 'human' ||
      input.context.principal.on_behalf_of_user_id !== null
    ) {
      throw this.notFound()
    }
    const apiDomain = profile.normalizeApiDomain(input.apiDomain)
    if (
      !Number.isSafeInteger(input.credentialRevision) ||
      input.credentialRevision < 1 ||
      !input.providerAccountId.trim() ||
      !input.providerTenantId.trim()
    ) {
      throw new Error('Pipedrive OAuth identity binding is incomplete.')
    }

    const legacy = await (trx as any)
      .selectFrom('uconnector_connection')
      .selectAll()
      .where('tenant_id', '=', input.context.tenant_id)
      .where('id', '=', input.handle.id)
      .forUpdate()
      .executeTakeFirst()
    if (!legacy) throw this.notFound()

    const account = await (trx as any)
      .selectFrom('integration_account')
      .selectAll()
      .where('tenant_id', '=', input.context.tenant_id)
      .where('id', '=', legacy.canonical_account_id)
      .forUpdate()
      .executeTakeFirst()
    if (
      !account ||
      legacy.canonical_account_id !== account.id ||
      account.provider !== null ||
      account.scope_type !== 'tenant' ||
      account.user_id !== null ||
      account.connector_key !== connectorKey ||
      !account.connector_definition_revision_id ||
      account.deleted_at != null ||
      account.status === 'revoked'
    ) {
      throw this.notFound()
    }
    const pinnedDefinition = await new ConnectorDefinitionRepository(trx as any)
      .getPublishedByIdVisibleToTenant(input.context.tenant_id, account.connector_definition_revision_id)
    if (!pinnedDefinition || pinnedDefinition.connector_key !== connectorKey) {
      throw this.notFound()
    }
    const manifest = parseConnectorDefinition(pinnedDefinition.manifest_json)
    if (
      pinnedDefinition.owner_scope !== 'platform' ||
      manifest.profile !== 'managed' ||
      !manifest.auth_profiles.some(
        (profile) => profile.kind === 'oauth2' && profile.provider_profile === providerProfile
      ) ||
      (manifest.supported_owner_scopes && !manifest.supported_owner_scopes.includes('tenant'))
    ) {
      throw this.notFound()
    }
    if (Number(account.config_revision) !== input.expectedConfigRevision) {
      return this.throwRevisionConflict('Connection configuration changed during Pipedrive OAuth.')
    }
    const deletedIdentity = await (trx as any)
      .selectFrom('integration_account')
      .select('id')
      .where('tenant_id', '=', input.context.tenant_id)
      .where('provider', 'is', null)
      .where('scope_type', '=', 'tenant')
      .where('user_id', 'is', null)
      .where('connector_key', '=', connectorKey)
      .where('provider_account_id', '=', input.providerAccountId.trim())
      .where('deleted_at', 'is not', null)
      .where('id', '!=', account.id)
      .forUpdate()
      .executeTakeFirst()
    if (deletedIdentity) {
      const error = new Error('This Pipedrive account is in Trash; restore the existing connection to reconnect.') as Error & {
        code?: string
        statusCode?: number
      }
      error.code = 'CONNECTION_EXTERNAL_ACCOUNT_IN_TRASH'
      error.statusCode = 409
      throw error
    }
    const grantSecret = await (trx as any)
      .selectFrom('integration_secret')
      .select(['metadata', 'scopes'])
      .where('integration_account_id', '=', account.id)
      .where('secret_kind', '=', 'oauth2')
      .orderBy('updated_at', 'desc')
      .forUpdate()
      .executeTakeFirst()
    const grant = grantSecret?.metadata && typeof grantSecret.metadata === 'object'
      ? grantSecret.metadata as Record<string, unknown>
      : {}
    const grantedScopes = Array.isArray(grantSecret?.scopes)
      ? grantSecret.scopes.filter((scope: unknown): scope is string => typeof scope === 'string').sort()
      : []
    const requiredScopes = [...profile.defaultScopes].sort()
    if (
      grant.oauth_provider !== providerProfile ||
      grant.oauth_client_config_id !== input.oauthClientConfigId ||
      Number(grant.oauth_client_config_version) !== input.oauthClientConfigVersion ||
      grant.oauth_client_config_fingerprint !== input.oauthClientConfigFingerprint ||
      Number(grant.credential_revision) !== input.credentialRevision ||
      grant.api_domain !== apiDomain ||
      grant.provider_account_id !== input.providerAccountId.trim() ||
      grant.provider_tenant_id !== input.providerTenantId.trim() ||
      grantedScopes.length !== requiredScopes.length ||
      grantedScopes.some((scope: string, index: number) => scope !== requiredScopes[index])
    ) {
      throw new Error('Pipedrive OAuth identity does not match the stored grant.')
    }

    const now = new Date()
    const credentialRevision = input.credentialRevision
    const fingerprint = connectorAuthFingerprint({
      base_url: apiDomain,
      auth_mode: 'bearer',
      auth_header_name: null,
      auth_query_param_name: null,
      auth_value_template: null,
    })
    const disableWrites = legacy.writes_enabled === true
    await (trx as any)
      .updateTable('uconnector_connection')
      .set({
        base_url: apiDomain,
        auth_mode: 'bearer',
        auth_header_name: null,
        auth_query_param_name: null,
        auth_value_template: null,
        credential_api_key_id: null,
        credential_revision: credentialRevision,
        auth_state: 'verified',
        auth_config_fingerprint: fingerprint,
        auth_verified_revision: credentialRevision,
        auth_verified_config_fingerprint: fingerprint,
        auth_verified_at: now,
        auth_stale_at: null,
        status: 'connected',
        status_message: null,
        writes_enabled: false,
        ...(disableWrites
          ? {
              write_authorization_revision: Number(legacy.write_authorization_revision ?? 0) + 1,
              writes_enabled_at: null,
              writes_enabled_by: null,
            }
          : {}),
        updated_by: input.context.principal.id,
        updated_at: now,
      })
      .where('tenant_id', '=', input.context.tenant_id)
      .where('id', '=', legacy.id)
      .execute()

    const updated = await (trx as any)
      .updateTable('integration_account')
      .set({
        provider_account_id: input.providerAccountId.trim(),
        provider_tenant_id: input.providerTenantId.trim(),
        account_email: input.accountEmail?.trim() || account.account_email || null,
        status: 'active',
        last_heartbeat_error: null,
        config_revision: Number(account.config_revision) + 1,
        updated_at: now,
      })
      .where('tenant_id', '=', input.context.tenant_id)
      .where('id', '=', account.id)
      .where('provider', 'is', null)
      .where('connector_key', '=', connectorKey)
      .where('deleted_at', 'is', null)
      .where('config_revision', '=', input.expectedConfigRevision)
      .returningAll()
      .executeTakeFirst()
    if (!updated) return this.throwRevisionConflict('Connection configuration changed during Pipedrive OAuth.')
    return this.mapAccount(updated)
  }

  async softDeleteGenericConnectionInTransaction(
    trx: Kysely<any>,
    input: {
      context: ConnectorContext
      handle: ConnectionHandle
      expectedConfigRevision: number
    }
  ): Promise<{
    account: ConnectionAccountIdentity
    legacyConnectionId: string
    credentialApiKeyId: string | null
  }> {
    const { account, legacy } = await this.lockGenericLifecyclePair(trx, input.context, input.handle)
    if (Number(account.config_revision) !== input.expectedConfigRevision) {
      throw this.revisionConflict('Connection configuration changed; reload before deleting.')
    }
    if (account.deleted_at) {
      return {
        account: this.mapAccount(account),
        legacyConnectionId: legacy.id,
        credentialApiKeyId: null,
      }
    }

    const now = new Date()
    const purgeAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000)
    const updated = await (trx as any)
      .updateTable('integration_account')
      .set({
        deleted_at: now,
        deleted_by: input.context.principal.id,
        purge_at: purgeAt,
        config_revision: Number(account.config_revision) + 1,
      })
      .where('tenant_id', '=', input.context.tenant_id)
      .where('id', '=', account.id)
      .where('deleted_at', 'is', null)
      .where('config_revision', '=', input.expectedConfigRevision)
      .returningAll()
      .executeTakeFirst()
    if (!updated) throw this.revisionConflict('Connection configuration changed; reload before deleting.')

    const credentialApiKeyId = typeof legacy.credential_api_key_id === 'string'
      ? legacy.credential_api_key_id
      : null
    await (trx as any)
      .updateTable('uconnector_connection')
      .set({
        credential_api_key_id: null,
        auth_state: 'missing',
        auth_verified_revision: null,
        auth_verified_config_fingerprint: null,
        auth_verified_at: null,
        auth_stale_at: now,
      })
      .where('tenant_id', '=', input.context.tenant_id)
      .where('id', '=', legacy.id)
      .execute()

    return {
      account: this.mapAccount(updated),
      legacyConnectionId: legacy.id,
      credentialApiKeyId,
    }
  }

  async restoreGenericConnectionInTransaction(
    trx: Kysely<any>,
    input: {
      context: ConnectorContext
      handle: ConnectionHandle
      expectedConfigRevision: number
    }
  ): Promise<ConnectionAccountIdentity> {
    const { account } = await this.lockGenericLifecyclePair(trx, input.context, input.handle)
    if (Number(account.config_revision) !== input.expectedConfigRevision) {
      throw this.revisionConflict('Connection configuration changed; reload before restoring.')
    }
    if (!account.deleted_at) {
      const error = new Error('Connection is not deleted.') as Error & { code?: string; statusCode?: number }
      error.code = 'CONNECTION_NOT_DELETED'
      error.statusCode = 409
      throw error
    }
    const purgeAt = account.purge_at instanceof Date
      ? account.purge_at
      : new Date(String(account.purge_at ?? ''))
    if (!Number.isFinite(purgeAt.getTime()) || purgeAt.getTime() <= Date.now()) {
      const error = new Error('Connection restore window has expired.') as Error & { code?: string; statusCode?: number }
      error.code = 'CONNECTION_RESTORE_WINDOW_EXPIRED'
      error.statusCode = 410
      throw error
    }

    const updated = await (trx as any)
      .updateTable('integration_account')
      .set({
        deleted_at: null,
        deleted_by: null,
        purge_at: null,
        config_revision: Number(account.config_revision) + 1,
      })
      .where('tenant_id', '=', input.context.tenant_id)
      .where('id', '=', account.id)
      .where('deleted_at', 'is not', null)
      .where('config_revision', '=', input.expectedConfigRevision)
      .returningAll()
      .executeTakeFirst()
    if (!updated) throw this.revisionConflict('Connection configuration changed; reload before restoring.')
    return this.mapAccount(updated)
  }

  private async lockGenericLifecyclePair(
    trx: Kysely<any>,
    context: ConnectorContext,
    handle: ConnectionHandle
  ): Promise<{ account: any; legacy: any }> {
    const tenantId = this.requireTenant(context)
    let legacyQuery = (trx as any)
      .selectFrom('uconnector_connection')
      .selectAll()
      .where('tenant_id', '=', tenantId)
    legacyQuery = handle.kind === 'integration_account'
      ? legacyQuery.where('canonical_account_id', '=', handle.id)
      : legacyQuery.where('id', '=', handle.id)
    const legacy = await legacyQuery.forUpdate().executeTakeFirst()
    if (!legacy) throw this.notFound()
    const account = legacy.canonical_account_id
      ? await (trx as any)
          .selectFrom('integration_account')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('id', '=', legacy.canonical_account_id)
          .forUpdate()
          .executeTakeFirst()
      : await this.ensureLegacyAccountMapping(trx, tenantId, legacy)
    const isLegacyCompatibilityIdentity =
      account?.scope_type === 'tenant' &&
      account.user_id === null &&
      account.connector_key === LEGACY_CONNECTOR_KEY &&
      account.connector_definition_revision_id === null
    const isPinnedGenericIdentity =
      typeof account?.connector_key === 'string' &&
      account.connector_key.length > 0 &&
      account.connector_key !== LEGACY_CONNECTOR_KEY &&
      typeof account.connector_definition_revision_id === 'string'
    if (
      !account ||
      account.provider !== null ||
      (account.scope_type !== 'tenant' && account.scope_type !== 'user') ||
      (account.scope_type === 'tenant' ? account.user_id !== null : !account.user_id) ||
      (!isLegacyCompatibilityIdentity && !isPinnedGenericIdentity)
    ) {
      throw this.notFound()
    }
    if (handle.kind === 'integration_account' && account.id !== handle.id) throw this.notFound()
    this.assertActorOwnsPersonalAccount(context, this.mapAccount(account))
    return { account, legacy }
  }

  async archiveLegacyConnection(input: {
    tenantId: string
    connectionId: string
    actorId: string | null
  }): Promise<ConnectionAccountIdentity> {
    return this.db.transaction().execute(async (trx) => {
      const legacy = await (trx as any)
        .selectFrom('uconnector_connection')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.connectionId)
        .forUpdate()
        .executeTakeFirst()
      if (!legacy) throw this.notFound()

      const account = await this.ensureLegacyAccountMapping(trx, input.tenantId, legacy)
      const accountNeedsArchive =
        account.status !== 'revoked' || account.heartbeat_sync_enabled !== false || account.is_primary !== false
      const legacyNeedsArchive =
        legacy.status !== 'paused' ||
        legacy.writes_enabled !== false ||
        legacy.writes_enabled_at !== null ||
        legacy.writes_enabled_by !== null

      if (!accountNeedsArchive && !legacyNeedsArchive) return this.mapAccount(account)

      const now = new Date()
      if (legacyNeedsArchive) {
        const legacyUpdate: Record<string, unknown> = {
          status: 'paused',
          writes_enabled: false,
          writes_enabled_at: null,
          writes_enabled_by: null,
          updated_by: input.actorId,
          updated_at: now,
        }
        if (legacy.writes_enabled === true) {
          legacyUpdate.write_authorization_revision =
            Number(legacy.write_authorization_revision ?? 0) + 1
        }
        await (trx as any)
          .updateTable('uconnector_connection')
          .set(legacyUpdate)
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.connectionId)
          .execute()
      }

      if (accountNeedsArchive) {
        await (trx as any)
          .updateTable('integration_account')
          .set({
            status: 'revoked',
            heartbeat_sync_enabled: false,
            is_primary: false,
            config_revision: Number(account.config_revision) + 1,
            updated_at: now,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', account.id)
          .execute()
      }

      const archived = await (trx as any)
        .selectFrom('integration_account')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', account.id)
        .executeTakeFirstOrThrow()
      return this.mapAccount(archived)
    })
  }

  async compareAndSetLegacyReadAuthorization(input: {
    context: ConnectorContext
    tenantId: string
    actorId: string
    connectionId: string
    enabled: boolean
    expectedRevision: number
  }): Promise<number | null> {
    return this.db.transaction().execute(async (trx) => {
      if (
        input.context.tenant_id !== input.tenantId ||
        input.context.principal.kind !== 'human' ||
        input.context.principal.id !== input.actorId ||
        input.context.principal.on_behalf_of_user_id !== null ||
        !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0
      ) throw this.notFound()

      const legacy = await (trx as any)
        .selectFrom('uconnector_connection')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.connectionId)
        .forUpdate()
        .executeTakeFirst()
      if (!legacy) throw this.notFound()
      const account = legacy.canonical_account_id
        ? await (trx as any).selectFrom('integration_account').selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', legacy.canonical_account_id)
            .forUpdate().executeTakeFirst()
        : await this.ensureLegacyAccountMapping(trx, input.tenantId, legacy)
      if (!account) throw this.notFound()
      this.assertLegacyActorAndScope({
        tenantId: input.tenantId, actorId: input.actorId, account, context: input.context,
      })
      if (Number(legacy.read_authorization_revision) !== input.expectedRevision) return null
      if (legacy.reads_enabled === input.enabled) return input.expectedRevision

      const revision = input.expectedRevision + 1
      const now = new Date()
      await (trx as any).updateTable('uconnector_connection').set({
        reads_enabled: input.enabled,
        read_authorization_revision: revision,
        updated_by: input.actorId,
        updated_at: now,
      }).where('tenant_id', '=', input.tenantId).where('id', '=', input.connectionId).execute()
      // Invalidate graph/proposal authority without fabricating credential-verification evidence.
      await (trx as any).updateTable('integration_account').set({
        config_revision: Number(account.config_revision) + 1,
        updated_at: now,
      }).where('tenant_id', '=', input.tenantId).where('id', '=', account.id).execute()
      return revision
    })
  }

  async compareAndSetLegacyWriteAuthorization(input: {
    context: ConnectorContext
    tenantId: string
    actorId: string
    connectionId: string
    enabled: boolean
    expectedRevision: number
  }): Promise<number | null> {
    return this.db.transaction().execute(async (trx) => {
      if (
        input.context.tenant_id !== input.tenantId ||
        input.context.principal.kind !== 'human' ||
        input.context.principal.id !== input.actorId ||
        input.context.principal.on_behalf_of_user_id !== null
      ) return null

      const legacy = await (trx as any)
        .selectFrom('uconnector_connection')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.connectionId)
        .forUpdate()
        .executeTakeFirst()
      if (!legacy) return null

      // Preserve the original Kysely CAS predicates while holding the exact tenant row lock.
      const revisionMatches = Number(legacy.write_authorization_revision ?? 0) === input.expectedRevision
      const currentlyEnabled = Boolean(legacy.writes_enabled)
      if (!revisionMatches) return null

      const account = legacy.canonical_account_id
        ? await (trx as any)
            .selectFrom('integration_account')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', legacy.canonical_account_id)
            .forUpdate()
            .executeTakeFirst()
        : await this.ensureLegacyAccountMapping(trx, input.tenantId, legacy)
      if (!account) return null
      try {
        this.assertLegacyActorAndScope({
          tenantId: input.tenantId,
          actorId: input.actorId,
          account,
          context: input.context,
        })
      } catch {
        return null
      }

      if (input.enabled && legacy.mcp_url) {
        throw Object.assign(new Error('Write access is disabled for MCP connections.'),
          { code: 'MCP_WRITE_ACCESS_DISABLED', statusCode: 409 })
      }
      if (input.enabled && legacy.auth_mode === 'none') {
        throw Object.assign(new Error(UCONNECTOR_KEYLESS_WRITE_DISABLED_REASON), {
          code: 'CONNECTION_KEYLESS_WRITES_DISABLED', statusCode: 400,
        })
      }

      // Same-state requests stay idempotent, but only after the locked owner/scope checks above.
      if (currentlyEnabled === input.enabled) return input.expectedRevision

      const verificationMatches =
        !input.enabled ||
        (legacy.status === 'connected' &&
          legacy.auth_state === 'verified' &&
          legacy.auth_verified_revision !== null &&
          legacy.auth_verified_revision !== undefined &&
          legacy.credential_revision !== null &&
          legacy.credential_revision !== undefined &&
          Number(legacy.auth_verified_revision) === Number(legacy.credential_revision) &&
          legacy.auth_verified_config_fingerprint !== null &&
          legacy.auth_verified_config_fingerprint !== undefined &&
          legacy.auth_config_fingerprint !== null &&
          legacy.auth_config_fingerprint !== undefined &&
          legacy.auth_verified_config_fingerprint === legacy.auth_config_fingerprint)
      if (!verificationMatches) return null

      const revision = input.expectedRevision + 1
      const now = new Date()
      await (trx as any)
        .updateTable('uconnector_connection')
        .set({
          writes_enabled: input.enabled,
          write_authorization_revision: revision,
          writes_enabled_at: input.enabled ? now : null,
          writes_enabled_by: input.enabled ? input.actorId : null,
          updated_by: input.actorId,
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.connectionId)
        .execute()
      await (trx as any)
        .updateTable('integration_account')
        .set({
          config_revision: Number(account.config_revision) + 1,
          updated_at: now,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', account.id)
        .execute()
      return revision
    })
  }

  /**
   * Safe preflight for legacy management routes before they inspect credentials or contact a
   * provider. Unmapped workspace rows remain compatible; mapped rows use the same account scope
   * and actor checks as the locked writers, which repeat the check before mutation.
   */
  async assertLegacyConnectionManagementActor(input: {
    tenantId: string
    actorId: string
    connectionId: string
  }): Promise<void> {
    if (!input.actorId.trim()) throw this.notFound()
    const legacy = await (this.db as any)
      .selectFrom('uconnector_connection')
      .select(['id', 'tenant_id', 'canonical_account_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst()
    if (!legacy) throw this.notFound()
    if (!legacy.canonical_account_id) return

    const account = await (this.db as any)
      .selectFrom('integration_account')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', legacy.canonical_account_id)
      .executeTakeFirst()
    if (!account) throw this.notFound()
    this.assertLegacyActorAndScope({
      tenantId: input.tenantId,
      actorId: input.actorId,
      account,
    })
  }

  async pinLegacyDefinition(input: {
    tenantId: string
    actorId: string
    connectionId: string
    expectedConfigRevision: number
    definitionRevisionId: string
  }): Promise<ConnectionAccountIdentity> {
    if (!input.actorId.trim()) throw new Error('An authenticated actor is required to pin a connector definition.')
    return this.db.transaction().execute(async (trx) => {
      const legacy = await (trx as any)
        .selectFrom('uconnector_connection')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.connectionId)
        .forUpdate()
        .executeTakeFirst()
      if (!legacy || legacy.mcp_url) throw this.notFound()

      const account = await this.ensureLegacyAccountMapping(trx, input.tenantId, legacy)
      if (
        account.provider !== null ||
        account.scope_type !== 'tenant' ||
        account.user_id !== null ||
        account.status === 'revoked'
      ) {
        throw this.notFound()
      }
      if (Number(account.config_revision) !== input.expectedConfigRevision) {
        const error = new Error('Connection configuration changed; reload before pinning a definition.') as Error & {
          code?: string
          statusCode?: number
        }
        error.code = 'CONNECTION_REVISION_CONFLICT'
        error.statusCode = 409
        throw error
      }

      const definitions = new ConnectorDefinitionRepository(trx as any)
      const revision = await definitions.getPublishedByIdVisibleToTenant(
        input.tenantId,
        input.definitionRevisionId
      )
      if (!revision) throw new Error('Published connector definition revision is not visible to this tenant.')
      const manifest = parseConnectorDefinition(revision.manifest_json)
      if (
        manifest.supported_owner_scopes &&
        !manifest.supported_owner_scopes.includes('tenant')
      ) {
        throw new Error('Connector definition does not support tenant-owned connections.')
      }

      const updated = await (trx as any)
        .updateTable('integration_account')
        .set({
          connector_key: revision.connector_key,
          connector_definition_revision_id: revision.id,
          config_revision: Number(account.config_revision) + 1,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', account.id)
        .where('config_revision', '=', input.expectedConfigRevision)
        .returningAll()
        .executeTakeFirst()
      if (!updated) {
        const error = new Error('Connection configuration changed; reload before pinning a definition.') as Error & {
          code?: string
          statusCode?: number
        }
        error.code = 'CONNECTION_REVISION_CONFLICT'
        error.statusCode = 409
        throw error
      }
      return this.mapAccount(updated)
    })
  }

  /**
   * Loads tenant-scoped identity metadata for a caller-owned authorization decision.
   * This is not actor authorization; credential access must go through the fail-closed
   * ConnectorCredentialResolver authorizeUse port.
   */
  async resolveHandle(input: {
    context: ConnectorContext
    handle: ConnectionHandle
    use: ConnectionUse
  }): Promise<ConnectionAccountIdentity> {
    let row: any
    if (input.handle.kind === 'integration_account') {
      row = await (this.db as any)
        .selectFrom('integration_account')
        .selectAll()
        .where('tenant_id', '=', input.context.tenant_id)
        .where('id', '=', input.handle.id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
    } else {
      row = await (this.db as any)
        .selectFrom('uconnector_connection as legacy')
        .innerJoin('integration_account as account', (join: any) =>
          join
            .onRef('account.id', '=', 'legacy.canonical_account_id')
            .onRef('account.tenant_id', '=', 'legacy.tenant_id')
        )
        .selectAll('account')
        .where('legacy.tenant_id', '=', input.context.tenant_id)
        .where('legacy.id', '=', input.handle.id)
        .where('account.deleted_at', 'is', null)
        .executeTakeFirst()
    }
    if (!row) throw this.notFound()
    const account = this.mapAccount(row)
    if (
      account.provider === null &&
      ((account.scope_type === 'user' &&
        (!account.user_id ||
          !account.connector_key ||
          account.connector_key === LEGACY_CONNECTOR_KEY ||
          !account.connector_definition_revision_id)) ||
        (account.scope_type === 'tenant' &&
          account.connector_key !== LEGACY_CONNECTOR_KEY &&
          !account.connector_definition_revision_id))
    ) {
      throw this.notFound()
    }
    this.assertActorOwnsPersonalAccount(input.context, account,
      ['read', 'prepare_write', 'execute_write'].includes(input.use))
    if ((input.use === 'read' || input.use === 'prepare_write' || input.use === 'execute_write') && account.status !== 'active') {
      const error = new Error('Connection is not active for this use.') as Error & { code?: string }
      error.code = 'CONNECTION_NOT_ACTIVE'
      throw error
    }
    return account
  }

  async listPage(input: {
    tenantId: string
    accessScope: ConnectionPageAccessScope
    cursor?: string | null
    pageSize?: number
  }): Promise<ConnectionPage> {
    const pageSize = Math.max(1, Math.min(100, Math.floor(input.pageSize ?? 25)))
    const cursor = decodeCursor(input.cursor)
    if (input.cursor && !cursor) throw new Error('Connection page cursor is invalid.')
    const workspaceIds = Array.from(new Set(input.accessScope.workspaceAccountIds)).filter(Boolean)
    let query = (this.db as any)
      .selectFrom('integration_account')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('deleted_at', 'is', null)
      .where((eb: any) => {
        const branches: any[] = [
          eb.and([
            eb('scope_type', '=', 'user'),
            eb('user_id', '=', input.accessScope.userId),
            eb.or([
              eb('provider', 'is not', null),
              eb.and([eb('provider', 'is', null), eb('connector_definition_revision_id', 'is not', null)]),
            ]),
          ]),
        ]
        if (workspaceIds.length) {
          branches.push(eb.and([eb('provider', 'is', null), eb('scope_type', '=', 'tenant'), eb('id', 'in', workspaceIds)]))
        }
        return eb.or(branches)
      })
    if (cursor) {
      query = query.where((eb: any) =>
        eb.or([
          eb('created_at', '<', cursor.created_at),
          eb.and([eb('created_at', '=', cursor.created_at), eb('id', '<', cursor.id)]),
        ])
      )
    }
    const rows = await query.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(pageSize + 1).execute()
    const hasMore = rows.length > pageSize
    const items = rows.slice(0, pageSize).map((row: any) => this.mapAccount(row))
    const last = rows[Math.min(pageSize, rows.length) - 1]
    return {
      items,
      page: {
        has_more: hasMore,
        next_cursor: hasMore && last ? encodeCursor(last.created_at, last.id) : null,
        total_count: null,
        count_complete: false,
        truncated: hasMore,
      },
    }
  }

  /** Idempotently maps a bounded tenant page. No startup scan or guessed provider identity. */
  async mapLegacyPage(input: { tenantId: string; cursor?: string | null; pageSize?: number }): Promise<{
    processed: number
    mapped: number
    remaining: number
    has_more: boolean
    next_cursor: string | null
    truncated: boolean
  }> {
    const pageSize = Math.max(1, Math.min(100, Math.floor(input.pageSize ?? 25)))
    const cursor = input.cursor ?? null
    return this.db.transaction().execute(async (trx) => {
      let query = (trx as any)
        .selectFrom('uconnector_connection')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('canonical_account_id', 'is', null)
      if (cursor) query = query.where('id', '>', cursor)
      const rows = await query.orderBy('id', 'asc').limit(pageSize + 1).forUpdate().execute()
      const selected = rows.slice(0, pageSize)
      let mapped = 0
      for (const legacy of selected) {
        await this.ensureLegacyAccountMapping(trx, input.tenantId, legacy)
        mapped += 1
      }
      const remainingRow = await (trx as any)
        .selectFrom('uconnector_connection')
        .select((eb: any) => eb.fn.countAll().as('count'))
        .where('tenant_id', '=', input.tenantId)
        .where('canonical_account_id', 'is', null)
        .executeTakeFirst()
      const remaining = Number(remainingRow?.count ?? 0)
      const hasMore = rows.length > pageSize || remaining > 0
      return {
        processed: selected.length,
        mapped,
        remaining,
        has_more: hasMore,
        next_cursor: selected.length ? selected[selected.length - 1].id : null,
        truncated: hasMore,
      }
    })
  }

  private requireTenant(context: ConnectorContext): string {
    const tenantId = context.tenant_id?.trim()
    if (!tenantId) throw new Error('Authenticated tenant context is required.')
    return tenantId
  }

  private assertLegacyActorAndScope(input: {
    tenantId: string
    actorId: string | null
    account: any
    context?: ConnectorContext
  }): void {
    if (
      input.context &&
      (input.context.tenant_id !== input.tenantId ||
        input.context.principal.kind !== 'human' ||
        input.context.principal.id !== input.actorId ||
        input.context.principal.on_behalf_of_user_id !== null)
    ) throw this.notFound()

    const account = input.account
    if (account.deleted_at || account.status === 'revoked') throw this.archived()
    if (
      account.provider !== null ||
      (account.scope_type !== 'tenant' && account.scope_type !== 'user') ||
      (account.scope_type === 'tenant' && account.user_id !== null) ||
      (account.scope_type === 'user' &&
        (!account.user_id || account.user_id !== input.actorId || !input.actorId)) ||
      (account.connector_key === LEGACY_CONNECTOR_KEY &&
        (account.scope_type !== 'tenant' || account.connector_definition_revision_id !== null)) ||
      (account.connector_key !== LEGACY_CONNECTOR_KEY &&
        (!account.connector_key || !account.connector_definition_revision_id))
    ) throw this.notFound()
  }

  private humanActorId(context: ConnectorContext): string | null {
    return context.principal.kind === 'human' && context.principal.id.trim()
      ? context.principal.id
      : null
  }

  private deriveOwnerUserId(
    context: ConnectorContext,
    ownerScope: GenericConnectionOwnerScope
  ): string | null {
    if (ownerScope === 'tenant') return null
    if (
      context.principal.kind !== 'human' ||
      !context.principal.id.trim() ||
      context.principal.on_behalf_of_user_id !== null
    ) {
      throw this.notFound()
    }
    return context.principal.id
  }

  private assertActorOwnsPersonalAccount(
    context: ConnectorContext,
    account: ConnectionAccountIdentity,
    allowAuthorizedUseMetadata = false
  ): void {
    if (account.provider !== null || account.scope_type !== 'user') return
    if (
      !account.user_id ||
      !((context.principal.kind === 'human' &&
          context.principal.id === account.user_id &&
          context.principal.on_behalf_of_user_id === null) ||
        (allowAuthorizedUseMetadata && context.principal.kind === 'agent' &&
          context.principal.on_behalf_of_user_id === account.user_id))
    ) {
      throw this.notFound()
    }
  }

  private async lockGenericPair(
    trx: Kysely<any>,
    context: ConnectorContext,
    handle: ConnectionHandle
  ): Promise<{ account: any; legacy: any }> {
    const tenantId = this.requireTenant(context)
    let legacyQuery = (trx as any)
      .selectFrom('uconnector_connection')
      .selectAll()
      .where('tenant_id', '=', tenantId)
    legacyQuery = handle.kind === 'integration_account'
      ? legacyQuery.where('canonical_account_id', '=', handle.id)
      : legacyQuery.where('id', '=', handle.id)
    const legacy = await legacyQuery.forUpdate().executeTakeFirst()
    if (!legacy?.canonical_account_id) throw this.notFound()

    const account = await (trx as any)
      .selectFrom('integration_account')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', legacy.canonical_account_id)
      .where('deleted_at', 'is', null)
      .forUpdate()
      .executeTakeFirst()
    if (
      !account ||
      account.provider !== null ||
      (account.scope_type !== 'tenant' && account.scope_type !== 'user') ||
      !account.connector_key ||
      account.connector_key === LEGACY_CONNECTOR_KEY ||
      !account.connector_definition_revision_id ||
      (account.scope_type === 'tenant' ? account.user_id !== null : !account.user_id)
    ) {
      throw this.notFound()
    }
    if (handle.kind === 'integration_account' && account.id !== handle.id) throw this.notFound()
    this.assertActorOwnsPersonalAccount(context, this.mapAccount(account))
    return { account, legacy }
  }

  private async assertApiKeyLocator(
    trx: Kysely<any>,
    tenantId: string,
    credentialId: string | null,
    legacyConnectionId: string
  ): Promise<void> {
    if (credentialId === null) return
    const credential = await (trx as any)
      .selectFrom('tenant_api_keys')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', credentialId)
      .where('provider_type', '=', 'uconnector')
      .where('provider_name', '=', `uconnector.${legacyConnectionId}`)
      .where('is_active', '=', true)
      .executeTakeFirst()
    if (!credential) throw new Error('Connection credential locator is inactive or inconsistent.')
  }

  private assertVerificationFence(
    legacy: any,
    fence?: {
      credential_api_key_id: string | null
      credential_revision: number
      auth_config_fingerprint: string | null
    },
    expectedAuthState?: string | null
  ): void {
    const invalidated = Boolean(
      (fence &&
        ((legacy.credential_api_key_id ?? null) !== fence.credential_api_key_id ||
          Number(legacy.credential_revision ?? 0) !== fence.credential_revision ||
          (legacy.auth_config_fingerprint ?? null) !== fence.auth_config_fingerprint)) ||
        (expectedAuthState !== undefined && legacy.auth_state !== expectedAuthState)
    )
    if (!invalidated) return
    const error = new Error('Connection verification was invalidated by a credential or state change.') as Error & {
      code?: string
      statusCode?: number
    }
    error.code = 'CONNECTION_VERIFICATION_INVALIDATED'
    error.statusCode = 409
    throw error
  }

  private revisionConflict(message: string): Error & { code: string; statusCode: number } {
    const error = new Error(message) as Error & { code: string; statusCode: number }
    error.code = 'CONNECTION_REVISION_CONFLICT'
    error.statusCode = 409
    return error
  }

  private mapAccount(row: any): ConnectionAccountIdentity {
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      user_id: row.user_id ?? null,
      provider: row.provider ?? null,
      scope_type: row.scope_type,
      connector_key: row.connector_key ?? null,
      connector_definition_revision_id: row.connector_definition_revision_id ?? null,
      config_revision: Number(row.config_revision ?? 1),
      status: row.status,
      account_label: row.account_label,
      account_email: row.account_email ?? null,
      provider_account_id: row.provider_account_id ?? null,
      provider_tenant_id: row.provider_tenant_id ?? null,
      deleted_at: this.asIsoString(row.deleted_at),
      deleted_by: row.deleted_by ?? null,
      purge_at: this.asIsoString(row.purge_at),
    }
  }

  private asIsoString(value: unknown): string | null {
    if (value === null || value === undefined) return null
    const date = value instanceof Date ? value : new Date(String(value))
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }

  private async ensureLegacyAccountMapping(
    trx: Kysely<any>,
    tenantId: string,
    legacy: any
  ): Promise<any> {
    if (legacy.canonical_account_id) {
      const existing = await (trx as any)
        .selectFrom('integration_account')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', legacy.canonical_account_id)
        .forUpdate()
        .executeTakeFirst()
      const isTenantGenericIdentity =
        existing?.provider === null &&
        existing.scope_type === 'tenant' &&
        existing.user_id === null
      const isLegacyCompatibilityIdentity =
        isTenantGenericIdentity && existing.connector_key === LEGACY_CONNECTOR_KEY
      const isPinnedTenantGenericIdentity =
        isTenantGenericIdentity &&
        typeof existing.connector_key === 'string' &&
        existing.connector_key.length > 0 &&
        typeof existing.connector_definition_revision_id === 'string'
      if (!existing || (!isLegacyCompatibilityIdentity && !isPinnedTenantGenericIdentity)) {
        throw new Error('Legacy connector identity mapping is missing or inconsistent.')
      }
      return existing
    }

    const id = randomUUID()
    const now = new Date()
    const account = await (trx as any)
      .insertInto('integration_account')
      .values({
        id,
        tenant_id: tenantId,
        user_id: null,
        provider: null,
        scope_type: 'tenant',
        connector_key: LEGACY_CONNECTOR_KEY,
        connector_definition_revision_id: null,
        config_revision: 1,
        account_email: null,
        account_label: legacy.display_name,
        provider_account_id: null,
        is_primary: false,
        status: statusForAccount(legacy.status),
        enabled_products: { mail: false, contacts: false, calendar: false },
        capabilities: {},
        delta_cursor: {},
        heartbeat_sync_enabled: false,
        next_sync_at: now,
        processing_attempts: 0,
        last_heartbeat_error: null,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
    const result = await (trx as any)
      .updateTable('uconnector_connection')
      .set({ canonical_account_id: id, updated_at: now })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', legacy.id)
      .where('canonical_account_id', 'is', null)
      .executeTakeFirst()
    if (Number(result.numUpdatedRows ?? 0) !== 1) {
      throw new Error('Legacy connector identity mapping changed during the transaction.')
    }
    return account
  }

  private notFound(): Error & { statusCode: number } {
    const error = new Error('Connection not found.') as Error & { statusCode: number }
    error.statusCode = 404
    return error
  }

  private throwRevisionConflict(message: string): never {
    const error = new Error(message) as Error & { code?: string; statusCode?: number }
    error.code = 'CONNECTION_REVISION_CONFLICT'
    error.statusCode = 409
    throw error
  }

  private archived(): Error & { code: string; statusCode: number } {
    const error = new Error('Connection not found.') as Error & { code: string; statusCode: number }
    error.code = 'CONNECTION_ARCHIVED'
    error.statusCode = 404
    return error
  }
}

export const connectionRepository = new ConnectionRepository()
