import { PluginListResponseSchema, type PluginListResponse } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'

import { getDatabase, type Database } from '../../config/database'
import {
  REVIEWED_TRUSTED_PUBLISHER_KEYS,
  publishersVisibleOnDeployment,
  resolvePluginKeyDeployment,
  type PluginKeyDeployment,
} from './trusted-publisher-keys'

/**
 * Tenant-scoped plugin catalog listing (PLAT-102, `GET /api/plugins`).
 *
 * Reads the global catalog LEFT JOINed with the caller tenant's installation, publication and
 * released version, ordered by `(slug, id)` with keyset pagination (limit + 1, opaque cursor).
 *
 * **Deployment-scoped visibility.** A catalog entry is listed only when its `publisher` is the
 * publisher of at least one ACTIVE reviewed key whose `allowedDeployments` names THIS deployment
 * (`publishersVisibleOnDeployment` in `trusted-publisher-keys.ts`). So an entry registered on
 * dev-preview with the dev-preview-only key is never listed on production or Demo, even though the
 * catalog table is global and every tenant can SELECT it.
 *
 * - The deployment is resolved ONCE per listing instance by `resolvePluginKeyDeployment` — the
 *   same root-captured process identity registration uses — and never re-derived here.
 * - The rule is a SQL predicate (`catalog.publisher = ANY($visiblePublishers::text[])`, a bound
 *   parameter) so the keyset page and its cursor are computed over visible rows only. Nothing is
 *   filtered after pagination; a row outside the set coming back is a defect and throws.
 * - Fail closed: an unidentified deployment or an empty publisher set answers the normal 200 shape
 *   with `items: []` and `next_cursor: null` without querying — the honest "nothing visible here"
 *   state the Web directory renders as empty. One warning per instance names the reason code
 *   (`deployment_unidentified` / `no_publisher_trusted_on_deployment`), never an env value.
 * - Visibility is per publisher: a revoked key makes nothing visible, and a publisher with keys for
 *   several deployments is visible wherever any active key of it is allowed. A signature- or
 *   `signing_key_id`-based rule is not used because tenants can only SELECT released
 *   `plugin_version` rows (`sara_app_plugin_version_select`), so it would hide every unreleased
 *   entry on every deployment.
 */

export const DEFAULT_PLUGIN_LIST_LIMIT = 50
export const MAX_PLUGIN_LIST_LIMIT = 100

const cursorSchema = z.strictObject({
  slug: z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/),
  id: z.string().uuid(),
})

const rowSchema = z.strictObject({
  catalog_id: z.string().uuid(),
  catalog_slug: z.string(),
  catalog_name: z.string(),
  catalog_description: z.string().nullable(),
  catalog_publisher: z.string(),
  catalog_trust_level: z.string(),
  catalog_status: z.string(),
  installation_id: z.string().uuid().nullable(),
  installation_state: z.string().nullable(),
  disabled_reason: z.string().nullable(),
  disabled_at: z.coerce.date().nullable(),
  uninstall_requested_at: z.coerce.date().nullable(),
  uninstalled_at: z.coerce.date().nullable(),
  publication_generation: z.coerce.number().int().positive().nullable(),
  publication_activated_at: z.coerce.date().nullable(),
  release_id: z.string().uuid().nullable(),
  release_status: z.string().nullable(),
  version: z.string().nullable(),
  api_version: z.string().nullable(),
  released_at: z.coerce.date().nullable(),
})

type PluginListRow = z.infer<typeof rowSchema>

export interface PluginCatalogListInput {
  readonly tenantId: string
  readonly limit: number
  readonly cursor?: string
}

export interface PluginCatalogListingPort {
  list(input: PluginCatalogListInput): Promise<PluginListResponse>
}

export class InvalidPluginListCursorError extends Error {
  constructor() {
    super('Invalid plugin list cursor')
    this.name = 'InvalidPluginListCursorError'
  }
}

function decodeCursor(value: string | undefined): z.infer<typeof cursorSchema> | null {
  if (!value) return null
  try {
    const decoded = Buffer.from(value, 'base64url').toString('utf8')
    return cursorSchema.parse(JSON.parse(decoded))
  } catch {
    throw new InvalidPluginListCursorError()
  }
}

function encodeCursor(row: PluginListRow): string {
  return Buffer.from(
    JSON.stringify({ slug: row.catalog_slug, id: row.catalog_id }),
    'utf8'
  ).toString('base64url')
}

function iso(value: Date | null): string | null {
  return value?.toISOString() ?? null
}

function mapRow(raw: unknown) {
  const row = rowSchema.parse(raw)
  const publicationFields = [
    row.publication_generation,
    row.publication_activated_at,
    row.release_id,
    row.release_status,
    row.version,
    row.api_version,
    row.released_at,
  ]
  const hasPublication = publicationFields.every((value) => value !== null)
  const hasPartialPublication = publicationFields.some((value) => value !== null)

  const installationFields = [
    row.installation_state,
    row.disabled_reason,
    row.disabled_at,
    row.uninstall_requested_at,
    row.uninstalled_at,
  ]
  if (
    row.installation_id === null &&
    (installationFields.some((value) => value !== null) || hasPartialPublication)
  ) {
    throw new Error('Plugin listing returned orphaned tenant state')
  }
  if (row.installation_id !== null && row.installation_state === null) {
    throw new Error('Plugin listing returned incomplete installation state')
  }
  if (hasPartialPublication && !hasPublication) {
    throw new Error('Plugin listing returned incomplete publication state')
  }

  return {
    id: row.catalog_id,
    slug: row.catalog_slug,
    name: row.catalog_name,
    description: row.catalog_description,
    publisher: row.catalog_publisher,
    trust_level: row.catalog_trust_level,
    status: row.catalog_status,
    installation:
      row.installation_id === null
        ? null
        : {
            id: row.installation_id,
            state: row.installation_state,
            disabled_reason: row.disabled_reason,
            disabled_at: iso(row.disabled_at),
            uninstall_requested_at: iso(row.uninstall_requested_at),
            uninstalled_at: iso(row.uninstalled_at),
            publication: hasPublication
              ? {
                  generation: row.publication_generation,
                  activated_at: iso(row.publication_activated_at),
                  release: {
                    id: row.release_id,
                    version: row.version,
                    api_version: row.api_version,
                    status: row.release_status,
                    released_at: iso(row.released_at),
                  },
                }
              : null,
          },
  }
}

export type PluginListingHiddenReason =
  | 'deployment_unidentified'
  | 'no_publisher_trusted_on_deployment'

export interface PluginCatalogListingLogger {
  warn(fields: Record<string, unknown>, message: string): void
}

export interface PluginCatalogListingOptions {
  /** Defaults to the reviewed trust store. Injected in tests. */
  readonly trustedKeys?: readonly unknown[]
  /** Defaults to `resolvePluginKeyDeployment()`; called exactly once, in the constructor. */
  readonly readDeployment?: () => PluginKeyDeployment | null
  readonly logger?: PluginCatalogListingLogger
}

export class PluginCatalogListing implements PluginCatalogListingPort {
  private readonly visiblePublishers: readonly string[]
  private readonly hiddenReason: PluginListingHiddenReason | null
  private readonly logger: PluginCatalogListingLogger | undefined
  private warned = false

  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    options: PluginCatalogListingOptions = {}
  ) {
    const deployment = (options.readDeployment ?? (() => resolvePluginKeyDeployment()))()
    this.visiblePublishers = publishersVisibleOnDeployment(
      options.trustedKeys ?? REVIEWED_TRUSTED_PUBLISHER_KEYS,
      deployment
    )
    this.hiddenReason =
      deployment === null
        ? 'deployment_unidentified'
        : this.visiblePublishers.length === 0
          ? 'no_publisher_trusted_on_deployment'
          : null
    this.logger = options.logger
  }

  private emptyPage(input: PluginCatalogListInput, reason: PluginListingHiddenReason) {
    if (!this.warned) {
      this.warned = true
      this.logger?.warn(
        { reason_code: reason },
        'Plugin catalog listing: no catalog entry is visible on this deployment'
      )
    }
    return PluginListResponseSchema.parse({
      schema: 'sara.plugins.list.v1',
      state: 'available',
      scope: { kind: 'tenant', tenant_id: input.tenantId },
      items: [],
      page: { limit: input.limit, next_cursor: null },
    })
  }

  async list(input: PluginCatalogListInput): Promise<PluginListResponse> {
    const cursor = decodeCursor(input.cursor)
    if (this.hiddenReason !== null) return this.emptyPage(input, this.hiddenReason)
    const visiblePublishers = [...this.visiblePublishers]
    const result = await sql<PluginListRow>`
      SELECT
        catalog.id AS catalog_id,
        catalog.slug AS catalog_slug,
        catalog.name AS catalog_name,
        catalog.description AS catalog_description,
        catalog.publisher AS catalog_publisher,
        catalog.trust_level AS catalog_trust_level,
        catalog.status AS catalog_status,
        installation.id AS installation_id,
        installation.state AS installation_state,
        installation.disabled_reason,
        installation.disabled_at,
        installation.uninstall_requested_at,
        installation.uninstalled_at,
        publication.generation AS publication_generation,
        publication.activated_at AS publication_activated_at,
        release.id AS release_id,
        release.status AS release_status,
        version.version,
        version.api_version,
        version.released_at
      FROM public.plugin_catalog AS catalog
      LEFT JOIN public.plugin_installation AS installation
        ON installation.plugin_id = catalog.id
       AND installation.tenant_id = ${input.tenantId}::uuid
      LEFT JOIN public.plugin_publication AS publication
        ON publication.installation_id = installation.id
       AND publication.tenant_id = installation.tenant_id
      LEFT JOIN public.plugin_release AS release
        ON release.id = publication.active_release_id
       AND release.tenant_id = publication.tenant_id
       AND release.installation_id = publication.installation_id
       AND release.ui_content_sha256 = publication.ui_content_sha256
      LEFT JOIN public.plugin_version AS version
        ON version.id = release.plugin_version_id
       AND version.plugin_id = release.plugin_id
       AND version.bundle_sha256 = release.bundle_sha256
       AND version.ui_content_sha256 = release.ui_content_sha256
       AND version.release_status = 'released'
       AND version.revoked_at IS NULL
      WHERE catalog.publisher = ANY(${visiblePublishers}::text[])
        AND (${cursor?.slug ?? null}::text IS NULL
        OR (catalog.slug, catalog.id) > (${cursor?.slug ?? null}::text, ${cursor?.id ?? null}::uuid))
      ORDER BY catalog.slug ASC, catalog.id ASC
      LIMIT ${input.limit + 1}
    `.execute(this.db)

    const parsedRows = result.rows.map((row) => rowSchema.parse(row))
    if (parsedRows.some((row) => !this.visiblePublishers.includes(row.catalog_publisher))) {
      throw new Error('Plugin listing returned a publisher not visible on this deployment')
    }
    const pageRows = parsedRows.slice(0, input.limit)
    const response = {
      schema: 'sara.plugins.list.v1',
      state: 'available',
      scope: { kind: 'tenant', tenant_id: input.tenantId },
      items: pageRows.map(mapRow),
      page: {
        limit: input.limit,
        next_cursor:
          parsedRows.length > input.limit && pageRows.length > 0
            ? encodeCursor(pageRows[pageRows.length - 1]!)
            : null,
      },
    }
    return PluginListResponseSchema.parse(response)
  }
}
