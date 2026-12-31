import { UCONNECTOR_KEYLESS_WRITE_DISABLED_REASON } from '../services/uconnector/types'
import { getDatabase } from '../config/database'
import { ConnectionRepository } from '../connectors/ConnectionRepository'
import type { ConnectorContext } from '../connectors/contracts'
import { guestAccessService } from '../services/GuestAccessService'

interface WriteAuthorizationState {
  enabled: boolean
  revision: number
  verified: boolean
  authMode?: string
}

export interface UconnectorWriteAuthorizationStore {
  getState(input: {
    context: ConnectorContext
    tenantId: string
    actorId: string
    connectionId: string
  }): Promise<WriteAuthorizationState | null>
  compareAndSet(input: {
    context: ConnectorContext
    tenantId: string
    actorId: string
    connectionId: string
    enabled: boolean
    expectedRevision: number
  }): Promise<number | null>
}

export class UconnectorWriteAuthorizationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number
  ) {
    super(message)
    this.name = 'UconnectorWriteAuthorizationError'
  }
}

export class KyselyUconnectorWriteAuthorizationStore implements UconnectorWriteAuthorizationStore {
  private readonly connections: ConnectionRepository

  constructor(private readonly db = getDatabase()) {
    this.connections = new ConnectionRepository(this.db as any)
  }

  async getState(input: {
    context: ConnectorContext
    tenantId: string
    actorId: string
    connectionId: string
  }): Promise<WriteAuthorizationState | null> {
    if (
      input.context.tenant_id !== input.tenantId ||
      input.context.principal.kind !== 'human' ||
      input.context.principal.id !== input.actorId ||
      input.context.principal.on_behalf_of_user_id !== null
    ) return null
    try {
      await this.connections.assertLegacyConnectionManagementActor({
        tenantId: input.tenantId,
        actorId: input.actorId,
        connectionId: input.connectionId,
      })
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return null
      throw error
    }
    const row = await this.db
      .selectFrom('uconnector_connection')
      .select([
        'auth_mode',
        'writes_enabled',
        'write_authorization_revision',
        'status',
        'auth_state',
        'credential_revision',
        'auth_verified_revision',
        'auth_config_fingerprint',
        'auth_verified_config_fingerprint',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst()
    if (!row) return null
    return {
      enabled: Boolean(row.writes_enabled),
      authMode: row.auth_mode,
      revision: Number(row.write_authorization_revision ?? 0),
      verified:
        row.status === 'connected' &&
        row.auth_state === 'verified' &&
        Number(row.auth_verified_revision) === Number(row.credential_revision) &&
        row.auth_verified_config_fingerprint === row.auth_config_fingerprint,
    }
  }

  async compareAndSet(input: {
    context: ConnectorContext
    tenantId: string
    actorId: string
    connectionId: string
    enabled: boolean
    expectedRevision: number
  }): Promise<number | null> {
    return this.connections.compareAndSetLegacyWriteAuthorization(input)
  }
}

export class UconnectorWriteAuthorizationService {
  constructor(
    private readonly store: UconnectorWriteAuthorizationStore = new KyselyUconnectorWriteAuthorizationStore()
  ) {}

  async compareAndSet(input: {
    context: ConnectorContext
    tenantId: string
    actorId: string
    connectionId: string
    enabled: boolean
    expectedRevision: number
  }): Promise<{ changed: boolean; revision: number }> {
    if (
      input.context.tenant_id !== input.tenantId ||
      input.context.principal.kind !== 'human' ||
      input.context.principal.id !== input.actorId ||
      input.context.principal.on_behalf_of_user_id !== null
    ) {
      throw new UconnectorWriteAuthorizationError(
        'UCONNECTOR_CONNECTION_NOT_FOUND',
        'Connection not found.',
        404
      )
    }
    const current = await this.store.getState(input)
    if (!current) {
      throw new UconnectorWriteAuthorizationError(
        'UCONNECTOR_CONNECTION_NOT_FOUND',
        'Connection not found.',
        404
      )
    }
    if (current.revision !== input.expectedRevision) {
      throw new UconnectorWriteAuthorizationError(
        'WRITE_AUTHORIZATION_REVISION_CONFLICT',
        'Write authorization changed after it was loaded.',
        409
      )
    }
    if (input.enabled && current.authMode === 'none') {
      throw new UconnectorWriteAuthorizationError(
        'CONNECTION_KEYLESS_WRITES_DISABLED',
        UCONNECTOR_KEYLESS_WRITE_DISABLED_REASON,
        400
      )
    }
    if (current.enabled !== input.enabled && input.enabled && !current.verified) {
      throw new UconnectorWriteAuthorizationError(
        'WRITE_AUTHORIZATION_REQUIRES_VERIFIED_CONNECTION',
        'Write access can be enabled only after exact-revision credential verification.',
        409
      )
    }
    if (input.enabled && !current.enabled) await guestAccessService.assertOwnDecision(input.actorId, 'setting')
    const revision = await this.store.compareAndSet(input)
    if (revision === null) {
      throw new UconnectorWriteAuthorizationError(
        'WRITE_AUTHORIZATION_REVISION_CONFLICT',
        'Write authorization changed before the compare-and-set completed.',
        409
      )
    }
    return revision === input.expectedRevision
      ? { changed: false, revision }
      : { changed: true, revision }
  }
}

export const uconnectorWriteAuthorizationService = new UconnectorWriteAuthorizationService()
