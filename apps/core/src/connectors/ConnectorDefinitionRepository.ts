import type { Kysely } from 'kysely'
import {
  connectorDefinitionContentHash,
  parseConnectorDefinition,
  type ConnectorDefinitionRevision,
} from './ConnectorDefinitionCompiler'

export interface PublishTenantConnectorDefinitionInput {
  /** Derived by the authenticated server context; never read from manifest_json. */
  tenantId: string
  /** Authenticated publishing actor. */
  actorId: string
  manifest: unknown
}

export interface ConnectorDefinitionSummary {
  id: string
  connector_key: string
  version: string
  owner_scope: 'platform' | 'tenant'
  content_hash: string
  state: 'published'
  profile: 'managed' | 'custom'
  supported_owner_scopes: Array<'user' | 'tenant'> | null
  auth_profiles: Array<{ kind: string; header_name?: string; query_parameter?: string; provider_profile?: string }>
  capabilities: Array<{ id: string; version: string; operation: string }>
}

export function summarizeConnectorDefinition(
  revision: ConnectorDefinitionRevision
): ConnectorDefinitionSummary {
  if (revision.state !== 'published') throw new Error('Connector definition is not published')
  const manifest = parseConnectorDefinition(revision.manifest_json)
  return {
    id: revision.id,
    connector_key: revision.connector_key,
    version: revision.version,
    owner_scope: revision.owner_scope,
    content_hash: revision.content_hash,
    state: 'published',
    profile: manifest.profile,
    supported_owner_scopes: manifest.supported_owner_scopes ?? null,
    auth_profiles: manifest.auth_profiles ?? (manifest.auth ? [manifest.auth] : []),
    capabilities: manifest.bindings.map((binding) => ({
      id: binding.capability_id, version: binding.capability_version, operation: binding.operation,
    })),
  }
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  )
}

function assertTenantContext(tenantId: string, actorId: string): void {
  if (!tenantId.trim()) throw new Error('Connector definition tenant context is required')
  if (!actorId.trim()) throw new Error('Connector definition publishing actor is required')
}

function asRevision(row: any): ConnectorDefinitionRevision {
  return {
    id: row.id,
    owner_scope: row.owner_scope,
    tenant_id: row.tenant_id,
    connector_key: row.connector_key,
    version: row.version,
    state: row.state,
    manifest_json: row.manifest_json,
    content_hash: row.content_hash,
    created_by: row.created_by,
    created_at: row.created_at,
    published_by: row.published_by,
    published_at: row.published_at,
  }
}

/**
 * The published owner for connector definitions. Existing uConnector recipes remain authoring
 * inputs and are never read here as executable authority. Platform revisions are migration-owned;
 * this repository only publishes tenant custom definitions and resolves published revisions.
 */
export class ConnectorDefinitionRepository {
  constructor(private readonly db: Kysely<any>) {}

  async listPublishedPage(input: {
    tenantId: string
    afterId: string | null
    pageSize: number
  }): Promise<{
    items: ConnectorDefinitionSummary[]
    has_more: boolean
    next_cursor: string | null
    total_visible: null
  }> {
    if (!input.tenantId.trim()) throw new Error('Connector definition tenant context is required')
    if (!Number.isSafeInteger(input.pageSize) || input.pageSize < 1 || input.pageSize > 100) {
      throw new Error('Connector catalog page size must be between 1 and 100')
    }
    let query = this.db
      .selectFrom('connector_definition_revision')
      .selectAll()
      .where('state', '=', 'published')
      .where((eb: any) =>
        eb.or([
          eb.and([eb('owner_scope', '=', 'platform'), eb('tenant_id', 'is', null)]),
          eb.and([eb('owner_scope', '=', 'tenant'), eb('tenant_id', '=', input.tenantId)]),
        ])
      )
    if (input.afterId) query = query.where('id', '>', input.afterId)
    const rows = await query.orderBy('id', 'asc').limit(input.pageSize + 1).execute()
    const visible = rows.slice(0, input.pageSize)
    const hasMore = rows.length > input.pageSize
    const items = visible.map((row: any) => {
      const revision = asRevision(row)
      this.assertStoredManifestIntegrity(revision)
      return summarizeConnectorDefinition(revision)
    })
    return {
      items,
      has_more: hasMore,
      next_cursor: hasMore ? items[items.length - 1]!.id : null,
      total_visible: null,
    }
  }

  async publishTenantDefinition(
    input: PublishTenantConnectorDefinitionInput
  ): Promise<ConnectorDefinitionRevision> {
    assertTenantContext(input.tenantId, input.actorId)
    const manifest = parseConnectorDefinition(input.manifest)
    if (manifest.profile !== 'custom' || manifest.owner?.scope !== 'tenant') {
      throw new Error('Tenant publishers may publish only tenant-scoped custom definitions')
    }

    const contentHash = connectorDefinitionContentHash(manifest)
    try {
      const inserted = await this.db
        .insertInto('connector_definition_revision')
        .values({
          owner_scope: 'tenant',
          tenant_id: input.tenantId,
          connector_key: manifest.connector_key,
          version: manifest.version,
          state: 'published',
          manifest_json: manifest,
          content_hash: contentHash,
          created_by: input.actorId,
          published_by: input.actorId,
          published_at: new Date(),
        })
        .returningAll()
        .executeTakeFirst()
      if (!inserted) throw new Error('Published connector definition was not returned by the store')
      return asRevision(inserted)
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      const existing = await this.findTenantVersion(
        input.tenantId,
        manifest.connector_key,
        manifest.version
      )
      if (!existing) throw error
      const revision = asRevision(existing)
      if (revision.state === 'published' && revision.content_hash === contentHash) {
        this.assertStoredManifestIntegrity(revision)
        return revision
      }
      if (revision.state === 'retired') {
        throw new Error('A retired connector definition version cannot be republished')
      }
      if (revision.content_hash !== contentHash) {
        throw new Error('Connector definition versions are immutable; publish a new version')
      }
      throw new Error('Connector definition revision already exists but is not published')
    }
  }

  /** Resolve a key and exact version; this method deliberately has no latest/default mode. */
  async getPublishedVersion(
    tenantId: string,
    connectorKey: string,
    version: string
  ): Promise<ConnectorDefinitionRevision | null> {
    if (!tenantId.trim() || !connectorKey.trim() || !version.trim()) {
      throw new Error('Tenant, connector key, and exact version are required')
    }
    const isCustom = connectorKey.startsWith('custom.')
    let query = this.db
      .selectFrom('connector_definition_revision')
      .selectAll()
      .where('owner_scope', '=', isCustom ? 'tenant' : 'platform')
    query = isCustom
      ? query.where('tenant_id', '=', tenantId)
      : query.where('tenant_id', 'is', null)
    const row = await query
      .where('connector_key', '=', connectorKey)
      .where('version', '=', version)
      .where('state', '=', 'published')
      .executeTakeFirst()
    if (!row) return null
    const revision = asRevision(row)
    this.assertStoredManifestIntegrity(revision)
    return revision
  }

  /**
   * Resolves an exact revision visible to this tenant. Visibility does not prove an account pin,
   * an actor grant, or permission to execute; ConnectionRepository owns those checks.
   */
  async getPublishedByIdVisibleToTenant(
    tenantId: string,
    revisionId: string
  ): Promise<ConnectorDefinitionRevision | null> {
    if (!tenantId.trim() || !revisionId.trim()) {
      throw new Error('Tenant and exact connector definition revision id are required')
    }
    const row = await this.db
      .selectFrom('connector_definition_revision')
      .selectAll()
      .where('id', '=', revisionId)
      .where('state', '=', 'published')
      .where((eb: any) =>
        eb.or([
          eb.and([eb('owner_scope', '=', 'platform'), eb('tenant_id', 'is', null)]),
          eb.and([eb('owner_scope', '=', 'tenant'), eb('tenant_id', '=', tenantId)]),
        ])
      )
      .executeTakeFirst()
    if (!row) return null
    const revision = asRevision(row)
    this.assertStoredManifestIntegrity(revision)
    return revision
  }

  private async findTenantVersion(tenantId: string, connectorKey: string, version: string) {
    return this.db
      .selectFrom('connector_definition_revision')
      .selectAll()
      .where('owner_scope', '=', 'tenant')
      .where('tenant_id', '=', tenantId)
      .where('connector_key', '=', connectorKey)
      .where('version', '=', version)
      .executeTakeFirst()
  }

  private assertStoredManifestIntegrity(revision: ConnectorDefinitionRevision): void {
    const manifest = parseConnectorDefinition(revision.manifest_json)
    if (
      (revision.owner_scope !== 'platform' && revision.owner_scope !== 'tenant') ||
      revision.state !== 'published' ||
      (!revision.published_by && (revision.owner_scope !== 'platform' ||
        revision.tenant_id !== null || revision.created_by !== null)) ||
      !revision.published_at ||
      manifest.connector_key !== revision.connector_key ||
      manifest.version !== revision.version ||
      connectorDefinitionContentHash(manifest) !== revision.content_hash ||
      (revision.owner_scope === 'tenant' &&
        (!revision.tenant_id ||
          manifest.profile !== 'custom' ||
          manifest.owner?.scope !== 'tenant')) ||
      (revision.owner_scope === 'platform' &&
        (revision.tenant_id !== null ||
          manifest.profile !== 'managed' ||
          manifest.owner !== undefined))
    ) {
      throw new Error('Stored connector definition does not match its immutable revision hash')
    }
  }
}
