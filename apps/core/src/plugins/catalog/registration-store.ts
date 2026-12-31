import { sql, type Kysely } from 'kysely'

import type {
  CatalogRow,
  NewAuditRow,
  NewCatalogRow,
  NewVersionRow,
  RegistrationStore,
  RegistrationTransaction,
  VersionRow,
} from './registration'

/**
 * Kysely adapter for `RegistrationStore`.
 *
 * It must run on the request-scoped application pool (`getDatabase()`), connected as `sara_app`.
 * Platform-admin authority reaches Postgres through the existing mechanism, not through this file:
 * `requireAuthHook` (`apps/core/src/middleware/auth.ts`) enters the request's
 * `DatabaseTenantContext` with `isPlatformAdmin`, and the hardened pool
 * (`apps/core/src/config/tenant-context-pool.ts`, `TENANT_CONTEXT_SQL`) writes it to
 * `app.is_platform_admin` before the first statement on the checked-out connection — including the
 * `BEGIN` of the transaction below. The W1-B RLS policies then admit the INSERTs only when
 * `public.app_is_platform_admin()` is true. There is no bypass role and no migration connection.
 *
 * Only columns `sara_app` was granted are written; no UPDATE is ever issued (catalog and version
 * identities are immutable here, and `plugin_audit` is append-only).
 */
export class KyselyRegistrationStore implements RegistrationStore {
  constructor(private readonly db: Kysely<any>) {}

  transaction<T>(work: (transaction: RegistrationTransaction) => Promise<T>): Promise<T> {
    return this.db
      .transaction()
      .execute((trx) => work(new KyselyRegistrationTransaction(trx as Kysely<any>)))
  }
}

const json = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`

class KyselyRegistrationTransaction implements RegistrationTransaction {
  constructor(private readonly trx: Kysely<any>) {}

  async controlPlanePresent(): Promise<boolean> {
    const result = await sql<{ present: boolean }>`
      SELECT (
        to_regclass('public.plugin_catalog') IS NOT NULL
        AND to_regclass('public.plugin_version') IS NOT NULL
        AND to_regclass('public.plugin_audit') IS NOT NULL
      ) AS present
    `.execute(this.trx)
    return result.rows[0]?.present === true
  }

  async lockSlug(slug: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`sara:plugin_catalog:${slug}`}, 0))`.execute(
      this.trx
    )
  }

  async findCatalogBySlug(slug: string): Promise<CatalogRow | null> {
    const result = await sql<{
      id: string
      publisher: string
      trust_level: string
      status: string
    }>`
      SELECT id, publisher, trust_level, status
      FROM public.plugin_catalog
      WHERE slug = ${slug}
      FOR SHARE
    `.execute(this.trx)
    const row = result.rows[0]
    return row
      ? { id: row.id, publisher: row.publisher, trustLevel: row.trust_level, status: row.status }
      : null
  }

  async insertCatalog(row: NewCatalogRow): Promise<{ id: string }> {
    const result = await sql<{ id: string }>`
      INSERT INTO public.plugin_catalog (slug, name, description, publisher, trust_level)
      VALUES (${row.slug}, ${row.name}, ${row.description}, ${row.publisher}, ${row.trustLevel})
      RETURNING id
    `.execute(this.trx)
    return { id: result.rows[0]!.id }
  }

  async findVersionsByIdentity(
    pluginId: string,
    version: string,
    bundleSha256: string
  ): Promise<readonly VersionRow[]> {
    const result = await sql<{
      id: string
      version: string
      api_version: string
      manifest_json: unknown
      bundle_ref: string
      bundle_sha256: string
      ui_content_sha256: string
      bundle_size_bytes: string | number
      signature: Buffer
      signing_key_id: string
    }>`
      SELECT id, version, api_version, manifest_json, bundle_ref, bundle_sha256,
             ui_content_sha256, bundle_size_bytes, signature, signing_key_id
      FROM public.plugin_version
      WHERE plugin_id = ${pluginId}::uuid
        AND (version = ${version} OR bundle_sha256 = ${bundleSha256})
      ORDER BY created_at, id
    `.execute(this.trx)
    return result.rows.map((row) => ({
      id: row.id,
      version: row.version,
      apiVersion: row.api_version,
      manifestJson: row.manifest_json,
      bundleRef: row.bundle_ref,
      bundleSha256: row.bundle_sha256,
      uiContentSha256: row.ui_content_sha256,
      bundleSizeBytes: Number(row.bundle_size_bytes),
      signature: row.signature,
      signingKeyId: row.signing_key_id,
    }))
  }

  async insertVersion(row: NewVersionRow): Promise<{ id: string }> {
    const result = await sql<{ id: string }>`
      INSERT INTO public.plugin_version (
        plugin_id, version, api_version, manifest_json, bundle_ref, bundle_sha256,
        ui_content_sha256, bundle_size_bytes, signature, signing_key_id,
        validation_status, release_status, validation_report_json
      ) VALUES (
        ${row.pluginId}::uuid, ${row.version}, ${row.apiVersion}, ${json(row.manifestJson)},
        ${row.bundleRef}, ${row.bundleSha256}, ${row.uiContentSha256}, ${row.bundleSizeBytes},
        ${row.signature}, ${row.signingKeyId}, ${row.validationStatus}, ${row.releaseStatus},
        ${json(row.validationReport)}
      )
      RETURNING id
    `.execute(this.trx)
    return { id: result.rows[0]!.id }
  }

  async insertAudit(row: NewAuditRow): Promise<void> {
    await sql`
      INSERT INTO public.plugin_audit (
        tenant_id, installation_id, plugin_id, plugin_version_id, operation, result,
        actor_type, actor_id, subject_type, subject_id, correlation_id, request_id,
        after_json, metadata_json
      ) VALUES (
        NULL, NULL, ${row.pluginId}::uuid, ${row.pluginVersionId}::uuid, ${row.operation},
        'succeeded', 'platform_admin', ${row.actorId}, ${row.subjectType}, ${row.subjectId},
        ${row.correlationId}::uuid, ${row.requestId}, ${json(row.afterJson)},
        ${json(row.metadataJson)}
      )
    `.execute(this.trx)
  }
}
