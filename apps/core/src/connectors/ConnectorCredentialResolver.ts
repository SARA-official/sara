import { connectorOAuthProvider } from '../services/ConnectorOAuthProfiles'
import { ConnectorDefinitionRepository } from './ConnectorDefinitionRepository'
import type { Kysely } from 'kysely'
import { getDatabase } from '../config/database'
import { integrationAccountService } from '../services/IntegrationAccountService'
import { tenantApiKeyService } from '../services/TenantApiKeyService'
import type { ConnectionHandle, ConnectorContext, ConnectionUse } from './contracts'
import {
  ConnectionRepository,
  connectionRepository,
  type ConnectionAccountIdentity,
} from './ConnectionRepository'
import type { UconnectorHttpAuth } from '../services/uconnector/UniversalConnectorHttpClient'

export type InternalConnectionCredential =
  | { kind: 'http'; auth: UconnectorHttpAuth; credentialRevision: number }
  | {
      kind: 'imap'
      password: string
      host: string
      port: number
      secure: boolean
      username: string
      credentialRevision: null
    }

export interface AuthorizedCredentialUse {
  context: ConnectorContext
  handle: ConnectionHandle
  use: ConnectionUse
  account: ConnectionAccountIdentity
}

export interface ConnectorCredentialResolverOptions {
  /** Must be a server-owned source/Hat/mailbox policy adapter. There is no default allow path. */
  authorizeUse: (input: AuthorizedCredentialUse) => Promise<void>
  db?: Kysely<any>
  connections?: ConnectionRepository
}

/** Reads credentials only after a mandatory server authorization decision has completed. */
export class ConnectorCredentialResolver {
  private readonly db: Kysely<any>
  private readonly connections: ConnectionRepository

  constructor(private readonly options: ConnectorCredentialResolverOptions) {
    if (typeof options?.authorizeUse !== 'function') {
      throw new Error('ConnectorCredentialResolver requires a server authorization adapter.')
    }
    this.db = options.db ?? (getDatabase() as any)
    this.connections = options.connections ?? connectionRepository
  }

  async resolve(input: {
    context: ConnectorContext
    handle: ConnectionHandle
    use: ConnectionUse
  }): Promise<{ account: ConnectionAccountIdentity; credential: InternalConnectionCredential }> {
    // This only reads tenant-scoped, non-secret identity/config metadata. Secret reads and
    // decryption remain strictly after authorizeUse below.
    const accountBeforeAuthorization = await this.connections.resolveHandle(input)
    await this.options.authorizeUse({ ...input, account: accountBeforeAuthorization })
    const account = await this.connections.resolveHandle(input)
    if (account.config_revision !== accountBeforeAuthorization.config_revision || account.deleted_at) {
      const error = new Error('Connection changed during credential authorization.') as Error & {
        code?: string
        statusCode?: number
      }
      error.code = 'CONNECTION_REVISION_CONFLICT'
      error.statusCode = 409
      throw error
    }

    if (account.provider === null) {
      const isLegacyCompatibilityAccount =
        account.scope_type === 'tenant' &&
        account.user_id === null &&
        account.connector_key === 'legacy.uconnector' &&
        account.connector_definition_revision_id === null
      const isPinnedGenericAccount =
        typeof account.connector_key === 'string' &&
        account.connector_key.length > 0 &&
        account.connector_key !== 'legacy.uconnector' &&
        typeof account.connector_definition_revision_id === 'string'
      if (
        (account.scope_type !== 'tenant' && account.scope_type !== 'user') ||
        (account.scope_type === 'tenant' && account.user_id !== null) ||
        (account.scope_type === 'user' && !account.user_id) ||
        (!isLegacyCompatibilityAccount && !isPinnedGenericAccount)
      ) {
        throw new Error('Generic connection credential source is unsupported.')
      }
      // authorizeUse above has already checked persisted agent lineage and current source policy.
      const ownerId = input.context.principal.kind === 'human'
        ? (input.context.principal.on_behalf_of_user_id === null ? input.context.principal.id : null)
        : input.context.principal.kind === 'agent' ? input.context.principal.on_behalf_of_user_id : null
      if (account.scope_type === 'user' && ownerId !== account.user_id) {
        throw new Error('Personal connection credentials require the exact owner or authorized SARA run.')
      }
      let legacyQuery = (this.db as any)
        .selectFrom('uconnector_connection as legacy')
        .innerJoin('integration_account as current', (join: any) =>
          join
            .onRef('current.id', '=', 'legacy.canonical_account_id')
            .onRef('current.tenant_id', '=', 'legacy.tenant_id')
        )
        .select([
          'legacy.id as id',
          'legacy.tenant_id as tenant_id',
          'legacy.canonical_account_id as canonical_account_id',
          'legacy.base_url as base_url',
          'legacy.auth_mode as auth_mode',
          'legacy.auth_header_name as auth_header_name',
          'legacy.auth_query_param_name as auth_query_param_name',
          'legacy.auth_value_template as auth_value_template',
          'legacy.credential_api_key_id as credential_api_key_id',
          'legacy.credential_revision as credential_revision',
          'legacy.status as status',
        ])
        .where('legacy.tenant_id', '=', input.context.tenant_id)
        .where('legacy.canonical_account_id', '=', account.id)
        .where('current.deleted_at', 'is', null)
        .where('current.config_revision', '=', account.config_revision)
      if (input.handle.kind === 'legacy_uconnector') {
        legacyQuery = legacyQuery.where('legacy.id', '=', input.handle.id)
      }
      const legacy = await legacyQuery.executeTakeFirst()
      if (
        !legacy ||
        legacy.canonical_account_id !== account.id ||
        legacy.status !== 'connected' ||
        account.status !== 'active'
      ) {
        throw new Error('Connection is not active for credential use.')
      }
      const oauthProvider = !legacy.credential_api_key_id && account.connector_definition_revision_id
        ? connectorOAuthProvider(await new ConnectorDefinitionRepository(this.db as any)
          .getPublishedByIdVisibleToTenant(input.context.tenant_id, account.connector_definition_revision_id))
        : null
      if (oauthProvider && !legacy.credential_api_key_id) {
        if (
          account.scope_type !== 'tenant' ||
          account.user_id !== null ||
          !account.connector_definition_revision_id
        ) {
          throw new Error('Pipedrive OAuth credentials require a pinned tenant-owned connection.')
        }
        if (input.use === 'execute_write') {
          // The dispatch fence holds the secret epoch. Refresh outside that fence requires a new proposal.
          const secret = await (this.db as any).selectFrom('integration_secret')
            .select('expires_at').where('integration_account_id', '=', account.id)
            .where('secret_kind', '=', 'oauth2').orderBy('updated_at', 'desc').executeTakeFirst()
          if (!secret?.expires_at || new Date(secret.expires_at).getTime() <= Date.now() + 120_000) {
            throw new Error('CONNECTOR_WRITE_CREDENTIAL_REFRESH_REQUIRED: Refresh authentication before creating a new proposal.')
          }
        }
        const grant = await integrationAccountService.getValidConnectorOAuthCredential({
          providerProfile: oauthProvider,
          connectorKey: account.connector_key!,
          tenantId: input.context.tenant_id,
          connectionId: account.id,
        })
        return {
          account,
          credential: {
            kind: 'http',
            credentialRevision: grant.credentialRevision,
            auth: { mode: 'bearer', apiKey: grant.accessToken },
          },
        }
      }
      if (!legacy.credential_api_key_id) throw new Error('Connection credentials are missing.')

      // Validate the locator before asking the existing service to decrypt the secret.
      const keyRow = await (this.db as any)
        .selectFrom('tenant_api_keys')
        .select(['id'])
        .where('tenant_id', '=', input.context.tenant_id)
        .where('id', '=', legacy.credential_api_key_id)
        .where('provider_type', '=', 'uconnector')
        .where('provider_name', '=', `uconnector.${legacy.id}`)
        .where('is_active', '=', true)
        .executeTakeFirst()
      if (!keyRow) throw new Error('Connection credential locator is inactive or inconsistent.')
      const stored = await tenantApiKeyService.getTenantApiKey(
        input.context.tenant_id,
        legacy.credential_api_key_id
      )
      return {
        account,
        credential: {
          kind: 'http',
          credentialRevision: Number(legacy.credential_revision ?? 0),
          auth: {
            mode: legacy.auth_mode,
            headerName: legacy.auth_header_name,
            queryParamName: legacy.auth_query_param_name,
            valueTemplate: legacy.auth_value_template,
            apiKey: stored.apiKey,
          },
        },
      }
    }

    if (input.handle.kind !== 'integration_account') {
      throw new Error('Native account credential source requires a canonical account handle.')
    }
    if (account.scope_type !== 'user' || account.user_id === null) {
      throw new Error('Native credential account has no user owner.')
    }
    if (account.status !== 'active') throw new Error('Connection is not active for credential use.')

    const native = await (this.db as any)
      .selectFrom('integration_account')
      .selectAll()
      .where('tenant_id', '=', input.context.tenant_id)
      .where('id', '=', account.id)
      .where('user_id', '=', account.user_id)
      .where('provider', '=', account.provider)
      .where('status', '=', 'active')
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!native) throw new Error('Native credential account is no longer active.')

    if (native.provider === 'google' || native.provider === 'microsoft') {
      const accessToken = await integrationAccountService.getValidAccessToken(native)
      return {
        account,
        credential: {
          kind: 'http',
          credentialRevision: Number(native.config_revision ?? 1),
          auth: { mode: 'bearer', apiKey: accessToken },
        },
      }
    }
    if (native.provider === 'imap') {
      const secret = await integrationAccountService.getImapSecret(native.id)
      const metadata = secret.metadata
      const host = typeof metadata.host === 'string' ? metadata.host : ''
      const username = typeof metadata.username === 'string' ? metadata.username : ''
      const port = Number(metadata.port)
      if (!host || !username || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('IMAP credential metadata is incomplete.')
      }
      return {
        account,
        credential: {
          kind: 'imap',
          password: secret.password,
          host,
          port,
          secure: metadata.secure === true,
          username,
          credentialRevision: null,
        },
      }
    }
    throw new Error('Native provider does not expose a connector credential.')
  }
}
