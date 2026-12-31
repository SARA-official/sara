import { createHash } from 'node:crypto'

import { sql } from 'kysely'

import { getDatabase } from '../../config/database'
import {
  runWithDatabaseTenantContext,
  type DatabaseTenantContext,
} from '../../services/DatabaseTenantContext'

/**
 * Reads an installation's publication pointer (ADR-016) under the tenant's own RLS context.
 *
 * `plugin_installation`, `plugin_release` and `plugin_publication` are tenant-RLS with no
 * platform-admin bypass, so every read here names a tenant and runs as `sara_app` inside
 * `runWithDatabaseTenantContext` — the same pooled path every tenant request takes. The query also
 * filters on `tenant_id` explicitly, so it would not widen if a policy ever did.
 *
 * One statement, one snapshot: an activation or rollback that switches the pointer concurrently is
 * observed either entirely before or entirely after, never half (ADR-016 "never a mixed release").
 */
export interface PublicationPointer {
  readonly installationId: string
  readonly tenantId: string
  readonly installationState: string
  readonly activeReleaseId: string
  readonly generation: number
  readonly publicationContentSha256: string
  readonly releaseStatus: string
  readonly releaseContentSha256: string
  /** `null` when the version row is not visible, which RLS does for anything not `released`. */
  readonly versionReleaseStatus: string | null
  /** The released version's manifest; `null` when the version row is not visible. */
  readonly manifestJson: unknown
  /** `null` when the catalog row is not visible, which RLS does for a `blocked` plugin. */
  readonly catalogStatus: string | null
}

export type PublicationRead =
  | { readonly kind: 'found'; readonly pointer: PublicationPointer }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unavailable'; readonly code: string }

export interface PublicationAuthorityPort {
  readPublication(input: {
    readonly context: DatabaseTenantContext & { readonly tenantId: string }
    readonly installationId: string
  }): Promise<PublicationRead>
}

/**
 * The publication identity the gateway contract calls `publication_id`.
 *
 * The publication table is keyed by installation and carries a `generation` that every pointer
 * switch increments; it has no id column of its own. The id is therefore derived, deterministically,
 * from exactly the pair that identifies one publication state — so it changes with every activation
 * and rollback and can be recomputed by anyone holding the same row, without a schema change.
 * RFC 9562 UUIDv8 (custom) over SHA-256.
 */
export const derivePublicationId = (installationId: string, generation: number): string => {
  const digest = createHash('sha256')
    .update('sara.plugin.publication.v1\n', 'utf8')
    .update(installationId.toLowerCase(), 'utf8')
    .update('\n', 'utf8')
    .update(String(generation), 'utf8')
    .digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x80
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

interface PublicationRow {
  installation_id: string
  tenant_id: string
  installation_state: string
  active_release_id: string
  generation: string
  publication_ui_content_sha256: string
  release_status: string
  release_ui_content_sha256: string
  version_release_status: string | null
  version_manifest_json: unknown
  catalog_status: string | null
}

const errorCode = (error: unknown): string => {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/u.test(code)) return code
  }
  return 'unknown'
}

export class PgPublicationAuthority implements PublicationAuthorityPort {
  async readPublication(input: {
    readonly context: DatabaseTenantContext & { readonly tenantId: string }
    readonly installationId: string
  }): Promise<PublicationRead> {
    try {
      return await runWithDatabaseTenantContext(input.context, async () => {
        const db = getDatabase()
        // to_regclass first: on a database without the plugin control plane this is a clean
        // "unavailable", not a 42P01 surfacing through the pool.
        const present = await sql<{ ready: boolean }>`
          SELECT (
            to_regclass('public.plugin_installation') IS NOT NULL
            AND to_regclass('public.plugin_release') IS NOT NULL
            AND to_regclass('public.plugin_publication') IS NOT NULL
            AND to_regclass('public.plugin_version') IS NOT NULL
          ) AS ready
        `.execute(db)
        if (present.rows[0]?.ready !== true) {
          return { kind: 'unavailable', code: 'PLUGIN_CONTROL_PLANE_ABSENT' } as const
        }
        const result = await sql<PublicationRow>`
          SELECT
            pi.id AS installation_id,
            pi.tenant_id,
            pi.state AS installation_state,
            pp.active_release_id,
            pp.generation::text AS generation,
            pp.ui_content_sha256 AS publication_ui_content_sha256,
            pr.status AS release_status,
            pr.ui_content_sha256 AS release_ui_content_sha256,
            pv.release_status AS version_release_status,
            pv.manifest_json AS version_manifest_json,
            pc.status AS catalog_status
          FROM public.plugin_installation pi
          JOIN public.plugin_publication pp
            ON pp.installation_id = pi.id AND pp.tenant_id = pi.tenant_id
          JOIN public.plugin_release pr
            ON pr.id = pp.active_release_id
           AND pr.tenant_id = pp.tenant_id
           AND pr.installation_id = pp.installation_id
          LEFT JOIN public.plugin_version pv
            ON pv.id = pr.plugin_version_id AND pv.plugin_id = pr.plugin_id
          LEFT JOIN public.plugin_catalog pc
            ON pc.id = pi.plugin_id
          WHERE pi.id = ${input.installationId}::uuid
            AND pi.tenant_id = ${input.context.tenantId}::uuid
        `.execute(db)
        const row = result.rows[0]
        if (row === undefined) return { kind: 'absent' } as const
        const generation = Number(row.generation)
        if (!Number.isSafeInteger(generation) || generation < 1) {
          return { kind: 'unavailable', code: 'PLUGIN_PUBLICATION_GENERATION_UNSAFE' } as const
        }
        return {
          kind: 'found',
          pointer: {
            installationId: row.installation_id,
            tenantId: row.tenant_id,
            installationState: row.installation_state,
            activeReleaseId: row.active_release_id,
            generation,
            publicationContentSha256: row.publication_ui_content_sha256,
            releaseStatus: row.release_status,
            releaseContentSha256: row.release_ui_content_sha256,
            versionReleaseStatus: row.version_release_status,
            manifestJson: row.version_manifest_json ?? null,
            catalogStatus: row.catalog_status,
          },
        } as const
      })
    } catch (error) {
      return { kind: 'unavailable', code: errorCode(error) }
    }
  }
}
