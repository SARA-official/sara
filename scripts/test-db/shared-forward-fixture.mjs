#!/usr/bin/env node
// Database v2 pre-adoption fixture.
//
// Database v2 starts at the reviewed historical live state immediately before
// 20260729000000_asset_document_parent_candidate_index_match_v1. A fresh
// baseline is not equivalent: its security component deliberately re-owns and
// re-grants hundreds of objects. The exact-image fixture therefore restores a
// hash-bound, schema-only snapshot of the reviewed live state, replays its
// extension metadata, removes every migration-control relation, and adds only
// canonical reference/test data. `adopt-v2` remains the sole owner of the new
// adoption row.

import { createRequire } from 'node:module'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

import {
  MANIFEST_SCHEMA,
  TEST_DATABASE_IDENTITY,
  assertContainedRegularFile,
  sha256,
  validateDatabaseUrl,
  verifyManifestFiles,
} from '../db-baseline/lib.mjs'
import {
  EXECUTOR_MEMBERSHIPS,
  MIGRATION_ADMIN_ROLE,
  MIGRATION_EXECUTOR_ROLE,
  RLS_DEFINER_ROLE,
  executorProvisioningPasswordIsValid,
  provisionedRoleContractAssertionSql,
  provisioningSql,
  roleContractAssertionSql,
} from '../db-forward-shared/role-contract.mjs'
import {
  executorHbaGuardProvisioningSql,
  executorHbaProvisioningAssertionSql,
} from '../db-forward-shared/hba-contract.mjs'
import { adoptionIntegrityAttestationProvisioningSql } from '../db-forward-shared/adoption-integrity-attestation.mjs'
import { EXECUTOR_PASSWORD_SETTING } from '../db-forward-shared/constants.mjs'
import {
  documentParentLookupAdoptionSql,
  definerCrossRlsGrantSql,
  definerDocumentParentLookupReadGrantSql,
  definerReferenceSeedReadGrantSql,
  executorLedgerReadGrantSql,
  governedSchemaGrantSql,
  loadSharedForwardPackage,
  migrationOwnerObjectAdoptionSql,
} from '../db-forward-shared/lib.mjs'
import { installExecutorHbaContractForTest } from '../db-forward-shared/hba-provision.mjs'
import {
  APPROVED_V2_BASELINE_CONTRACT_SHA256,
  DEFAULT_V2_CONTRACT_PATH,
  loadV2BaselineContract,
} from '../db-forward-shared/v2-contract.mjs'
import { isolatedPolicy } from './provision-v2-adoption-baseline.mjs'
import {
  bootstrapRestoreRoles,
  convergeReviewedPgGraphqlInitialPrivileges,
  finalizeRestoreBootstrap,
  installRestoreBootstrap,
  removeRestoreBootstrap,
  replayRestoreMetadata,
  restoreOwnedExtensionMemberAllowlist,
  validateRestoreMetadataState,
} from '../db-backup/restore-proof.mjs'
import {
  inspectCustomArchive,
  runPinnedClientStreaming,
  sha256FileStreaming,
} from '../db-backup/pinned-client.mjs'

const require = createRequire(import.meta.url)
const { Client } = require('pg')

export const FIXTURE_SCHEMA = 'sara.db-v2-baseline-fixture.v1'
export const DATABASE_URL_ENVIRONMENT = 'SARA_BASELINE_DATABASE_URL'
export const PRE_V2_FORWARD_MANIFEST = 'database/forward/manifest.json'
export const FIRST_V2_MIGRATION_ID = '20260729000000_asset_document_parent_candidate_index_match_v1'
export const REVIEWED_LIVE_FIXTURE_MANIFEST =
  'scripts/test-db/snapshots/database-v2-reviewed-live-fixture.json'
export const REVIEWED_LIVE_FIXTURE_MANIFEST_SHA256 =
  '88df8a9e12a96832d786b95bc4eedbdf8fda74ce161e8bf6ff21c4ceb46f2ce7'
export const REVIEWED_LIVE_FIXTURE_SCHEMA = 'sara.db-v2-reviewed-live-fixture.v1'
export const HISTORICAL_DOCUMENT_PARENT_MIGRATION_ID =
  '20260725010000_asset_document_parent_candidate_page_v1'
export const REVIEWED_GRANT_PG_NET_ACCESS_DEFINITION_SHA256 =
  '159e0cf1781d6487641862d1b91ba1cf9e83fb7a3ca888c7fabf5de783c4c68e'
export const REVIEWED_PLATFORM_EVENT_TRIGGER_ACLS = Object.freeze([
  Object.freeze({
    name: 'grant_pg_cron_access',
    effective_acl: Object.freeze([
      Object.freeze(['supabase_admin', 'PUBLIC', 'EXECUTE', false]),
      Object.freeze(['supabase_admin', 'dashboard_user', 'EXECUTE', false]),
      Object.freeze(['supabase_admin', 'supabase_admin', 'EXECUTE', true]),
    ]),
  }),
  Object.freeze({
    name: 'grant_pg_graphql_access',
    effective_acl: Object.freeze([
      Object.freeze(['supabase_admin', 'PUBLIC', 'EXECUTE', false]),
      Object.freeze(['supabase_admin', 'postgres', 'EXECUTE', true]),
      Object.freeze(['postgres', 'sara_app', 'EXECUTE', false]),
      Object.freeze(['supabase_admin', 'supabase_admin', 'EXECUTE', false]),
    ]),
  }),
  Object.freeze({
    name: 'grant_pg_net_access',
    effective_acl: Object.freeze([
      Object.freeze(['supabase_admin', 'PUBLIC', 'EXECUTE', false]),
      Object.freeze(['supabase_admin', 'dashboard_user', 'EXECUTE', false]),
      Object.freeze(['supabase_admin', 'supabase_admin', 'EXECUTE', true]),
    ]),
  }),
  Object.freeze({
    name: 'pgrst_ddl_watch',
    effective_acl: Object.freeze([
      Object.freeze(['supabase_admin', 'PUBLIC', 'EXECUTE', false]),
      Object.freeze(['supabase_admin', 'postgres', 'EXECUTE', true]),
      Object.freeze(['postgres', 'sara_app', 'EXECUTE', false]),
      Object.freeze(['supabase_admin', 'supabase_admin', 'EXECUTE', false]),
    ]),
  }),
  Object.freeze({
    name: 'pgrst_drop_watch',
    effective_acl: Object.freeze([
      Object.freeze(['supabase_admin', 'PUBLIC', 'EXECUTE', false]),
      Object.freeze(['supabase_admin', 'postgres', 'EXECUTE', true]),
      Object.freeze(['postgres', 'sara_app', 'EXECUTE', false]),
      Object.freeze(['supabase_admin', 'supabase_admin', 'EXECUTE', false]),
    ]),
  }),
  Object.freeze({
    name: 'set_graphql_placeholder',
    effective_acl: Object.freeze([
      Object.freeze(['supabase_admin', 'PUBLIC', 'EXECUTE', false]),
      Object.freeze(['supabase_admin', 'postgres', 'EXECUTE', true]),
      Object.freeze(['postgres', 'sara_app', 'EXECUTE', false]),
      Object.freeze(['supabase_admin', 'supabase_admin', 'EXECUTE', false]),
    ]),
  }),
])

export const PRE_V2_MIGRATION_IDS = Object.freeze([
  '20260724000000_atomic_unit_source_processing_v1',
  '20260724010000_runtime_environment_provenance',
  '20260724020000_chat_research_workplanner_v2',
  '20260724030000_evidence_research_candidate_identity_v1',
  '20260724040000_workplanner_queue_outbox_v1',
  '20260725000000_email_message_rls_search_plan_v1',
  HISTORICAL_DOCUMENT_PARENT_MIGRATION_ID,
  '20260728000000_memory_firewall_definer_visibility_v1',
  '20260728010000_evidence_research_workload_catalog_v2',
])

/**
 * The components this fixture applies, in order, and the one it must not.
 *
 * `omitted` is not a comment: the builder asserts that the omitted component's
 * relations are absent afterwards, so removing it from this list without
 * removing the assertion fails loudly instead of quietly changing what the
 * fixture means.
 */
export const FIXTURE_COMPONENTS = Object.freeze([
  'platform-prerequisites',
  'application-schema',
  'security-bootstrap',
  'reference-seeds',
])
export const OMITTED_COMPONENTS = Object.freeze(['migration-ledger'])

/**
 * Relations that must NOT exist once the fixture is built.
 *
 * The v1 pair remains absent because Database v2 records legacy history as
 * provenance rather than replaying it. The v2 pair remains absent because the
 * integration suite must exercise adoption itself.
 */
export const FORBIDDEN_RELATIONS = Object.freeze([
  'public.sara_database_baseline',
  'public.sara_schema_migration',
  'public.sara_legacy_shared_forward_adoption',
  'public.sara_legacy_shared_forward_migration',
  'public.sara_db_v2_adoption',
  'public.sara_db_v2_migration',
])

/**
 * Positive evidence that the reference seeds actually landed.
 *
 * Asserting the absence of ledgers alone would pass on an empty database, which
 * is the exact failure this fixture replaces.
 */
export const REQUIRED_SEED_PROBES = Object.freeze([
  {
    label: 'platform_runtime_settings ai.workload_rollout',
    sql: `SELECT count(*)::int AS observed FROM public.platform_runtime_settings WHERE key = 'ai.workload_rollout'`,
    minimum: 1,
  },
])

function fail(message) {
  throw new Error(message)
}

/**
 * Load the exact SQL for the fixture components, verified against the manifest.
 *
 * Order comes from the manifest's declared `order`, never from the caller, so a
 * reordered argument list cannot produce a fixture that applied security
 * bootstrap before the schema it secures.
 */
export function loadFixtureComponents({ rootPath, baselineManifestPath }) {
  const manifestFile = assertContainedRegularFile(
    rootPath,
    baselineManifestPath,
    'baseline manifest'
  )
  const raw = JSON.parse(readFileSync(manifestFile.absolutePath, 'utf8'))
  if (raw.schema !== MANIFEST_SCHEMA) fail(`baseline manifest must use ${MANIFEST_SCHEMA}`)
  const manifest = verifyManifestFiles({ rootPath, manifest: raw })

  const byId = new Map(manifest.components.map((component) => [component.id, component]))
  for (const id of [...FIXTURE_COMPONENTS, ...OMITTED_COMPONENTS]) {
    if (!byId.has(id)) fail(`baseline manifest is missing component ${id}`)
  }

  const selected = FIXTURE_COMPONENTS.map((id) => byId.get(id)).sort((a, b) => a.order - b.order)
  if (selected.map((component) => component.id).join(',') !== FIXTURE_COMPONENTS.join(',')) {
    fail('baseline manifest component order does not match the fixture contract')
  }

  return selected.map((component) => ({
    id: component.id,
    order: component.order,
    files: component.files
      .filter((file) => file.path.endsWith('.sql'))
      .map((file) => {
        const resolved = assertContainedRegularFile(
          rootPath,
          file.path,
          `baseline component ${component.id}`
        )
        const bytes = readFileSync(resolved.absolutePath)
        if (bytes.length !== file.bytes) {
          fail(`baseline component ${component.id} (${file.path}) byte length changed`)
        }
        if (sha256(bytes) !== file.sha256) {
          fail(`baseline component ${component.id} (${file.path}) checksum changed`)
        }
        return { path: file.path, sha256: file.sha256, sql: bytes.toString('utf8') }
      }),
  }))
}

/**
 * Resolve the fresh persistent pre-v2 package from reviewed artifacts only.
 *
 * The legacy manifest is used solely as the byte registry for the exact nine
 * pre-v2 migrations named by the Database-v2 baseline contract. It is never
 * treated as a continuation manifest and no directory discovery is permitted.
 */
export function loadPersistentPreV2Package({
  rootPath,
  baselineManifestPath,
  baselineContractPath = DEFAULT_V2_CONTRACT_PATH,
  forwardManifestPath = PRE_V2_FORWARD_MANIFEST,
}) {
  const components = loadFixtureComponents({ rootPath, baselineManifestPath })
  const package_ = loadSharedForwardPackage({
    rootPath,
    baselineManifestPath,
    forwardManifestPath,
  })
  const { contract, sha256: baselineContractSha256 } = loadV2BaselineContract({
    rootPath,
    contractPath: baselineContractPath,
    baselineManifestSha256: package_.baselineManifestSha256,
    approvedContractSha256: APPROVED_V2_BASELINE_CONTRACT_SHA256,
  })
  const reviewedPreV2 = contract?.reviewed_against?.pre_v2_migrations
  if (!Array.isArray(reviewedPreV2)) {
    fail('Database-v2 baseline contract has no reviewed pre-v2 migration set')
  }
  const available = new Map(package_.migrations.map((entry) => [entry.id, entry]))
  const expected = PRE_V2_MIGRATION_IDS.map((id) => {
    const migration = available.get(id)
    if (!migration) fail(`legacy manifest is missing reviewed pre-v2 migration ${id}`)
    return { id, path: migration.path, sha256: migration.sha256 }
  })
  if (JSON.stringify(reviewedPreV2) !== JSON.stringify(expected)) {
    fail('legacy pre-v2 migration bytes differ from the Database-v2 baseline contract')
  }
  return Object.freeze({
    components,
    preV2Migrations: Object.freeze(expected.map((entry) => Object.freeze(entry))),
    baselineManifestSha256: package_.baselineManifestSha256,
    baselineContractSha256,
    legacyManifestSha256: package_.forwardManifestSha256,
  })
}

function hasExactKeys(value, keys) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort())
  )
}

async function loadReviewedLiveFixture(rootPath, expectedImage) {
  const manifestFile = assertContainedRegularFile(
    rootPath,
    REVIEWED_LIVE_FIXTURE_MANIFEST,
    'reviewed live fixture manifest'
  )
  const manifestBytes = readFileSync(manifestFile.absolutePath)
  if (sha256(manifestBytes) !== REVIEWED_LIVE_FIXTURE_MANIFEST_SHA256) {
    fail('reviewed live fixture manifest checksum changed')
  }
  const manifest = JSON.parse(manifestBytes.toString('utf8'))
  if (
    !hasExactKeys(manifest, [
      'schema',
      'reviewed_at',
      'source',
      'archive',
      'restore_metadata',
      'fixture_projection',
    ]) ||
    manifest.schema !== REVIEWED_LIVE_FIXTURE_SCHEMA ||
    manifest.source?.image !== expectedImage ||
    manifest.source?.server_version_num !== '170006' ||
    manifest.archive?.content !== 'schema-only' ||
    manifest.archive?.table_data_entries !== 0 ||
    manifest.archive?.large_object_entries !== 0 ||
    manifest.archive?.sequence_set_entries !== 0 ||
    manifest.fixture_projection?.pending_v2_migration !== FIRST_V2_MIGRATION_ID ||
    JSON.stringify(manifest.fixture_projection?.excluded_control_relations) !==
      JSON.stringify(FORBIDDEN_RELATIONS)
  ) {
    fail('reviewed live fixture manifest contract differs')
  }

  const archiveFile = assertContainedRegularFile(
    rootPath,
    manifest.archive.path,
    'reviewed live schema archive'
  )
  if (
    statSync(archiveFile.absolutePath).size !== manifest.archive.bytes ||
    (await sha256FileStreaming(archiveFile.absolutePath)) !== manifest.archive.sha256
  ) {
    fail('reviewed live schema archive binding differs')
  }
  const archive = await inspectCustomArchive({
    image: expectedImage,
    stdinPath: archiveFile.absolutePath,
  })
  if (
    archive.sha256 !== manifest.archive.pg_restore_list_sha256 ||
    archive.entryCount !== manifest.archive.pg_restore_entry_count
  ) {
    fail('reviewed live schema archive inventory differs')
  }

  const metadataFile = assertContainedRegularFile(
    rootPath,
    manifest.restore_metadata.path,
    'reviewed live restore metadata'
  )
  const compressedMetadata = readFileSync(metadataFile.absolutePath)
  if (
    compressedMetadata.length !== manifest.restore_metadata.bytes ||
    sha256(compressedMetadata) !== manifest.restore_metadata.sha256 ||
    manifest.restore_metadata.compression !== 'gzip'
  ) {
    fail('reviewed live restore metadata binding differs')
  }
  const metadataBytes = gunzipSync(compressedMetadata)
  if (sha256(metadataBytes) !== manifest.restore_metadata.uncompressed_sha256) {
    fail('reviewed live restore metadata content differs')
  }
  const restoreMetadata = validateRestoreMetadataState(JSON.parse(metadataBytes.toString('utf8')))
  return {
    manifest,
    archivePath: archiveFile.absolutePath,
    restoreMetadata,
  }
}

async function resetReviewedLiveTarget(client) {
  const authority = await client.query(`
    SELECT current_database() AS database_name,
           session_user AS session_role,
           current_user AS current_role,
           (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user)
             AS is_superuser
  `)
  const observed = authority.rows[0]
  if (
    !/^sara_test_rehearsal_[a-z0-9_]+$/u.test(observed?.database_name ?? '') ||
    observed?.session_role !== 'supabase_admin' ||
    observed?.current_role !== 'supabase_admin' ||
    observed?.is_superuser !== true
  ) {
    fail('reviewed live fixture reset requires an exact isolated direct superuser target')
  }

  await client.query(`
    BEGIN;
    DO $sara_reviewed_live_fixture_reset$
    DECLARE
      target RECORD;
    BEGIN
      FOR target IN
        SELECT event_trigger.evtname AS name
        FROM pg_catalog.pg_event_trigger AS event_trigger
        WHERE NOT EXISTS (
          SELECT 1
          FROM pg_catalog.pg_depend AS dependency
          WHERE dependency.classid = 'pg_catalog.pg_event_trigger'::pg_catalog.regclass
            AND dependency.objid = event_trigger.oid
            AND dependency.refclassid = 'pg_catalog.pg_extension'::pg_catalog.regclass
            AND dependency.deptype = 'e'
        )
        ORDER BY event_trigger.evtname COLLATE "C"
      LOOP
        EXECUTE pg_catalog.format('DROP EVENT TRIGGER %I', target.name);
      END LOOP;

      FOR target IN
        SELECT extension_record.extname AS name
        FROM pg_catalog.pg_extension AS extension_record
        WHERE extension_record.extname <> 'plpgsql'
        ORDER BY extension_record.extname COLLATE "C"
      LOOP
        EXECUTE pg_catalog.format('DROP EXTENSION %I CASCADE', target.name);
      END LOOP;

      FOR target IN
        SELECT event_trigger.evtname AS name
        FROM pg_catalog.pg_event_trigger AS event_trigger
        ORDER BY event_trigger.evtname COLLATE "C"
      LOOP
        EXECUTE pg_catalog.format('DROP EVENT TRIGGER %I', target.name);
      END LOOP;

      FOR target IN
        SELECT publication_record.pubname AS name
        FROM pg_catalog.pg_publication AS publication_record
        ORDER BY publication_record.pubname COLLATE "C"
      LOOP
        EXECUTE pg_catalog.format('DROP PUBLICATION %I', target.name);
      END LOOP;

      -- The exact image carries public-scoped default ACLs. Keeping them while
      -- restoring would change the ACL of newly created objects before
      -- pg_restore reaches the source ACL entries. Remove those defaults while
      -- retaining the template-created public schema and its pg_init_privs.
      FOR target IN
        SELECT DISTINCT
          pg_catalog.pg_get_userbyid(default_acl.defaclrole) AS owner_name,
          default_acl.defaclobjtype::text AS object_type,
          CASE
            WHEN expanded.grantee = 0 THEN 'PUBLIC'
            ELSE pg_catalog.pg_get_userbyid(expanded.grantee)
          END AS grantee_name
        FROM pg_catalog.pg_default_acl AS default_acl
        JOIN pg_catalog.pg_namespace AS namespace_record
          ON namespace_record.oid = default_acl.defaclnamespace
        CROSS JOIN LATERAL pg_catalog.aclexplode(default_acl.defaclacl) AS expanded
        WHERE namespace_record.nspname = 'public'
          AND expanded.grantee <> default_acl.defaclrole
        ORDER BY 1, 2, 3
      LOOP
        EXECUTE pg_catalog.format(
          'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON %s FROM %s',
          target.owner_name,
          CASE target.object_type
            WHEN 'r' THEN 'TABLES'
            WHEN 'S' THEN 'SEQUENCES'
            WHEN 'f' THEN 'FUNCTIONS'
            WHEN 'T' THEN 'TYPES'
            WHEN 'n' THEN 'SCHEMAS'
            WHEN 'L' THEN 'LARGE OBJECTS'
            ELSE pg_catalog.format('unsupported-%s', target.object_type)
          END,
          CASE
            WHEN target.grantee_name = 'PUBLIC' THEN 'PUBLIC'
            ELSE pg_catalog.format('%I', target.grantee_name)
          END
        );
      END LOOP;

      -- Functions and types grant their ordinary default privilege to PUBLIC.
      -- Reinstating that implicit default removes a row whose only historical
      -- difference was a PUBLIC revoke.
      FOR target IN
        SELECT DISTINCT
          pg_catalog.pg_get_userbyid(default_acl.defaclrole) AS owner_name,
          default_acl.defaclobjtype::text AS object_type
        FROM pg_catalog.pg_default_acl AS default_acl
        JOIN pg_catalog.pg_namespace AS namespace_record
          ON namespace_record.oid = default_acl.defaclnamespace
        WHERE namespace_record.nspname = 'public'
          AND default_acl.defaclobjtype IN ('f', 'T')
        ORDER BY 1, 2
      LOOP
        EXECUTE pg_catalog.format(
          'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT %s ON %s TO PUBLIC',
          target.owner_name,
          CASE target.object_type
            WHEN 'f' THEN 'EXECUTE'
            WHEN 'T' THEN 'USAGE'
          END,
          CASE target.object_type
            WHEN 'f' THEN 'FUNCTIONS'
            WHEN 'T' THEN 'TYPES'
          END
        );
      END LOOP;

      IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_default_acl AS default_acl
        JOIN pg_catalog.pg_namespace AS namespace_record
          ON namespace_record.oid = default_acl.defaclnamespace
        WHERE namespace_record.nspname = 'public'
          AND default_acl.defaclacl IS DISTINCT FROM pg_catalog.acldefault(
            CASE default_acl.defaclobjtype
              WHEN 'S' THEN 's'::pg_catalog."char"
              ELSE default_acl.defaclobjtype
            END,
            default_acl.defaclrole
          )
      ) THEN
        RAISE EXCEPTION
          'reviewed live fixture reset left a non-default public default ACL: %',
          (
            SELECT pg_catalog.jsonb_agg(
              pg_catalog.jsonb_build_object(
                'owner', pg_catalog.pg_get_userbyid(default_acl.defaclrole),
                'type', default_acl.defaclobjtype::text,
                'acl', default_acl.defaclacl::text
              )
              ORDER BY
                pg_catalog.pg_get_userbyid(default_acl.defaclrole),
                default_acl.defaclobjtype::text
            )
            FROM pg_catalog.pg_default_acl AS default_acl
            JOIN pg_catalog.pg_namespace AS namespace_record
              ON namespace_record.oid = default_acl.defaclnamespace
            WHERE namespace_record.nspname = 'public'
              AND default_acl.defaclacl IS DISTINCT FROM pg_catalog.acldefault(
                CASE default_acl.defaclobjtype
                  WHEN 'S' THEN 's'::pg_catalog."char"
                  ELSE default_acl.defaclobjtype
                END,
                default_acl.defaclrole
              )
          );
      END IF;

      FOR target IN
        SELECT namespace_record.nspname AS name
        FROM pg_catalog.pg_namespace AS namespace_record
        WHERE namespace_record.nspname !~ '^pg_'
          AND namespace_record.nspname <> 'information_schema'
          AND namespace_record.nspname <> 'public'
        ORDER BY namespace_record.nspname COLLATE "C"
      LOOP
        EXECUTE pg_catalog.format('DROP SCHEMA %I CASCADE', target.name);
      END LOOP;
    END
    $sara_reviewed_live_fixture_reset$;
    COMMIT;
  `)

  const remaining = await client.query(`
    SELECT
      COALESCE(
        array_agg(
          namespace_record.nspname::text
          ORDER BY namespace_record.nspname::text COLLATE "C"
        )
          FILTER (
            WHERE namespace_record.nspname !~ '^pg_'
              AND namespace_record.nspname <> 'information_schema'
              AND namespace_record.nspname <> 'public'
          ),
        ARRAY[]::text[]
      ) AS unexpected_schemas,
      COALESCE(
        array_agg(
          extension_record.extname::text
          ORDER BY extension_record.extname::text COLLATE "C"
        )
          FILTER (WHERE extension_record.extname <> 'plpgsql'),
        ARRAY[]::text[]
      ) AS unexpected_extensions
    FROM pg_catalog.pg_namespace AS namespace_record
    CROSS JOIN pg_catalog.pg_extension AS extension_record
  `)
  if (
    remaining.rows[0]?.unexpected_schemas.length !== 0 ||
    remaining.rows[0]?.unexpected_extensions.length !== 0
  ) {
    fail(
      `reviewed live fixture reset left unexpected schemas or extensions: ` +
        `schemas=${JSON.stringify(remaining.rows[0]?.unexpected_schemas)} ` +
        `extensions=${JSON.stringify(remaining.rows[0]?.unexpected_extensions)}`
    )
  }
  // PostgreSQL 17 creates public in template0 and records its initial
  // privileges in pg_init_privs. pg_dump consequently emits only the ACL, not
  // CREATE SCHEMA, and a drop/recreate would lose contract-visible metadata.
  // The lifecycle and hosted workflow preserve that empty built-in schema.
  const publicSchema = await client.query(`
    SELECT
      pg_catalog.pg_get_userbyid(namespace_record.nspowner) AS owner_name,
      COALESCE((
        SELECT pg_catalog.count(*)::integer
        FROM pg_catalog.pg_init_privs AS initial_privilege
        WHERE initial_privilege.classoid =
              'pg_catalog.pg_namespace'::pg_catalog.regclass
          AND initial_privilege.objoid = namespace_record.oid
          AND initial_privilege.objsubid = 0
          AND initial_privilege.privtype = 'i'
      ), 0) AS initial_privilege_count
    FROM pg_catalog.pg_namespace AS namespace_record
    WHERE namespace_record.nspname = 'public'
  `)
  if (
    publicSchema.rows.length !== 1 ||
    publicSchema.rows[0]?.owner_name !== 'pg_database_owner' ||
    publicSchema.rows[0]?.initial_privilege_count !== 1
  ) {
    fail('reviewed live fixture requires the untouched template-created public schema')
  }
}

async function restoreReviewedLiveFixture({ rootPath, baselineManifestPath, databaseUrl, image }) {
  const fixture = await loadReviewedLiveFixture(rootPath, image)
  const components = loadFixtureComponents({ rootPath, baselineManifestPath })
  const referenceSeed = components.find((component) => component.id === 'reference-seeds')
  if (!referenceSeed) fail('baseline manifest is missing the reviewed reference-seed component')
  const package_ = loadSharedForwardPackage({
    rootPath,
    baselineManifestPath,
    forwardManifestPath: PRE_V2_FORWARD_MANIFEST,
  })
  const workloadCatalogTransition = package_.migrations.find(
    (migration) => migration.id === '20260728010000_evidence_research_workload_catalog_v2'
  )
  if (!workloadCatalogTransition) {
    fail('reviewed workload-catalog transition is absent from the legacy manifest')
  }

  const client = await connectAdmin(databaseUrl)
  const scratch = mkdtempSync(join(tmpdir(), 'sara-db-v2-live-fixture-'))
  chmodSync(scratch, 0o700)
  const restoreStdoutPath = join(scratch, 'pg_restore.stdout')
  const restoreStderrPath = join(scratch, 'pg_restore.stderr')
  let bootstrapCredential = null
  try {
    await assertControlMarker(client)
    await resetReviewedLiveTarget(client)
    bootstrapCredential = await bootstrapRestoreRoles(client)
    const target = validateDatabaseUrl(databaseUrl)
    const targetUrl = new URL(databaseUrl)
    const targetRole = decodeURIComponent(targetUrl.username)
    const databaseOid = String(
      (
        await client.query(
          `SELECT oid::text AS database_oid
           FROM pg_catalog.pg_database
           WHERE datname = pg_catalog.current_database()`
        )
      ).rows[0]?.database_oid ?? ''
    )
    const ownedExtensionMembers = restoreOwnedExtensionMemberAllowlist(
      fixture.restoreMetadata.extensions
    )
    await installRestoreBootstrap(databaseUrl, {
      database: target.database,
      databaseOid,
      ownedExtensionMembers,
    })
    let restored = false
    try {
      await runPinnedClientStreaming({
        image,
        binary: 'pg_restore',
        args: [
          '--exit-on-error',
          '--single-transaction',
          '-h',
          target.host,
          '-p',
          target.port,
          '-U',
          targetRole,
          '-d',
          target.database,
        ],
        password: decodeURIComponent(targetUrl.password),
        pgOptions: '-c session_preload_libraries=',
        stdinPath: fixture.archivePath,
        stdoutPath: restoreStdoutPath,
        stderrPath: restoreStderrPath,
      })
      if (statSync(restoreStdoutPath).size !== 0 || statSync(restoreStderrPath).size !== 0) {
        fail('reviewed live fixture restore emitted unresolved output')
      }
      await finalizeRestoreBootstrap(databaseUrl)
      restored = true
    } finally {
      await removeRestoreBootstrap(databaseUrl).catch((error) => {
        if (restored) throw error
      })
    }

    await replayRestoreMetadata(client, fixture.restoreMetadata)
    await convergeReviewedPgGraphqlInitialPrivileges(client)
    await client.query(`
      CREATE SCHEMA sara_test_control AUTHORIZATION supabase_admin;
      CREATE TABLE sara_test_control.server_identity (
        singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
        identity TEXT NOT NULL
      );
      ALTER TABLE sara_test_control.server_identity OWNER TO supabase_admin;
      INSERT INTO sara_test_control.server_identity (singleton, identity)
      VALUES (TRUE, '${TEST_DATABASE_IDENTITY}');
      REVOKE ALL ON SCHEMA sara_test_control
      FROM PUBLIC, anon, authenticated, sara_app;
      REVOKE ALL ON TABLE sara_test_control.server_identity
      FROM PUBLIC, anon, authenticated, sara_app;
    `)
    await client.query(`
      DROP TABLE IF EXISTS
        public.sara_database_baseline,
        public.sara_schema_migration,
        public.sara_legacy_shared_forward_adoption,
        public.sara_legacy_shared_forward_migration,
        public.sara_db_v2_adoption,
        public.sara_db_v2_migration
      CASCADE
    `)
    // REVERTED: component-20 ACL alignment (#163, rescoped in #167).
    //
    // The alignment was wrong in principle, not merely in scope, and three
    // calibration refusals established why. The reviewed v2 baseline contract
    // (database/v2/baseline-contract.json) does not merely tolerate the
    // PUBLIC/anon/authenticated EXECUTE grants this fixture was stripping - it
    // PINS them, for the RLS-predicate helpers the browser roles must be able to
    // call:
    //
    //   public.app_can_access_tenant(uuid)   PUBLIC, anon, authenticated, ...
    //   public.app_current_tenant_id()       PUBLIC, anon, authenticated, ...
    //   public.app_is_platform_admin()       PUBLIC, anon, authenticated, ...
    //
    // Those grants are a reviewed requirement: an RLS policy that calls
    // app_can_access_tenant() is evaluated as the browser role, so revoking the
    // role's EXECUTE breaks tenant visibility rather than tightening it. The
    // premise behind ledger 32 - that 230 loose public functions are uniformly
    // drift from component 20 - was therefore wrong. Component 20 revokes and
    // then re-grants what is required; the contract records the required end
    // state, loose grants included.
    //
    // Refusals, in order, all from this one cause:
    //   run ...retry-d  extension inventory, owner, or membership drifted
    //   (verification)  schema-wide public revoke -> extension contract FAIL
    //   run ...retry-e  app_can_access_tenant(uuid) differs from its reviewed
    //                   definition, metadata, owner, or exact EXECUTE ACL
    //
    // Each fix narrowed the blast radius and hit the next pinned object. That is
    // whack-a-mole against a deliberate posture, and continuing would have meant
    // the per-function exception list the chain owner explicitly forbade.
    //
    // Historical rationale for the original change follows, kept so the reasoning
    // that led here is auditable rather than deleted:
    //
    // This fixture declares four baseline components and applies only
    // reference-seeds - the documented gap. One consequence of that gap is that
    // the restored live schema keeps EXECUTE grants to PUBLIC, anon and
    // authenticated on public functions, which baseline component 20
    // (database/baseline/sql/20-security-bootstrap.sql) explicitly revokes:
    //
    //   REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public
    //     FROM PUBLIC, anon, authenticated, sara_app;
    //
    // Applying that revoke posture here is the fixture becoming faithful to the
    // baseline it already declares. It is not a convenience edit and must not be
    // read as one: without it the fixture asserts one security posture while the
    // baseline asserts another, and a v2 owner-transition prestate measured on
    // this image describes a database the reviewed baseline would never produce.
    //
    // Uniform over every function in the schema. There is deliberately no
    // per-function exception list: a one-function carve-out would encode a
    // specific migration's needs into shared fixture tooling.
    //
    // One deliberate difference from component 20, stated so it is not mistaken
    // for an oversight: sara_app is not revoked here. Component 20 revokes it and
    // then re-grants EXECUTE to the exact names in its reviewed runtime-function
    // allowlist. Reproducing that allowlist would duplicate a trust list into a
    // second file that can drift; revoking without the paired re-grant would make
    // this fixture stricter than the baseline it is aligning to. Removing the
    // PUBLIC/anon/authenticated exposure is the whole of component 20's stance
    // that is expressible here without copying the allowlist.
    //
    // Forcing consequence, intended and written down rather than discovered:
    // this fixture is now tighter than the live cluster, where 230 of 291 public
    // functions still carry the loose grants (measured 2026-08-14, ledger 32).
    // Measured on the fixture image, this step tightens the 77 of those that the
    // schema itself owns; the remaining 153 are extension members and are left
    // alone for the reason below. Every future reviewed child whose owner
    // transition touches one of those 77 will fail closed at apply until live is
    // tightened for that function. The fixture is the posture's leading edge;
    // live catches up function-by-function or in one sweep under owner
    // decision 2.
    // Scoped to schema public and to non-extension functions, both established
    // by measurement rather than assumed.
    //
    // Calibration run 20260814080000-enrich-claim-retry-d refused with
    // "v2 baseline contract: extension inventory, owner, or membership drifted".
    // Cause, read out of the contract source: the reviewed extension-member
    // digest canonicalizes each member's CURRENT proacl (v2-contract.mjs,
    // extension_member_rows), so revoking EXECUTE on any extension member
    // mutates a pinned inventory. Narrowing to schema public alone did NOT fix
    // it - many extension members (unaccent, pg_trgm, vector, ...) live in
    // public, and a schema-wide revoke still hits them. Verified directly
    // against a fixture image: schema-wide revoke -> contract FAIL; the loop
    // below -> contract PASS.
    //
    // Component 20 can afford the blanket form because the full bootstrap
    // re-grants the required extension functions from its reviewed allowlist
    // immediately afterwards; reproducing that allowlist here would duplicate a
    // second trust list, exactly the reason sara_app is not revoked above.
    // Extension-owned functions are excluded as a class, not as a carve-out.
    // Many extension members (unaccent, pg_trgm, vector, ...) live in schema
    // public, and the reviewed v2 baseline contract canonicalizes each extension
    // member's CURRENT proacl, so a blanket schema-wide revoke mutates a pinned
    // inventory and the contract refuses. Component 20 itself treats extension
    // members as out of scope for its object-level operations - its ownership
    // loop skips them with exactly this `pg_depend ... deptype = 'e'` test - so
    // excluding them here follows the component's own pattern rather than
    // departing from it. What remains is uniform over every function the schema
    // actually owns, with no per-function and no per-migration exceptions.
    const applied = await applyComponents(client, [referenceSeed])
    await client.query('BEGIN')
    try {
      await client.query(workloadCatalogTransition.sql)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    }
    await assertLedgerFreePrecondition(client)
    return {
      reviewed_live_fixture_manifest_sha256: REVIEWED_LIVE_FIXTURE_MANIFEST_SHA256,
      reviewed_live_schema_sha256: fixture.manifest.archive.sha256,
      reviewed_live_restore_metadata_sha256: fixture.manifest.restore_metadata.sha256,
      applied_files: applied,
      applied_data_transition: {
        id: workloadCatalogTransition.id,
        sha256: workloadCatalogTransition.sha256,
      },
    }
  } finally {
    if (Buffer.isBuffer(bootstrapCredential)) bootstrapCredential.fill(0)
    await client.end().catch(() => {})
    rmSync(scratch, { recursive: true, force: true })
  }
}

async function assertControlMarker(client) {
  const result = await client.query(`
    SELECT singleton, identity FROM sara_test_control.server_identity ORDER BY singleton
  `)
  if (
    result.rows.length !== 1 ||
    result.rows[0].singleton !== true ||
    result.rows[0].identity !== TEST_DATABASE_IDENTITY
  ) {
    fail('isolated test control marker must contain exactly one expected identity')
  }
}

/** Assert that neither baseline generation nor either migration runner owns this target yet. */
export async function assertNoMigrationLedgers(client) {
  const present = []
  for (const relation of FORBIDDEN_RELATIONS) {
    const result = await client.query('SELECT to_regclass($1) IS NOT NULL AS present', [relation])
    if (result.rows[0].present) present.push(relation)
  }
  if (present.length > 0) {
    fail(
      `Database v2 fixture must not carry a migration ledger, found: ${present.join(', ')}. ` +
        'Adoption owns the first v2 ledger write.'
    )
  }
}

/** Assert the ledger-free starting boundary before and after fixture construction. */
export async function assertLedgerFreePrecondition(client) {
  await assertNoMigrationLedgers(client)

  for (const probe of REQUIRED_SEED_PROBES) {
    const result = await client.query(probe.sql)
    const observed = Number(result.rows[0].observed)
    if (!Number.isInteger(observed) || observed < probe.minimum) {
      fail(
        `Database v2 fixture is missing canonical reference data: ${probe.label} ` +
          `observed ${observed}, required at least ${probe.minimum}`
      )
    }
  }
}

// Compatibility export for tests or local tooling that imported the old name.
// Its semantics are now the stricter ledger-free Database v2 precondition.
export const assertHistoricalPrecondition = assertLedgerFreePrecondition

async function applyComponents(client, components) {
  const applied = []
  for (const component of components) {
    for (const file of component.files) {
      await client.query('BEGIN')
      try {
        await client.query(`SET LOCAL lock_timeout = '15s'`)
        await client.query(`SET LOCAL statement_timeout = '10min'`)
        await client.query(file.sql)
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        const detail = error instanceof Error ? error.message : 'unknown PostgreSQL failure'
        throw new Error(
          `shared-forward fixture component ${component.id} (${file.path}) failed: ${detail}`,
          { cause: error }
        )
      }
      applied.push({ component: component.id, path: file.path, sha256: file.sha256 })
    }
  }
  return applied
}

async function assertPersistentFreshAuthority(
  client,
  { expectedDatabaseName, expectedSystemIdentifier }
) {
  const result = await client.query(`
    SELECT
      current_database() AS database_name,
      session_user AS session_role,
      current_user AS active_role,
      role_record.rolsuper AS is_superuser,
      (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS system_identifier,
      to_regclass('public.tenant') IS NOT NULL AS sara_schema_present
    FROM pg_catalog.pg_roles role_record
    WHERE role_record.rolname = current_user
  `)
  const row = result.rows[0] ?? {}
  if (
    row.database_name !== expectedDatabaseName ||
    row.session_role !== row.active_role ||
    row.is_superuser !== true ||
    String(row.system_identifier ?? '') !== expectedSystemIdentifier
  ) {
    fail('persistent pre-v2 installer authority differs from the attested target')
  }
  await assertNoMigrationLedgers(client)
  if (row.sara_schema_present !== false) {
    fail('persistent pre-v2 installer requires a fresh SARA application schema')
  }
}

/**
 * Install a fresh, ledger-free Database-v2 adoption baseline.
 *
 * The caller must first bind the URL to the persistent target class. This seam
 * deliberately knows nothing about ports or Docker; it rechecks the attested
 * PostgreSQL system/database identity immediately before the first SQL write,
 * installs components 0-30 in manifest order, and replays only the nine
 * contract-bound pre-v2 migrations. Component 40 remains omitted so adopt-v2
 * is the sole first ledger writer.
 */
export async function installPersistentPreV2Baseline({
  rootPath,
  baselineManifestPath,
  baselineContractPath = DEFAULT_V2_CONTRACT_PATH,
  forwardManifestPath = PRE_V2_FORWARD_MANIFEST,
  administrativeDatabaseUrl,
  historicalAdminDatabaseUrl,
  expectedDatabaseName,
  expectedSystemIdentifier,
}) {
  if (!expectedDatabaseName || !/^[0-9]{10,24}$/u.test(String(expectedSystemIdentifier ?? ''))) {
    fail('persistent pre-v2 installer requires the exact attested database identity')
  }
  const reviewed = loadPersistentPreV2Package({
    rootPath,
    baselineManifestPath,
    baselineContractPath,
    forwardManifestPath,
  })
  const client = await connectAdmin(administrativeDatabaseUrl)
  let appliedFiles
  try {
    await assertPersistentFreshAuthority(client, {
      expectedDatabaseName,
      expectedSystemIdentifier,
    })
    appliedFiles = await applyComponents(client, reviewed.components)
    await assertLedgerFreePrecondition(client)
  } finally {
    await client.end().catch(() => {})
  }

  const appliedPreV2 = await applyPreV2Migrations({
    rootPath,
    baselineManifestPath,
    forwardManifestPath,
    databaseUrl: administrativeDatabaseUrl,
    historicalAdminDatabaseUrl,
  })
  const verification = await connectAdmin(administrativeDatabaseUrl)
  try {
    const identity = await verification.query(`
      SELECT current_database() AS database_name,
             (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS system_identifier
    `)
    if (
      identity.rows[0]?.database_name !== expectedDatabaseName ||
      String(identity.rows[0]?.system_identifier ?? '') !== expectedSystemIdentifier
    ) {
      fail('persistent pre-v2 target identity changed during installation')
    }
    // The reviewed 20260725 migration intentionally ran as supabase_admin.
    // Canonical provision re-owns that function to sara_rls_definer in the next
    // stage; requiring the post-provision owner here would make the fresh
    // bootstrap circular.
    await assertPreV2Baseline(verification, { requireGovernedOwner: false })
  } finally {
    await verification.end().catch(() => {})
  }
  return Object.freeze({
    baseline_manifest_sha256: reviewed.baselineManifestSha256,
    baseline_contract_sha256: reviewed.baselineContractSha256,
    omitted_components: OMITTED_COMPONENTS,
    applied_components: Object.freeze(FIXTURE_COMPONENTS.map((id) => id)),
    applied_files: Object.freeze(appliedFiles.map((entry) => Object.freeze(entry))),
    pre_v2_migrations: Object.freeze(appliedPreV2.map((entry) => Object.freeze(entry))),
  })
}

function reviewedRole(review) {
  return review.executionRole === 'rls_definer' ? RLS_DEFINER_ROLE : MIGRATION_ADMIN_ROLE
}

/**
 * Apply the exact reviewed pre-v2 schema changes without creating a ledger.
 *
 * This is fixture construction, not another migration runner: there is no
 * discovery, planning, adoption, ledger write, retry, or reconciliation here.
 * The only accepted inputs are the frozen IDs above, their manifest-verified
 * SQL bytes, and their exact review postconditions.
 */
export async function applyPreV2Migrations({
  rootPath,
  baselineManifestPath,
  forwardManifestPath = PRE_V2_FORWARD_MANIFEST,
  databaseUrl,
  historicalAdminDatabaseUrl,
}) {
  const package_ = loadSharedForwardPackage({
    rootPath,
    baselineManifestPath,
    forwardManifestPath,
  })
  const available = new Map(package_.migrations.map((entry) => [entry.id, entry]))
  const missing = PRE_V2_MIGRATION_IDS.filter((id) => !available.has(id))
  if (missing.length > 0) {
    fail(`legacy manifest is missing reviewed pre-v2 migration(s): ${missing.join(', ')}`)
  }
  if (available.has(FIRST_V2_MIGRATION_ID) === false) {
    fail(`legacy manifest is missing the first Database v2 migration ${FIRST_V2_MIGRATION_ID}`)
  }

  if (typeof historicalAdminDatabaseUrl !== 'string' || historicalAdminDatabaseUrl === '') {
    fail('historical admin database URL is required for the genuine pre-v2 function owner fixture')
  }

  const executorClient = new Client({
    connectionString: databaseUrl,
    application_name: 'sara-db-v2-baseline-fixture-migrations',
    connectionTimeoutMillis: 10_000,
    query_timeout: 900_000,
  })
  const historicalAdminClient = new Client({
    connectionString: historicalAdminDatabaseUrl,
    application_name: 'sara-db-v2-historical-function-owner',
    connectionTimeoutMillis: 10_000,
    query_timeout: 900_000,
  })
  await executorClient.connect()
  await historicalAdminClient.connect()
  try {
    const historicalAuthority = await historicalAdminClient.query(`
      SELECT current_user AS role_name,
             (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) AS is_superuser
    `)
    if (
      historicalAuthority.rows[0]?.role_name !== 'supabase_admin' ||
      historicalAuthority.rows[0]?.is_superuser !== true
    ) {
      fail('historical function fixture must execute through the exact supabase_admin authority')
    }

    for (const id of PRE_V2_MIGRATION_IDS) {
      const entry = available.get(id)
      const review = package_.reviews.get(id)
      if (!review) fail(`pre-v2 migration ${id} has no exact review`)
      const historicalFunctionMigration = id === HISTORICAL_DOCUMENT_PARENT_MIGRATION_ID
      const client = historicalFunctionMigration ? historicalAdminClient : executorClient
      await client.query('BEGIN')
      try {
        await client.query(`SET LOCAL lock_timeout = '15s'`)
        await client.query(`SET LOCAL statement_timeout = '10min'`)
        if (!historicalFunctionMigration) {
          await client.query(roleContractAssertionSql())
          await client.query(`SET LOCAL ROLE "${reviewedRole(review)}"`)
        }
        await client.query(entry.sql)
        if (review.postconditionRole === 'executor') {
          fail(`pre-v2 fixture cannot run executor postcondition for ${id}`)
        }
        if (review.postconditionRole === 'rls_definer') {
          await client.query(`SET LOCAL ROLE "${RLS_DEFINER_ROLE}"`)
        }
        await client.query(review.postconditionSql)
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        const detail = error instanceof Error ? error.message : 'unknown PostgreSQL failure'
        throw new Error(`Database v2 fixture migration ${id} failed: ${detail}`, {
          cause: error,
        })
      }
    }
  } finally {
    await executorClient.end().catch(() => {})
    await historicalAdminClient.end().catch(() => {})
  }
  return PRE_V2_MIGRATION_IDS.map((id) => ({
    id,
    sha256: available.get(id).sha256,
  }))
}

/**
 * Reproduce the exact platform event-trigger routine observed in the reviewed
 * production backup. The pinned Supabase image now installs a newer body, but
 * Database v2 adoption must start from the actual reviewed live state. This is
 * isolated fixture convergence only; routine provision/adopt/apply never runs
 * this DDL.
 */
export async function convergeReviewedPlatformEventTrigger(client) {
  await client.query('BEGIN')
  try {
    await client.query(`SET LOCAL lock_timeout = '15s'`)
    await client.query(`SET LOCAL statement_timeout = '60s'`)
    await client.query(`
      ALTER ROLE sara_app INHERIT;

      CREATE EXTENSION pg_net WITH SCHEMA extensions VERSION '0.19.5';

      CREATE OR REPLACE FUNCTION extensions.grant_pg_net_access()
      RETURNS event_trigger
      LANGUAGE plpgsql
      AS $function$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_event_trigger_ddl_commands() AS ev
    JOIN pg_extension AS ext
    ON ev.objid = ext.oid
    WHERE ext.extname = 'pg_net'
  )
  THEN
    GRANT USAGE ON SCHEMA net TO supabase_functions_admin, postgres, anon, authenticated, service_role;

    ALTER function net.http_get(url text, params jsonb, headers jsonb, timeout_milliseconds integer) SECURITY DEFINER;
    ALTER function net.http_post(url text, body jsonb, params jsonb, headers jsonb, timeout_milliseconds integer) SECURITY DEFINER;

    ALTER function net.http_get(url text, params jsonb, headers jsonb, timeout_milliseconds integer) SET search_path = net;
    ALTER function net.http_post(url text, body jsonb, params jsonb, headers jsonb, timeout_milliseconds integer) SET search_path = net;

    REVOKE ALL ON FUNCTION net.http_get(url text, params jsonb, headers jsonb, timeout_milliseconds integer) FROM PUBLIC;
    REVOKE ALL ON FUNCTION net.http_post(url text, body jsonb, params jsonb, headers jsonb, timeout_milliseconds integer) FROM PUBLIC;

    GRANT EXECUTE ON FUNCTION net.http_get(url text, params jsonb, headers jsonb, timeout_milliseconds integer) TO supabase_functions_admin, postgres, anon, authenticated, service_role;
    GRANT EXECUTE ON FUNCTION net.http_post(url text, body jsonb, params jsonb, headers jsonb, timeout_milliseconds integer) TO supabase_functions_admin, postgres, anon, authenticated, service_role;
  END IF;
END;
$function$;
      -- These grants are the explicitly reviewed historical platform state at
      -- the v2 cut. They intentionally differ from the fresh-image security
      -- bootstrap and exist only in this isolated live-equivalent fixture.
      GRANT EXECUTE ON FUNCTION extensions.set_graphql_placeholder() TO PUBLIC;
      GRANT EXECUTE ON FUNCTION extensions.grant_pg_cron_access() TO PUBLIC;
      GRANT EXECUTE ON FUNCTION extensions.grant_pg_graphql_access() TO PUBLIC;
      GRANT EXECUTE ON FUNCTION extensions.grant_pg_net_access() TO PUBLIC;
      GRANT EXECUTE ON FUNCTION extensions.pgrst_ddl_watch() TO PUBLIC;
      GRANT EXECUTE ON FUNCTION extensions.pgrst_drop_watch() TO PUBLIC;

      SET LOCAL ROLE postgres;
      GRANT EXECUTE ON FUNCTION extensions.set_graphql_placeholder() TO sara_app;
      GRANT EXECUTE ON FUNCTION extensions.grant_pg_graphql_access() TO sara_app;
      GRANT EXECUTE ON FUNCTION extensions.pgrst_ddl_watch() TO sara_app;
      GRANT EXECUTE ON FUNCTION extensions.pgrst_drop_watch() TO sara_app;
      RESET ROLE;
    `)
    const observed = await client.query(`
      SELECT
        pg_catalog.pg_get_userbyid(routine.proowner) AS owner_name,
        (
          SELECT extension_record.extversion
          FROM pg_catalog.pg_extension AS extension_record
          WHERE extension_record.extname = 'pg_net'
        ) AS pg_net_version,
        pg_catalog.encode(
          pg_catalog.sha256(
            pg_catalog.convert_to(pg_catalog.pg_get_functiondef(routine.oid), 'UTF8')
          ),
          'hex'
        ) AS definition_sha256,
        (
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_array(
              pg_catalog.pg_get_userbyid(expanded.grantor),
              CASE
                WHEN expanded.grantee = 0 THEN 'PUBLIC'
                ELSE pg_catalog.pg_get_userbyid(expanded.grantee)
              END,
              expanded.privilege_type,
              expanded.is_grantable
            )
            ORDER BY
              CASE
                WHEN expanded.grantee = 0 THEN 'PUBLIC'
                ELSE pg_catalog.pg_get_userbyid(expanded.grantee)
              END COLLATE "C",
              pg_catalog.pg_get_userbyid(expanded.grantor) COLLATE "C",
              expanded.privilege_type COLLATE "C",
              expanded.is_grantable
          )
          FROM pg_catalog.aclexplode(
            COALESCE(
              routine.proacl,
              pg_catalog.acldefault('f'::pg_catalog."char", routine.proowner)
            )
          ) AS expanded
        ) AS effective_acl
      FROM pg_catalog.pg_proc AS routine
      WHERE routine.oid = 'extensions.grant_pg_net_access()'::pg_catalog.regprocedure
    `)
    const routine = observed.rows[0]
    if (
      routine?.owner_name !== 'supabase_admin' ||
      routine?.pg_net_version !== '0.19.5' ||
      routine?.definition_sha256 !== REVIEWED_GRANT_PG_NET_ACCESS_DEFINITION_SHA256 ||
      JSON.stringify(routine?.effective_acl) !==
        JSON.stringify([
          ['supabase_admin', 'PUBLIC', 'EXECUTE', false],
          ['supabase_admin', 'dashboard_user', 'EXECUTE', false],
          ['supabase_admin', 'supabase_admin', 'EXECUTE', true],
        ])
    ) {
      fail('isolated fixture did not converge to the reviewed production pg_net event routine')
    }
    const reviewedAcls = await client.query(`
      SELECT
        routine.proname AS name,
        (
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_array(
              pg_catalog.pg_get_userbyid(expanded.grantor),
              CASE
                WHEN expanded.grantee = 0 THEN 'PUBLIC'
                ELSE pg_catalog.pg_get_userbyid(expanded.grantee)
              END,
              expanded.privilege_type,
              expanded.is_grantable
            )
            ORDER BY
              CASE
                WHEN expanded.grantee = 0 THEN 'PUBLIC'
                ELSE pg_catalog.pg_get_userbyid(expanded.grantee)
              END COLLATE "C",
              pg_catalog.pg_get_userbyid(expanded.grantor) COLLATE "C",
              expanded.privilege_type COLLATE "C",
              expanded.is_grantable
          )
          FROM pg_catalog.aclexplode(
            COALESCE(
              routine.proacl,
              pg_catalog.acldefault('f'::pg_catalog."char", routine.proowner)
            )
          ) AS expanded
        ) AS effective_acl
      FROM pg_catalog.pg_proc AS routine
      JOIN pg_catalog.pg_namespace AS namespace
        ON namespace.oid = routine.pronamespace
      WHERE namespace.nspname = 'extensions'
        AND routine.proname = ANY (
          ARRAY[
            'grant_pg_cron_access',
            'grant_pg_graphql_access',
            'grant_pg_net_access',
            'pgrst_ddl_watch',
            'pgrst_drop_watch',
            'set_graphql_placeholder'
          ]::text[]
        )
        AND pg_catalog.pg_get_function_identity_arguments(routine.oid) = ''
      ORDER BY routine.proname COLLATE "C"
    `)
    if (
      JSON.stringify(reviewedAcls.rows) !== JSON.stringify(REVIEWED_PLATFORM_EVENT_TRIGGER_ACLS)
    ) {
      fail('isolated fixture did not converge to the exact reviewed production event-routine ACLs')
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  }
}

/** Prove the v2 cut is immediately before the first v2 migration. */
export async function assertPreV2Baseline(client, { requireGovernedOwner = true } = {}) {
  await assertLedgerFreePrecondition(client)

  const schema = await client.query(`
    SELECT
      to_regclass('public.semantic_source_admission_checkpoint') IS NOT NULL
        AS atomic_source_processing_present,
      to_regclass('public.workplanner_queue_intent') IS NOT NULL
        AS workplanner_outbox_present,
      to_regprocedure(
        'public.sara_asset_document_parent_candidate_page_lookup(uuid,text[],jsonb,text[],text[],text,uuid[],timestamptz,timestamptz,integer,integer)'
      ) IS NOT NULL AS candidate_lookup_present
  `)
  if (
    schema.rows.length !== 1 ||
    schema.rows[0].atomic_source_processing_present !== true ||
    schema.rows[0].workplanner_outbox_present !== true ||
    schema.rows[0].candidate_lookup_present !== true
  ) {
    fail('Database v2 fixture is missing one or more reviewed pre-v2 schema changes')
  }

  const functionBody = await client.query(`
    SELECT
      pg_get_functiondef(routine.oid) AS body,
      owner.rolname AS owner_name
    FROM pg_catalog.pg_proc routine
    JOIN pg_catalog.pg_roles owner ON owner.oid = routine.proowner
    WHERE routine.oid =
      'public.sara_asset_document_parent_candidate_page_lookup(uuid,text[],jsonb,text[],text[],text,uuid[],timestamptz,timestamptz,integer,integer)'::regprocedure
  `)
  const body = String(functionBody.rows[0]?.body ?? '')
  if (!body.includes('COALESCE(text.text_plain')) {
    fail(
      'Database v2 fixture already contains the 20260729 index-matching function; the first v2 migration is not pending'
    )
  }
  if (requireGovernedOwner && functionBody.rows[0]?.owner_name !== RLS_DEFINER_ROLE) {
    fail('Database v2 fixture did not apply the exact bounded document-parent ownership adoption')
  }
  if (
    !requireGovernedOwner &&
    !['supabase_admin', RLS_DEFINER_ROLE].includes(functionBody.rows[0]?.owner_name)
  ) {
    fail('Database v2 pre-v2 function has an unexpected historical owner')
  }

  const rollout = await client.query(`
    SELECT value->>'catalog_version' AS catalog_version
    FROM public.platform_runtime_settings
    WHERE key = 'ai.workload_rollout'
  `)
  if (rollout.rows.length !== 1 || rollout.rows[0].catalog_version !== '2026-07-28.v2') {
    fail('Database v2 fixture is missing the reviewed pre-v2 workload catalog state')
  }
}

/**
 * Provision the governed executor and prove it over a real login.
 *
 * Provisioning SQL and the capability assertion both come from
 * scripts/db-forward-shared/role-contract.mjs. Restating either here would let
 * the fixture certify an executor the runner would then reject, which is the
 * class of drift this whole recovery exists to remove.
 */
export async function provisionExecutor(adminClient, { role, password, databaseUrl }) {
  if (role !== MIGRATION_EXECUTOR_ROLE) {
    fail(
      `executor role must be ${MIGRATION_EXECUTOR_ROLE}: the frozen capability contract asserts ` +
        'session_user against exactly that name'
    )
  }
  if (!executorProvisioningPasswordIsValid(password)) {
    fail('executor password does not satisfy the production provisioning contract')
  }

  await adminClient.query('BEGIN')
  try {
    // The password never appears in SQL text, a process argument, or a log
    // line: the fixture invokes the same parameterized provision-only
    // credential boundary as production before running the canonical SQL.
    await adminClient.query(
      `SELECT pg_catalog.set_config('${EXECUTOR_PASSWORD_SETTING}', $1, TRUE)`,
      [password]
    )
    await adminClient.query(executorHbaProvisioningAssertionSql())
    await adminClient.query(provisioningSql())
    await adminClient.query(executorHbaGuardProvisioningSql())
    await adminClient.query(adoptionIntegrityAttestationProvisioningSql())
    await adminClient.query(provisionedRoleContractAssertionSql())
    await adminClient.query('COMMIT')
  } catch (error) {
    await adminClient.query('ROLLBACK').catch(() => {})
    throw error
  }

  // The executor must be able to reach the database and read the ledger tables
  // the bridge will create. It must NOT be granted anything the contract
  // forbids, so this is CONNECT and nothing else.
  const target = new URL(databaseUrl)
  const databaseName = decodeURIComponent(target.pathname.replace(/^\//u, ''))
  await adminClient.query(
    `GRANT CONNECT ON DATABASE ${quoteIdentifier(databaseName)} TO ${quoteIdentifier(role)}`
  )

  // Schema USAGE, emitted by the runner rather than hand-written here, so the
  // fixture provisions exactly what `provision` would. USAGE alone resolves
  // names; it grants no access to any table. The executor still reaches the
  // ledger only through the SELECT grants the bridge issues as it creates it,
  // and reaches everything else only by deliberately entering an owner role.
  // Granting a schema requires ownership of it, which sara_migration_admin does
  // not have - that is why this is an administrator step and not part of
  // bootstrap.
  await adminClient.query(governedSchemaGrantSql({ executorRole: role }))
  await adminClient.query(definerCrossRlsGrantSql())
  await adminClient.query(definerDocumentParentLookupReadGrantSql())
  await adminClient.query(definerReferenceSeedReadGrantSql())

  // Object adoption: schema privileges for the migration owner and ownership of
  // the historical relations it must alter. This moved out of the apply path
  // because it GRANTs and re-owns, which a non-superuser executor cannot do and
  // which is arrangement rather than application. It runs here as the
  // administrator, exactly as provision would.
  await adminClient.query(migrationOwnerObjectAdoptionSql())
  await adminClient.query(documentParentLookupAdoptionSql())
  await adminClient.query(executorLedgerReadGrantSql())

  const executorUrl = new URL(databaseUrl)
  executorUrl.username = role
  executorUrl.password = password
  const executor = new Client({
    connectionString: executorUrl.toString(),
    application_name: 'sara-shared-forward-fixture-executor-proof',
    connectionTimeoutMillis: 10_000,
    query_timeout: 30_000,
  })
  await executor.connect()
  try {
    // The real contract, over a real non-superuser login. If this passes here it
    // will pass in the runner, because it is the same SQL.
    await executor.query(roleContractAssertionSql())
    const identity = await executor.query(`
      SELECT session_user AS session_role,
             current_user  AS active_role,
             (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = session_user) AS is_superuser
    `)
    const row = identity.rows[0]
    if (row.session_role !== role) fail(`executor login resolved to ${row.session_role}`)
    if (row.is_superuser !== false)
      fail('executor login is a superuser, which the contract forbids')
    return {
      role,
      session_role: row.session_role,
      active_role: row.active_role,
      is_superuser: row.is_superuser,
      memberships: EXECUTOR_MEMBERSHIPS.map((membership) => membership.role),
    }
  } finally {
    await executor.end().catch(() => {})
  }
}

function quoteIdentifier(identifier) {
  if (!/^[a-z_][a-z0-9_]*$/u.test(identifier)) {
    throw new Error(`refusing to quote an unexpected identifier: ${identifier}`)
  }
  return `"${identifier}"`
}

async function connectAdmin(databaseUrl) {
  const client = new Client({
    connectionString: databaseUrl,
    application_name: 'sara-shared-forward-fixture',
    connectionTimeoutMillis: 10_000,
    query_timeout: 900_000,
  })
  await client.connect()
  return client
}

export async function buildComponentsStage({ rootPath, baselineManifestPath, databaseUrl }) {
  const target = validateDatabaseUrl(databaseUrl)
  const image = process.env.SARA_TEST_POSTGRES_IMAGE
  if (typeof image !== 'string' || image === '') {
    fail('SARA_TEST_POSTGRES_IMAGE is required before reviewed live fixture restore')
  }
  const restored = await restoreReviewedLiveFixture({
    rootPath,
    baselineManifestPath,
    databaseUrl,
    image,
  })
  return {
    schema: FIXTURE_SCHEMA,
    stage: 'components',
    target,
    source: 'reviewed-live-schema-only-snapshot',
    omitted_components: OMITTED_COMPONENTS,
    ...restored,
  }
}

export async function buildExecutorStage({ databaseUrl, role, password }) {
  const target = validateDatabaseUrl(databaseUrl)
  const imageDigest = process.env.SARA_TEST_POSTGRES_IMAGE
  if (typeof imageDigest !== 'string' || imageDigest === '') {
    fail('SARA_TEST_POSTGRES_IMAGE is required before executor fixture provisioning')
  }
  const hbaPolicy = isolatedPolicy(databaseUrl, imageDigest)
  await installExecutorHbaContractForTest({
    databaseUrl,
    targetDatabase: target.database,
    docker: hbaPolicy.docker,
    confirm: true,
  })
  const client = await connectAdmin(databaseUrl)
  try {
    await assertControlMarker(client)
    await assertLedgerFreePrecondition(client)
    const executor = await provisionExecutor(client, { role, password, databaseUrl })
    await assertPreV2Baseline(client)
    return {
      schema: FIXTURE_SCHEMA,
      stage: 'executor',
      target,
      forbidden_relations_absent: FORBIDDEN_RELATIONS,
      reviewed_pre_v2_migrations: PRE_V2_MIGRATION_IDS,
      pending_v2_migration: FIRST_V2_MIGRATION_ID,
      executor,
    }
  } finally {
    await client.end().catch(() => {})
  }
}

function parseArguments(argv) {
  const options = {
    root: '',
    baselineManifest: '',
    forwardManifest: PRE_V2_FORWARD_MANIFEST,
    stage: '',
  }
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (typeof value !== 'string' || value.startsWith('--')) fail(`missing value for ${flag}`)
    if (flag === '--root') options.root = value
    else if (flag === '--baseline-manifest') options.baselineManifest = value
    else if (flag === '--forward-manifest') options.forwardManifest = value
    else if (flag === '--stage') options.stage = value
    else fail(`unknown option ${flag}`)
  }
  if (!options.root) fail('--root is required')
  if (!options.baselineManifest) fail('--baseline-manifest is required')
  if (!['components', 'executor'].includes(options.stage)) {
    fail('--stage must be components or executor')
  }
  return options
}

async function main() {
  const options = parseArguments(process.argv.slice(2))
  const databaseUrl = process.env[DATABASE_URL_ENVIRONMENT]
  if (typeof databaseUrl !== 'string' || databaseUrl === '') {
    fail(`${DATABASE_URL_ENVIRONMENT} is required`)
  }

  const result =
    options.stage === 'components'
      ? await buildComponentsStage({
          rootPath: options.root,
          baselineManifestPath: options.baselineManifest,
          databaseUrl,
        })
      : await buildExecutorStage({
          rootPath: options.root,
          baselineManifestPath: options.baselineManifest,
          forwardManifestPath: options.forwardManifest,
          databaseUrl,
          role: process.env.SARA_TEST_EXECUTOR_ROLE ?? MIGRATION_EXECUTOR_ROLE,
          password: process.env.SARA_TEST_EXECUTOR_PASSWORD ?? '',
        })

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}

// Exact path comparison, not endsWith: a sibling named
// prove-<this-file> would otherwise re-run this module's main() on import
// and set a failing exit code inside a passing test.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`[shared-forward-fixture] ERROR: ${error.message}\n`)
    process.exitCode = 1
  })
}
