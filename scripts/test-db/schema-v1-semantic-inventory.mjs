#!/usr/bin/env node

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

import pg from 'pg'

import { parseTargetConfiguration } from '../db-v1/lib.mjs'
import {
  buildInstallationStorageVerificationSql,
  evaluateInstallationStorageFacts,
} from '../db-v1/plugin-installation-storage-template.mjs'
import * as integrationDatabaseModule from '../validation/integration-database.ts'

const integrationDatabase = integrationDatabaseModule.default ?? integrationDatabaseModule
const { assertSafeIntegrationDatabase, verifyIntegrationDatabaseIdentity } = integrationDatabase

const INVENTORY_SCHEMA = 'sara.schema-v1-semantic-inventory.v1'
const PLUGIN_CREATION_AUTHORITY_ROLES = Object.freeze([
  'sara_app',
  'sara_migration_admin',
  'sara_migration_executor',
])
const ALLOWED_UPGRADE_PLATFORM_EXTENSION = Object.freeze({
  name: 'pg_net',
  namespace: 'extensions',
  owner: 'supabase_admin',
  version: '0.19.5',
})
const EXPECTED_INVENTORY_URL = new URL(
  '../../database/schema-v1/semantic-inventory.generated.json',
  import.meta.url
)
const manifest = JSON.parse(
  readFileSync(new URL('../../database/schema-v1/manifest.json', import.meta.url), 'utf8')
)

function pinnedPostgresImage() {
  const reference = manifest?.postgres_image?.reference
  const digest = manifest?.postgres_image?.digest
  assert.match(reference, /^[^\s@]+:[^\s@]+$/u, 'Schema V1 PostgreSQL image reference is invalid')
  assert.match(digest, /^sha256:[0-9a-f]{64}$/u, 'Schema V1 PostgreSQL digest is invalid')
  return `${reference.replace(/:[^/:]+$/u, '')}@${digest}`
}

export function inventoryIncludesPluginPlatform(document) {
  return /^CREATE SCHEMA "plugin_platform";$/mu.test(document.schema_dump)
}

export function assertPluginCreationAuthorityDenied(authority) {
  assert.ok(Array.isArray(authority), 'plugin creation authority catalog is absent')
  assert.deepEqual(
    authority.map((row) => row.name),
    PLUGIN_CREATION_AUTHORITY_ROLES,
    'plugin creation authority roles differ'
  )
  for (const row of authority) {
    assert.equal(row.create_role, false, `${row.name} must remain NOCREATEROLE`)
    assert.equal(row.create_schema, false, `${row.name} must not have database CREATE authority`)
  }
  return authority
}

const DYNAMIC_SCHEMA_PATTERN = /^plugin_i_([0-9a-f]{20})$/u
const DYNAMIC_ROLE_PATTERN = /^plugin_[or]_([0-9a-f]{20})$/u

/**
 * The installations whose storage passed the reviewed template comparator, keyed by the shared
 * 20-hex suffix. Only an instance evaluated ok, with its schema and both roles named exactly by the
 * anchored derivation, is returned; everything else stays drift.
 */
export function validatedPluginInstances(catalog) {
  const validated = new Map()
  for (const instance of catalog.instances ?? []) {
    if (instance?.evaluation?.ok !== true || instance.evaluation.status !== 'ok') continue
    const names = [instance.schema_name, instance.role_name, instance.owner_role_name]
    const suffix = DYNAMIC_SCHEMA_PATTERN.exec(instance.schema_name ?? '')?.[1]
    if (
      suffix === undefined ||
      names.some((name) => typeof name !== 'string' || !name.endsWith(`_${suffix}`)) ||
      instance.role_name !== `plugin_r_${suffix}` ||
      instance.owner_role_name !== `plugin_o_${suffix}`
    ) {
      continue
    }
    validated.set(suffix, Object.freeze(names))
  }
  return validated
}

function pluginInstanceDetails(catalog, names) {
  const suffixes = new Set(
    names.map((name) => (DYNAMIC_SCHEMA_PATTERN.exec(name) ?? DYNAMIC_ROLE_PATTERN.exec(name))?.[1])
  )
  const details = (catalog.instances ?? [])
    .filter((instance) =>
      suffixes.has(DYNAMIC_SCHEMA_PATTERN.exec(instance?.schema_name ?? '')?.[1])
    )
    .flatMap((instance) =>
      (instance?.evaluation?.violations ?? [])
        .slice(0, 5)
        .map((violation) => `${instance.installation_id}: ${violation}`)
    )
  return details.length === 0 ? '' : ` (${details.join('; ')})`
}

export function assertPluginCatalogPhase(expected, catalog) {
  assertPluginCreationAuthorityDenied(catalog.authority)
  const expectedPlatform =
    expected === null
      ? catalog.schemas.includes('plugin_platform')
      : inventoryIncludesPluginPlatform(expected)
  const livePlatform = catalog.schemas.includes('plugin_platform')
  assert.equal(
    livePlatform,
    expectedPlatform,
    'plugin_platform schema differs from expected semantic inventory phase'
  )
  const reservedSchemas = catalog.schemas.filter(
    (name) => name !== 'plugin_platform' && /^(?:plugin_i|plugin_platform)/iu.test(name)
  )
  const dynamicSchemas = reservedSchemas.filter((name) => DYNAMIC_SCHEMA_PATTERN.test(name))
  const malformedSchemas = reservedSchemas.filter((name) => !dynamicSchemas.includes(name))
  const reservedRoles = catalog.roles.filter((name) => /^plugin_[or]/iu.test(name))
  const dynamicRoles = reservedRoles.filter((name) => DYNAMIC_ROLE_PATTERN.test(name))
  const malformedRoles = reservedRoles.filter((name) => !dynamicRoles.includes(name))
  assert.deepEqual(
    malformedSchemas,
    [],
    'malformed or unreviewed dynamic plugin schemas are not supported'
  )
  assert.deepEqual(
    malformedRoles,
    [],
    'malformed or unreviewed dynamic plugin roles are not supported'
  )
  // Each dynamic name is accepted only as part of one installation that the reviewed template
  // comparator validated in full (owner, ACL, relation/constraint/policy/dependency shape, tenant
  // binding, both roles). There is no prefix exemption: an unvalidated name remains drift.
  const validated = validatedPluginInstances(catalog)
  const validatedNames = new Set([...validated.values()].flat())
  const unvalidatedSchemas = dynamicSchemas.filter((name) => !validatedNames.has(name))
  const unvalidatedRoles = dynamicRoles.filter((name) => !validatedNames.has(name))
  assert.deepEqual(
    unvalidatedSchemas,
    [],
    `unreviewed dynamic plugin schemas require a complete reviewed template${pluginInstanceDetails(catalog, unvalidatedSchemas)}`
  )
  assert.deepEqual(
    unvalidatedRoles,
    [],
    `unreviewed dynamic plugin roles require a complete reviewed template${pluginInstanceDetails(catalog, unvalidatedRoles)}`
  )
  const liveNames = new Set([...catalog.schemas, ...catalog.roles])
  for (const names of validated.values()) {
    assert.ok(
      names.every((name) => liveNames.has(name)),
      `validated plugin installation storage is incomplete: ${names.join(', ')}`
    )
  }
  return livePlatform
}

/**
 * The exact role names the static cluster-role comparison excludes: the two roles of every
 * individually validated installation, and nothing matched by prefix.
 */
export function validatedPluginRoleNames(catalog) {
  return Object.freeze(
    [...validatedPluginInstances(catalog).values()]
      .flatMap(([, roleName, ownerRoleName]) => [roleName, ownerRoleName])
      .sort()
  )
}

export function excludeValidatedPluginRoles(contract, roleNames) {
  if (roleNames.length === 0) return contract
  const excluded = new Set(roleNames)
  return {
    ...contract,
    roles: contract.roles.filter((role) => !excluded.has(role.name)),
    memberships: contract.memberships.filter(
      (membership) => !excluded.has(membership.role) && !excluded.has(membership.member)
    ),
    role_settings: contract.role_settings.filter((setting) => !excluded.has(setting.role)),
  }
}

export function buildPinnedPgDumpInvocation(databaseUrl, { includePluginPlatform = false } = {}) {
  const target = new URL(databaseUrl)
  assert.ok(
    target.protocol === 'postgres:' || target.protocol === 'postgresql:',
    'semantic inventory requires PostgreSQL'
  )
  const database = decodeURIComponent(target.pathname.replace(/^\//u, ''))
  assert.ok(database && !database.includes('/'), 'semantic inventory requires one database')
  const environment = {
    ...process.env,
    PGDATABASE: database,
    PGHOST: target.hostname,
    PGPASSWORD: decodeURIComponent(target.password),
    PGPORT: target.port || '5432',
    PGUSER: decodeURIComponent(target.username),
  }
  return {
    executable: 'docker',
    args: [
      'run',
      '--rm',
      '--network=host',
      '--platform=linux/amd64',
      '--env',
      'PGDATABASE',
      '--env',
      'PGHOST',
      '--env',
      'PGPASSWORD',
      '--env',
      'PGPORT',
      '--env',
      'PGUSER',
      '--entrypoint=pg_dump',
      pinnedPostgresImage(),
      '--schema-only',
      '--quote-all-identifiers',
      '--schema=public',
      ...(includePluginPlatform ? ['--schema=plugin_platform'] : []),
      '--exclude-table=public.sara_v1_epoch',
      '--exclude-table=public.sara_test_server_identity',
    ],
    environment,
  }
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function normalizeSchemaDump(value) {
  const normalized = value
    .split(/\r?\n/u)
    .filter(
      (line) =>
        !line.startsWith('\\restrict ') &&
        !line.startsWith('\\unrestrict ') &&
        !line.startsWith('-- Dumped from database version ') &&
        !line.startsWith('-- Dumped by pg_dump version ')
    )
    .map((line) => line.replace(/[ \t]+$/u, ''))
    .join('\n')

  const governanceBlockNames = new Set([
    'sara_schema_v1_status(); Type: FUNCTION; Schema: public',
    'FUNCTION "sara_schema_v1_status"(); Type: ACL; Schema: public',
    'sara_schema_v1_history_prefix_matches(integer, "text"); Type: FUNCTION; Schema: public',
    'FUNCTION "sara_schema_v1_history_prefix_matches"("expected_row_count" integer, "expected_history_sha256" "text"); Type: ACL; Schema: public',
    'sara_schema_v1_origin(); Type: FUNCTION; Schema: public',
    'FUNCTION "sara_schema_v1_origin"(); Type: ACL; Schema: public',
    'sara_test_prove_server_identity(); Type: FUNCTION; Schema: sara_test_identity',
    'FUNCTION "sara_test_prove_server_identity"(); Type: ACL; Schema: sara_test_identity',
  ])
  const applicationBlocks = normalized
    .split(/(?=^--\n-- Name: )/mu)
    .filter((block) => {
      const header = block.match(/^--\n-- Name: (.+?); Owner:/mu)?.[1]
      return header === undefined || !governanceBlockNames.has(header)
    })
    .map((block) => {
      if (!/^--\n-- Name: .+; Type: (?:ACL|DEFAULT ACL);/mu.test(block)) return block
      const lines = block.split('\n')
      const statementIndexes = lines
        .map((line, index) =>
          /^(?:ALTER DEFAULT PRIVILEGES|GRANT|REVOKE)\b/u.test(line) ? index : -1
        )
        .filter((index) => index >= 0)
      const statements = statementIndexes.map((index) => lines[index]).sort()
      for (const [offset, index] of statementIndexes.entries()) lines[index] = statements[offset]
      return lines.join('\n')
    })
  return `${applicationBlocks.join('').trim()}\n`
}

function normalizeComparableDefaultAclOrder(value) {
  const dumpCompleteMarker = '\n--\n-- PostgreSQL database dump complete\n--\n'
  const trailerIndex = value.lastIndexOf(dumpCompleteMarker)
  const body = trailerIndex >= 0 ? value.slice(0, trailerIndex) : value
  const trailer = trailerIndex >= 0 ? value.slice(trailerIndex) : ''
  const blocks = body.split(/(?=^--\n-- Name: )/mu)
  for (let index = 0; index < blocks.length; ) {
    if (!/^--\n-- Name: .+; Type: DEFAULT ACL;/mu.test(blocks[index])) {
      index += 1
      continue
    }
    let end = index + 1
    while (end < blocks.length && /^--\n-- Name: .+; Type: DEFAULT ACL;/mu.test(blocks[end])) {
      end += 1
    }
    const normalized = blocks
      .slice(index, end)
      .map((block) => block.trimEnd())
      .sort()
      .map(
        (block, offset, group) =>
          `${block}${offset < group.length - 1 || end < blocks.length ? '\n\n\n' : '\n\n'}`
      )
    blocks.splice(index, end - index, ...normalized)
    index += normalized.length
  }
  return `${blocks.join('')}${trailer}`
}

function comparableInventoryPayload(document) {
  assert.equal(document?.schema, INVENTORY_SCHEMA, 'unsupported semantic inventory schema')
  assert.equal(typeof document.schema_dump, 'string', 'semantic inventory schema dump is absent')
  assert.ok(
    document.cluster_contract !== null && typeof document.cluster_contract === 'object',
    'semantic inventory cluster contract is absent'
  )
  const { platform_extensions: platformExtensions = [], ...applicationClusterContract } =
    document.cluster_contract
  assert.ok(Array.isArray(platformExtensions), 'semantic inventory platform extensions are invalid')
  assert.ok(Array.isArray(applicationClusterContract.roles), 'semantic inventory roles are invalid')
  const normalizedRoles = applicationClusterContract.roles.map((role) => ({
    ...role,
    valid_until:
      role.valid_until === null || role.valid_until === 'infinity' ? null : role.valid_until,
  }))
  return {
    schema: document.schema,
    schema_dump: document.schema_dump,
    cluster_contract: {
      ...applicationClusterContract,
      platform_extensions: platformExtensions.filter(
        (row) => !isDeepStrictEqual(row, ALLOWED_UPGRADE_PLATFORM_EXTENSION)
      ),
      roles: normalizedRoles,
    },
  }
}

export function semanticInventorySha256(document) {
  return sha256(JSON.stringify(comparableInventoryPayload(document)))
}

export function semanticInventoryDocumentSha256(document) {
  return sha256(
    JSON.stringify({
      schema: document.schema,
      schema_dump: document.schema_dump,
      cluster_contract: document.cluster_contract,
      semantic_inventory_sha256: document.semantic_inventory_sha256,
    })
  )
}

export function finalizeSemanticInventory(document) {
  assert.deepEqual(
    Object.keys(document ?? {}).sort(),
    ['cluster_contract', 'schema', 'schema_dump'],
    'semantic inventory payload keys differ'
  )
  const signedDocument = {
    ...document,
    semantic_inventory_sha256: semanticInventorySha256(document),
  }
  return Object.freeze({
    ...signedDocument,
    sha256: semanticInventoryDocumentSha256(signedDocument),
  })
}

export function validateSemanticInventory(document) {
  assert.deepEqual(
    Object.keys(document ?? {}).sort(),
    ['cluster_contract', 'schema', 'schema_dump', 'semantic_inventory_sha256', 'sha256'],
    'semantic inventory document keys differ'
  )
  assert.match(
    document.semantic_inventory_sha256,
    /^[0-9a-f]{64}$/u,
    'semantic inventory comparison digest is malformed'
  )
  assert.match(document.sha256, /^[0-9a-f]{64}$/u, 'semantic inventory digest is malformed')
  assert.equal(
    document.semantic_inventory_sha256,
    semanticInventorySha256(document),
    'semantic inventory comparison digest differs'
  )
  assert.equal(
    document.sha256,
    semanticInventoryDocumentSha256(document),
    'semantic inventory full-document self-digest differs'
  )
  return document
}

export function comparableInventory(document) {
  validateSemanticInventory(document)
  return comparableInventoryPayload(document)
}

export function platformExtensionDifferences(fresh, upgrade) {
  const freshRows = fresh.cluster_contract.platform_extensions ?? []
  const upgradeRows = upgrade.cluster_contract.platform_extensions ?? []
  const freshKeys = new Set(freshRows.map((row) => JSON.stringify(row)))
  const upgradeKeys = new Set(upgradeRows.map((row) => JSON.stringify(row)))
  return {
    fresh_only: freshRows.filter((row) => !upgradeKeys.has(JSON.stringify(row))),
    upgrade_only: upgradeRows.filter((row) => !freshKeys.has(JSON.stringify(row))),
  }
}

export function parseCompareArguments(arguments_) {
  const allowed = new Set(['--fresh', '--upgrade', '--platform-variance'])
  const values = new Map()
  for (let index = 0; index < arguments_.length; index += 2) {
    const name = arguments_[index]
    const value = arguments_[index + 1]
    if (!allowed.has(name) || values.has(name) || !value || value.startsWith('--')) {
      throw new Error(
        'compare requires exact, non-duplicated --fresh, --upgrade, and --platform-variance options'
      )
    }
    values.set(name, value)
  }
  if (values.size !== allowed.size) {
    throw new Error(
      'compare requires exact, non-duplicated --fresh, --upgrade, and --platform-variance options'
    )
  }
  return Object.freeze({
    freshPath: values.get('--fresh'),
    platformVariance: values.get('--platform-variance'),
    upgradePath: values.get('--upgrade'),
  })
}

export function compareInventories(fresh, upgrade, { platformVariance } = {}) {
  assert.ok(
    platformVariance === 'exact' || platformVariance === 'upgrade-pg-net-0.19.5',
    'semantic comparison requires an explicit supported platform variance mode'
  )
  validateSemanticInventory(fresh)
  validateSemanticInventory(upgrade)
  assert.equal(
    inventoryIncludesPluginPlatform(upgrade),
    inventoryIncludesPluginPlatform(fresh),
    'plugin_platform schema differs from expected semantic inventory phase'
  )
  const platformDifferences = platformExtensionDifferences(fresh, upgrade)
  assert.deepEqual(
    platformDifferences,
    platformVariance === 'exact'
      ? { fresh_only: [], upgrade_only: [] }
      : { fresh_only: [], upgrade_only: [ALLOWED_UPGRADE_PLATFORM_EXTENSION] },
    platformVariance === 'exact'
      ? 'Schema V1 exact comparison permits no platform extension variance'
      : 'Schema V1 permits only the measured Upgrade-only pg_net 0.19.5 platform variance'
  )
  const freshComparable = comparableInventory(fresh)
  const upgradeComparable = comparableInventory(upgrade)
  assert.deepEqual(
    {
      ...upgradeComparable,
      schema_dump: normalizeComparableDefaultAclOrder(upgradeComparable.schema_dump),
    },
    {
      ...freshComparable,
      schema_dump: normalizeComparableDefaultAclOrder(freshComparable.schema_dump),
    },
    'Schema V1 Fresh and Upgrade differ in schema, owners, ACLs, roles, memberships, or extensions'
  )
  return sha256(JSON.stringify(freshComparable))
}

export function platformVarianceForOrigin(origin) {
  if (origin === 'fresh') return 'exact'
  if (origin === 'adopted') return 'upgrade-pg-net-0.19.5'
  throw new Error('Schema V1 origin is absent or unsupported')
}

export const CLUSTER_CONTRACT_SQL = `
      SELECT jsonb_build_object(
        'database', jsonb_build_object(
          'owner', pg_catalog.pg_get_userbyid(database_record.datdba),
          'acl', COALESCE(
            (SELECT jsonb_agg(entry::text ORDER BY entry::text)
               FROM unnest(COALESCE(database_record.datacl, ARRAY[]::aclitem[])) AS entry),
            '[]'::jsonb
          )
        ),
        'extensions', COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object(
              'name', extension_record.extname,
              'namespace', namespace.nspname,
              'owner', pg_catalog.pg_get_userbyid(extension_record.extowner),
              'version', extension_record.extversion
            ) ORDER BY extension_record.extname
          )
          FROM pg_catalog.pg_extension AS extension_record
          JOIN pg_catalog.pg_namespace AS namespace
            ON namespace.oid = extension_record.extnamespace
          WHERE extension_record.extname = ANY (
            ARRAY['btree_gist', 'pageinspect', 'pgcrypto', 'unaccent', 'uuid-ossp', 'vector']
          )
        ), '[]'::jsonb),
        'platform_extensions', COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object(
              'name', extension_record.extname,
              'namespace', namespace.nspname,
              'owner', pg_catalog.pg_get_userbyid(extension_record.extowner),
              'version', extension_record.extversion
            ) ORDER BY extension_record.extname
          )
          FROM pg_catalog.pg_extension AS extension_record
          JOIN pg_catalog.pg_namespace AS namespace
            ON namespace.oid = extension_record.extnamespace
          WHERE extension_record.extname <> ALL (
            ARRAY['btree_gist', 'pageinspect', 'pgcrypto', 'unaccent', 'uuid-ossp', 'vector']
          )
        ), '[]'::jsonb),
        'roles', COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object(
              'name', role_record.rolname,
              'superuser', role_record.rolsuper,
              'inherit', role_record.rolinherit,
              'create_role', role_record.rolcreaterole,
              'create_database', role_record.rolcreatedb,
              'login', role_record.rolcanlogin,
              'replication', role_record.rolreplication,
              'bypass_rls', role_record.rolbypassrls,
              'connection_limit', role_record.rolconnlimit,
              'valid_until', role_record.rolvaliduntil
            ) ORDER BY role_record.rolname
          )
          FROM pg_catalog.pg_roles AS role_record
          WHERE role_record.rolname !~ '^pg_'
        ), '[]'::jsonb),
        'memberships', COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object(
              'role', role_record.rolname,
              'member', member_record.rolname,
              'grantor', grantor_record.rolname,
              'admin_option', membership.admin_option
            ) ORDER BY role_record.rolname, member_record.rolname, grantor_record.rolname
          )
          FROM pg_catalog.pg_auth_members AS membership
          JOIN pg_catalog.pg_roles AS role_record ON role_record.oid = membership.roleid
          JOIN pg_catalog.pg_roles AS member_record ON member_record.oid = membership.member
          JOIN pg_catalog.pg_roles AS grantor_record ON grantor_record.oid = membership.grantor
          WHERE role_record.rolname !~ '^pg_' AND member_record.rolname !~ '^pg_'
        ), '[]'::jsonb),
        'role_settings', COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object(
              'role', role_record.rolname,
              'settings', settings.setconfig
            ) ORDER BY role_record.rolname, settings.setconfig::text
          )
          FROM pg_catalog.pg_db_role_setting AS settings
          JOIN pg_catalog.pg_roles AS role_record ON role_record.oid = settings.setrole
          WHERE settings.setdatabase IN (0, (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))
            AND role_record.rolname !~ '^pg_'
        ), '[]'::jsonb)
      ) AS contract
      FROM pg_catalog.pg_database AS database_record
      WHERE database_record.datname = current_database()
    `

async function captureClusterContract(databaseUrl, password) {
  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5_000,
    ...(password === undefined ? {} : { password }),
  })
  try {
    await client.connect()
    const result = await client.query(CLUSTER_CONTRACT_SQL)
    assert.equal(result.rowCount, 1, 'database catalog contract was not returned exactly once')
    return result.rows[0].contract
  } finally {
    await client.end().catch(() => undefined)
  }
}

/**
 * Read the plugin catalog phase facts over one open client, including the reviewed template
 * evaluation of every installation that owns a dynamic name. Exported so a disposable proof can
 * evaluate inside its own (rolled-back) transaction.
 */
export async function readPluginCatalog(client) {
  const [schemas, roles, authority] = [
    await client.query('SELECT nspname AS name FROM pg_catalog.pg_namespace ORDER BY nspname'),
    await client.query('SELECT rolname AS name FROM pg_catalog.pg_roles ORDER BY rolname'),
    await client.query(
      `
        SELECT
          role_record.rolname AS name,
          role_record.rolcreaterole AS create_role,
          pg_catalog.has_database_privilege(
            role_record.oid,
            database_record.oid,
            'CREATE'
          ) AS create_schema
        FROM pg_catalog.pg_roles AS role_record
        CROSS JOIN pg_catalog.pg_database AS database_record
        WHERE role_record.rolname = ANY ($1::text[])
          AND database_record.datname = current_database()
        ORDER BY role_record.rolname
      `,
      [PLUGIN_CREATION_AUTHORITY_ROLES]
    ),
  ]
  const schemaNames = schemas.rows.map((row) => row.name)
  const roleNames = roles.rows.map((row) => row.name)
  const suffixes = [
    ...new Set(
      [
        ...schemaNames.map((name) => DYNAMIC_SCHEMA_PATTERN.exec(name)?.[1]),
        ...roleNames.map((name) => DYNAMIC_ROLE_PATTERN.exec(name)?.[1]),
      ].filter((suffix) => suffix !== undefined)
    ),
  ].sort()
  const instances = []
  if (suffixes.length > 0) {
    const controlPlane = await client.query(
      "SELECT pg_catalog.to_regclass('public.plugin_installation') IS NOT NULL AS present"
    )
    for (const suffix of suffixes) {
      const bindings = controlPlane.rows[0]?.present
        ? (
            await client.query(
              `SELECT id::text AS installation_id
                 FROM public.plugin_installation
                WHERE storage_schema = $1 OR storage_role = $2
                ORDER BY id`,
              [`plugin_i_${suffix}`, `plugin_r_${suffix}`]
            )
          ).rows
        : []
      if (bindings.length !== 1) {
        instances.push({
          installation_id: null,
          schema_name: `plugin_i_${suffix}`,
          role_name: `plugin_r_${suffix}`,
          owner_role_name: `plugin_o_${suffix}`,
          evaluation: {
            ok: false,
            status: 'violation',
            violations: [`expected one control-plane binding, observed ${bindings.length}`],
          },
        })
        continue
      }
      const installationId = bindings[0].installation_id
      const facts = await client.query(buildInstallationStorageVerificationSql({ installationId }))
      const evaluation =
        facts.rowCount === 1
          ? evaluateInstallationStorageFacts(facts.rows[0], { installationId })
          : { ok: false, status: 'violation', violations: ['facts were not returned exactly once'] }
      instances.push({
        installation_id: installationId,
        schema_name: facts.rows[0]?.schema_name ?? null,
        role_name: facts.rows[0]?.role_name ?? null,
        owner_role_name: facts.rows[0]?.owner_role_name ?? null,
        evaluation,
      })
    }
  }
  return {
    authority: authority.rows,
    schemas: schemaNames,
    roles: roleNames,
    instances,
  }
}

async function capturePluginCatalog(databaseUrl, password) {
  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5_000,
    ...(password === undefined ? {} : { password }),
  })
  try {
    await client.connect()
    return await readPluginCatalog(client)
  } finally {
    await client.end().catch(() => undefined)
  }
}

export async function captureDocument(databaseUrl, password, expected = null) {
  const credentialUrl = new URL(databaseUrl)
  if (password !== undefined) credentialUrl.password = password
  if (expected !== null) validateSemanticInventory(expected)
  const pluginCatalog = await capturePluginCatalog(databaseUrl, password)
  const includePluginPlatform = assertPluginCatalogPhase(expected, pluginCatalog)
  const excludedPluginRoles = validatedPluginRoleNames(pluginCatalog)
  const invocation = buildPinnedPgDumpInvocation(credentialUrl.toString(), {
    includePluginPlatform,
  })
  const schemaDump = normalizeSchemaDump(
    execFileSync(invocation.executable, invocation.args, {
      encoding: 'utf8',
      env: invocation.environment,
      maxBuffer: 64 * 1024 * 1024,
    })
  )
  const clusterContract = excludeValidatedPluginRoles(
    await captureClusterContract(databaseUrl, password),
    excludedPluginRoles
  )
  const recheckedPluginCatalog = await capturePluginCatalog(databaseUrl, password)
  assert.equal(
    assertPluginCatalogPhase(expected, recheckedPluginCatalog),
    includePluginPlatform,
    'plugin catalog changed during semantic inventory capture'
  )
  assert.deepEqual(
    validatedPluginRoleNames(recheckedPluginCatalog),
    excludedPluginRoles,
    'plugin catalog changed during semantic inventory capture'
  )
  return {
    schema: INVENTORY_SCHEMA,
    schema_dump: schemaDump,
    cluster_contract: clusterContract,
  }
}

async function capture(outputPath) {
  const environment = { ...process.env, SARA_INTEGRATION_TESTS: '1' }
  const database = assertSafeIntegrationDatabase(environment)
  await verifyIntegrationDatabaseIdentity(database, environment)
  const document = finalizeSemanticInventory(await captureDocument(database.url))
  writeFileSync(outputPath, `${JSON.stringify(document, null, 2)}\n`)
  process.stdout.write(`${JSON.stringify({ schema: INVENTORY_SCHEMA, sha256: document.sha256 })}\n`)
}

async function drift() {
  execFileSync(
    process.execPath,
    [new URL('../db-v1/cli.mjs', import.meta.url).pathname, 'verify'],
    {
      env: process.env,
      stdio: 'inherit',
    }
  )
  const target = parseTargetConfiguration(process.env)
  const originClient = new pg.Client({
    connectionString: target.connectionString,
    connectionTimeoutMillis: 5_000,
    password: target.password,
  })
  await originClient.connect()
  let origin
  try {
    const result = await originClient.query('SELECT public.sara_schema_v1_origin() AS origin')
    assert.equal(result.rowCount, 1, 'Schema V1 origin proof was not returned exactly once')
    origin = result.rows[0]?.origin
  } finally {
    await originClient.end().catch(() => undefined)
  }
  const expected = readInventory(EXPECTED_INVENTORY_URL)
  const observed = finalizeSemanticInventory(
    await captureDocument(target.connectionString, target.password, expected)
  )
  const digest = compareInventories(expected, observed, {
    platformVariance: platformVarianceForOrigin(origin),
  })
  process.stdout.write(
    `${JSON.stringify({ schema: INVENTORY_SCHEMA, drift: false, sha256: digest })}\n`
  )
}

function readInventory(path) {
  return validateSemanticInventory(JSON.parse(readFileSync(path, 'utf8')))
}

async function main() {
  const [command, ...arguments_] = process.argv.slice(2)
  if (command === 'capture') {
    const outputIndex = arguments_.indexOf('--output')
    const outputPath = outputIndex >= 0 ? arguments_[outputIndex + 1] : undefined
    if (!outputPath) throw new Error('capture requires --output <path>')
    await capture(outputPath)
    return
  }
  if (command === 'compare') {
    const { freshPath, platformVariance, upgradePath } = parseCompareArguments(arguments_)
    const fresh = readInventory(freshPath)
    const upgrade = readInventory(upgradePath)
    const digest = compareInventories(fresh, upgrade, { platformVariance })
    process.stdout.write(
      `${JSON.stringify({
        schema: INVENTORY_SCHEMA,
        equivalent: true,
        platform_extension_differences: platformExtensionDifferences(fresh, upgrade),
        sha256: digest,
      })}\n`
    )
    return
  }
  if (command === 'drift') {
    if (arguments_.length !== 0) throw new Error('drift accepts no arguments')
    await drift()
    return
  }
  throw new Error(
    'usage: schema-v1-semantic-inventory.mjs capture --output <path> | compare --fresh <path> --upgrade <path> --platform-variance <exact|upgrade-pg-net-0.19.5> | drift'
  )
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  void main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
