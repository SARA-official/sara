import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  assertPluginCatalogPhase,
  assertPluginCreationAuthorityDenied,
  buildPinnedPgDumpInvocation,
  comparableInventory,
  compareInventories,
  excludeValidatedPluginRoles,
  finalizeSemanticInventory,
  inventoryIncludesPluginPlatform,
  normalizeSchemaDump,
  parseCompareArguments,
  platformExtensionDifferences,
  platformVarianceForOrigin,
  semanticInventorySha256,
  validateSemanticInventory,
  validatedPluginInstances,
  validatedPluginRoleNames,
} from './schema-v1-semantic-inventory.mjs'

const inventoryPayload = {
  schema: 'sara.schema-v1-semantic-inventory.v1',
  schema_dump: 'CREATE TABLE "public"."example" ();\n',
  cluster_contract: {
    database: { owner: 'supabase_admin', acl: [] },
    extensions: [],
    platform_extensions: [],
    memberships: [],
    role_settings: [],
    roles: [],
  },
}
const inventory = finalizeSemanticInventory(inventoryPayload)
const deniedPluginCreationAuthority = () => [
  { name: 'sara_app', create_role: false, create_schema: false },
  { name: 'sara_migration_admin', create_role: false, create_schema: false },
  { name: 'sara_migration_executor', create_role: false, create_schema: false },
]
const pluginCatalog = ({
  authority = deniedPluginCreationAuthority(),
  roles = [],
  schemas = [],
  instances = [],
} = {}) => ({ authority, roles, schemas, instances })
const SUFFIX = 'f708eedeca9b30b49160'
const OTHER_SUFFIX = '0123456789abcdef0123'
const instance = (suffix = SUFFIX, evaluation = { ok: true, status: 'ok', violations: [] }) => ({
  installation_id: '5b1c3f2e-8a4d-4c6b-9e2f-0a1b2c3d4e5f',
  schema_name: `plugin_i_${suffix}`,
  role_name: `plugin_r_${suffix}`,
  owner_role_name: `plugin_o_${suffix}`,
  evaluation,
})
const instanceCatalog = ({ instances = [instance()], extraSchemas = [], extraRoles = [] } = {}) =>
  pluginCatalog({
    schemas: ['plugin_platform', `plugin_i_${SUFFIX}`, ...extraSchemas],
    roles: ['sara_app', `plugin_o_${SUFFIX}`, `plugin_r_${SUFFIX}`, ...extraRoles],
    instances,
  })
const resign = (document) => {
  const { semantic_inventory_sha256: ignoredSemantic, sha256: ignoredSelf, ...payload } = document
  return finalizeSemanticInventory(payload)
}

test('the committed semantic inventory has a current self-digest', () => {
  const committed = JSON.parse(
    readFileSync(
      new URL('../../database/schema-v1/semantic-inventory.generated.json', import.meta.url),
      'utf8'
    )
  )
  assert.equal(validateSemanticInventory(committed), committed)
})

test('normalization removes only pg_dump invocation noise', () => {
  assert.equal(
    normalizeSchemaDump(`-- PostgreSQL database dump
-- Dumped from database version 15.8
-- Dumped by pg_dump version 17.2
\\restrict random-token
CREATE TABLE "public"."example" ();   
\\unrestrict random-token
`),
    '-- PostgreSQL database dump\nCREATE TABLE "public"."example" ();\n'
  )
})

test('normalization omits only exact Schema V1 governance and test identity blocks', () => {
  assert.equal(
    normalizeSchemaDump(`-- PostgreSQL database dump
--
-- Name: sara_schema_v1_status(); Type: FUNCTION; Schema: public; Owner: sara_migration_admin
--
CREATE FUNCTION "public"."sara_schema_v1_status"() RETURNS void AS 'x';
--
-- Name: sara_schema_v1_history_prefix_matches(integer, "text"); Type: FUNCTION; Schema: public; Owner: sara_migration_admin
--
CREATE FUNCTION "public"."sara_schema_v1_history_prefix_matches"("expected_row_count" integer, "expected_history_sha256" "text") RETURNS boolean AS 'x';
--
-- Name: FUNCTION "sara_schema_v1_history_prefix_matches"("expected_row_count" integer, "expected_history_sha256" "text"); Type: ACL; Schema: public; Owner: sara_migration_admin
--
GRANT ALL ON FUNCTION "public"."sara_schema_v1_history_prefix_matches"("expected_row_count" integer, "expected_history_sha256" "text") TO "sara_app";
--
-- Name: sara_schema_v1_origin(); Type: FUNCTION; Schema: public; Owner: sara_migration_admin
--
CREATE FUNCTION "public"."sara_schema_v1_origin"() RETURNS text AS 'x';
--
-- Name: FUNCTION "sara_schema_v1_origin"(); Type: ACL; Schema: public; Owner: sara_migration_admin
--
GRANT ALL ON FUNCTION "public"."sara_schema_v1_origin"() TO "sara_migration_executor";
--
-- Name: sara_schema_v1_status_extra(); Type: FUNCTION; Schema: public; Owner: postgres
--
CREATE FUNCTION "public"."sara_schema_v1_status_extra"() RETURNS void AS 'x';
--
-- Name: FUNCTION "sara_test_prove_server_identity"(); Type: ACL; Schema: sara_test_identity; Owner: supabase_admin
--
GRANT ALL ON FUNCTION "sara_test_identity"."sara_test_prove_server_identity"() TO "postgres";
--
-- Name: application_table; Type: TABLE; Schema: public; Owner: postgres
--
CREATE TABLE "public"."application_table" ();
`),
    `-- PostgreSQL database dump
--
-- Name: sara_schema_v1_status_extra(); Type: FUNCTION; Schema: public; Owner: postgres
--
CREATE FUNCTION "public"."sara_schema_v1_status_extra"() RETURNS void AS 'x';
--
-- Name: application_table; Type: TABLE; Schema: public; Owner: postgres
--
CREATE TABLE "public"."application_table" ();
`
  )
})

test('normalization sorts statements only within ACL blocks', () => {
  assert.equal(
    normalizeSchemaDump(`--
-- Name: TABLE "example"; Type: ACL; Schema: public; Owner: postgres
--
GRANT SELECT ON TABLE "public"."example" TO "z";
GRANT SELECT ON TABLE "public"."example" TO "a";
--
-- Name: body(); Type: FUNCTION; Schema: public; Owner: postgres
--
SELECT 'z';
SELECT 'a';
`),
    `--
-- Name: TABLE "example"; Type: ACL; Schema: public; Owner: postgres
--
GRANT SELECT ON TABLE "public"."example" TO "a";
GRANT SELECT ON TABLE "public"."example" TO "z";
--
-- Name: body(); Type: FUNCTION; Schema: public; Owner: postgres
--
SELECT 'z';
SELECT 'a';
`
  )
})

test('schema capture uses the digest-pinned PostgreSQL container without credentials in arguments', () => {
  const invocation = buildPinnedPgDumpInvocation(
    'postgresql://supabase_admin:private-secret@127.0.0.1:25432/sara_test_run_1'
  )
  assert.equal(invocation.executable, 'docker')
  assert.match(invocation.args.join(' '), /@sha256:[0-9a-f]{64}/u)
  assert.match(invocation.args.join(' '), /--entrypoint=pg_dump/u)
  assert.ok(invocation.args.includes('--schema=public'))
  assert.ok(invocation.args.includes('--exclude-table=public.sara_v1_epoch'))
  assert.ok(invocation.args.includes('--exclude-table=public.sara_test_server_identity'))
  assert.ok(!invocation.args.includes('--schema=sara_migrations'))
  assert.doesNotMatch(invocation.args.join(' '), /private-secret|--dbname/u)
  assert.equal(invocation.environment.PGPASSWORD, 'private-secret')
})

test('checked-in inventory phase selects public-only or public plus plugin_platform dump', () => {
  const databaseUrl = 'postgresql://supabase_admin:private-secret@127.0.0.1:25432/sara_test_run_1'
  const preW1 = { ...inventory, schema_dump: 'CREATE TABLE "public"."example" ();\n' }
  const postW1 = {
    ...inventory,
    schema_dump: 'CREATE SCHEMA "plugin_platform";\nCREATE TABLE "public"."example" ();\n',
  }
  assert.equal(inventoryIncludesPluginPlatform(preW1), false)
  assert.equal(inventoryIncludesPluginPlatform(postW1), true)
  assert.equal(assertPluginCatalogPhase(preW1, pluginCatalog()), false)
  assert.equal(
    assertPluginCatalogPhase(postW1, pluginCatalog({ schemas: ['plugin_platform'] })),
    true
  )
  assert.deepEqual(
    buildPinnedPgDumpInvocation(databaseUrl).args.filter((arg) => arg.startsWith('--schema=')),
    ['--schema=public']
  )
  assert.deepEqual(
    buildPinnedPgDumpInvocation(databaseUrl, { includePluginPlatform: true }).args.filter((arg) =>
      arg.startsWith('--schema=')
    ),
    ['--schema=public', '--schema=plugin_platform']
  )
})

test('plugin catalog phase rejects unexpected presence, absence, and every unreviewed dynamic member', () => {
  const postW1 = resign({
    ...inventory,
    schema_dump: 'CREATE SCHEMA "plugin_platform";\nCREATE TABLE "public"."example" ();\n',
  })
  assert.throws(
    () => assertPluginCatalogPhase(inventory, pluginCatalog({ schemas: ['plugin_platform'] })),
    /schema differs from expected semantic inventory phase/u
  )
  assert.throws(
    () => assertPluginCatalogPhase(postW1, pluginCatalog()),
    /schema differs from expected semantic inventory phase/u
  )
  for (const name of [
    'plugin_i_0123456789abcdef0123',
    'plugin_i_bad',
    'plugin_i',
    'Plugin_I_0123456789abcdef0123',
    'plugin_platform_extra',
  ]) {
    assert.throws(
      () => assertPluginCatalogPhase(inventory, pluginCatalog({ schemas: [name] })),
      /unreviewed dynamic plugin schemas/u
    )
  }
  for (const name of [
    'plugin_r_0123456789abcdef0123',
    'plugin_r_bad',
    'plugin_r',
    'Plugin_R_0123456789abcdef0123',
    'plugin_o_0123456789abcdef0123',
    'plugin_o_bad',
    'plugin_o',
    'Plugin_O_0123456789abcdef0123',
    'plugin_owner',
  ]) {
    assert.throws(
      () =>
        assertPluginCatalogPhase(
          postW1,
          pluginCatalog({ schemas: ['plugin_platform'], roles: [name] })
        ),
      /unreviewed dynamic plugin roles/u
    )
  }
})

test('plugin creation authority remains denied to application and migration roles', () => {
  const denied = deniedPluginCreationAuthority()
  assert.equal(assertPluginCreationAuthorityDenied(denied), denied)

  for (const [roleName, field, message] of [
    ['sara_app', 'create_schema', /sara_app must not have database CREATE authority/u],
    ['sara_app', 'create_role', /sara_app must remain NOCREATEROLE/u],
    [
      'sara_migration_admin',
      'create_schema',
      /sara_migration_admin must not have database CREATE authority/u,
    ],
    ['sara_migration_admin', 'create_role', /sara_migration_admin must remain NOCREATEROLE/u],
    [
      'sara_migration_executor',
      'create_schema',
      /sara_migration_executor must not have database CREATE authority/u,
    ],
    ['sara_migration_executor', 'create_role', /sara_migration_executor must remain NOCREATEROLE/u],
  ]) {
    const expanded = deniedPluginCreationAuthority()
    expanded.find((row) => row.name === roleName)[field] = true
    assert.throws(() => assertPluginCreationAuthorityDenied(expanded), message)
  }

  assert.throws(
    () => assertPluginCreationAuthorityDenied(denied.slice(0, 1)),
    /plugin creation authority roles differ/u
  )
  assert.throws(
    () =>
      assertPluginCreationAuthorityDenied(
        denied.filter((row) => row.name !== 'sara_migration_executor')
      ),
    /plugin creation authority roles differ/u
  )
})

test('rechecking the catalog catches plugin name-set changes across a schema dump', () => {
  const preW1Catalog = pluginCatalog()
  assert.equal(assertPluginCatalogPhase(inventory, preW1Catalog), false)
  assert.throws(
    () => assertPluginCatalogPhase(inventory, pluginCatalog({ schemas: ['plugin_platform'] })),
    /schema differs from expected semantic inventory phase/u
  )
  assert.throws(
    () => assertPluginCatalogPhase(inventory, pluginCatalog({ roles: ['plugin_r_new'] })),
    /unreviewed dynamic plugin roles/u
  )

  const postW1 = resign({
    ...inventory,
    schema_dump: 'CREATE SCHEMA "plugin_platform";\nCREATE TABLE "public"."example" ();\n',
  })
  assert.equal(
    assertPluginCatalogPhase(postW1, pluginCatalog({ schemas: ['plugin_platform'] })),
    true
  )
  assert.throws(
    () => assertPluginCatalogPhase(postW1, pluginCatalog()),
    /schema differs from expected semantic inventory phase/u
  )
  assert.throws(
    () =>
      assertPluginCatalogPhase(
        postW1,
        pluginCatalog({ schemas: ['plugin_platform', 'plugin_i_new'] })
      ),
    /unreviewed dynamic plugin schemas/u
  )
})

test('post-W1 comparison rejects missing plugin_platform and retains public drift detection', () => {
  const postW1 = resign({
    ...inventory,
    schema_dump: 'CREATE SCHEMA "plugin_platform";\nCREATE TABLE "public"."example" ();\n',
  })
  assert.match(compareInventories(postW1, postW1, { platformVariance: 'exact' }), /^[0-9a-f]{64}$/u)
  const adopted = structuredClone(postW1)
  adopted.cluster_contract.platform_extensions = [
    { name: 'pg_net', namespace: 'extensions', owner: 'supabase_admin', version: '0.19.5' },
  ]
  assert.match(
    compareInventories(postW1, resign(adopted), {
      platformVariance: 'upgrade-pg-net-0.19.5',
    }),
    /^[0-9a-f]{64}$/u
  )
  assert.throws(
    () => compareInventories(postW1, inventory, { platformVariance: 'exact' }),
    /schema differs from expected semantic inventory phase/u
  )
  const publicDrift = resign({
    ...postW1,
    schema_dump: postW1.schema_dump.replace('"example"', '"other"'),
  })
  assert.throws(
    () => compareInventories(postW1, publicDrift, { platformVariance: 'exact' }),
    /Fresh and Upgrade differ/u
  )
})

test('comparison proves exact semantic equivalence with validated capture metadata', () => {
  const withPlatformVariance = structuredClone(inventory)
  withPlatformVariance.cluster_contract.platform_extensions = [
    {
      name: 'pg_net',
      namespace: 'extensions',
      owner: 'supabase_admin',
      version: '0.19.5',
    },
  ]
  assert.match(
    compareInventories(inventory, resign(withPlatformVariance), {
      platformVariance: 'upgrade-pg-net-0.19.5',
    }),
    /^[0-9a-f]{64}$/u
  )
  assert.deepEqual(Object.keys(comparableInventory(inventory)), [
    'schema',
    'schema_dump',
    'cluster_contract',
  ])
})

test('comparison recognizes only the exact allowed platform row independent of jsonb key order', () => {
  const reorderedAllowedUpgrade = structuredClone(inventory)
  reorderedAllowedUpgrade.cluster_contract.platform_extensions = [
    {
      name: 'pg_net',
      owner: 'supabase_admin',
      version: '0.19.5',
      namespace: 'extensions',
    },
  ]
  assert.match(
    compareInventories(inventory, resign(reorderedAllowedUpgrade), {
      platformVariance: 'upgrade-pg-net-0.19.5',
    }),
    /^[0-9a-f]{64}$/u
  )

  const nearlyAllowedUpgrade = structuredClone(reorderedAllowedUpgrade)
  nearlyAllowedUpgrade.cluster_contract.platform_extensions[0].version = '0.19.4'
  assert.throws(
    () =>
      compareInventories(inventory, resign(nearlyAllowedUpgrade), {
        platformVariance: 'upgrade-pg-net-0.19.5',
      }),
    /permits only the measured Upgrade-only pg_net 0\.19\.5/u
  )

  const unknownVariance = structuredClone(reorderedAllowedUpgrade)
  unknownVariance.cluster_contract.platform_extensions[0].unexpected = true
  assert.throws(
    () =>
      compareInventories(inventory, resign(unknownVariance), {
        platformVariance: 'upgrade-pg-net-0.19.5',
      }),
    /permits only the measured Upgrade-only pg_net 0\.19\.5/u
  )
})

test('comparison ignores only ordering between contiguous equivalent default ACL blocks', () => {
  const firstDefaultAcl = `--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: public; Owner: postgres
--

ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "sara_app";
`
  const secondDefaultAcl = `--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: public; Owner: postgres
--

ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT SELECT ON TABLES TO "sara_app";
`
  const dumpComplete = `
--
-- PostgreSQL database dump complete
--
`
  const fresh = structuredClone(inventory)
  fresh.schema_dump = `${firstDefaultAcl}${secondDefaultAcl}${dumpComplete}`
  const upgrade = structuredClone(fresh)
  upgrade.schema_dump = `${secondDefaultAcl}${firstDefaultAcl}${dumpComplete}`
  assert.match(
    compareInventories(resign(fresh), resign(upgrade), { platformVariance: 'exact' }),
    /^[0-9a-f]{64}$/u
  )

  const semanticDrift = structuredClone(upgrade)
  semanticDrift.schema_dump = semanticDrift.schema_dump.replace('GRANT SELECT', 'GRANT UPDATE')
  assert.throws(
    () => compareInventories(resign(fresh), resign(semanticDrift), { platformVariance: 'exact' }),
    /Fresh and Upgrade differ/u
  )
})

test('comparison normalizes no-expiry role spellings and reports platform extension variance', () => {
  const fresh = structuredClone(inventory)
  fresh.cluster_contract.roles = [{ name: 'sara_app', valid_until: 'infinity' }]
  fresh.cluster_contract.platform_extensions = []
  const upgrade = structuredClone(fresh)
  upgrade.cluster_contract.roles[0].valid_until = null
  upgrade.cluster_contract.platform_extensions = [
    {
      name: 'pg_net',
      namespace: 'extensions',
      owner: 'supabase_admin',
      version: '0.19.5',
    },
  ]
  const signedFresh = resign(fresh)
  const signedUpgrade = resign(upgrade)
  assert.match(
    compareInventories(signedFresh, signedUpgrade, {
      platformVariance: 'upgrade-pg-net-0.19.5',
    }),
    /^[0-9a-f]{64}$/u
  )
  assert.deepEqual(platformExtensionDifferences(signedFresh, signedUpgrade), {
    fresh_only: [],
    upgrade_only: [
      {
        name: 'pg_net',
        namespace: 'extensions',
        owner: 'supabase_admin',
        version: '0.19.5',
      },
    ],
  })
})

test('comparison rejects owner, ACL, role, extension, or schema drift', () => {
  const allowedUpgrade = structuredClone(inventory)
  allowedUpgrade.cluster_contract.platform_extensions = [
    {
      name: 'pg_net',
      namespace: 'extensions',
      owner: 'supabase_admin',
      version: '0.19.5',
    },
  ]
  const drifted = structuredClone(inventory)
  drifted.cluster_contract.database.owner = 'postgres'
  drifted.cluster_contract.platform_extensions = allowedUpgrade.cluster_contract.platform_extensions
  assert.throws(
    () =>
      compareInventories(inventory, resign(drifted), {
        platformVariance: 'upgrade-pg-net-0.19.5',
      }),
    /Fresh and Upgrade differ/u
  )

  const schemaDrift = {
    ...allowedUpgrade,
    schema_dump: 'CREATE TABLE "public"."other" ();\n',
  }
  assert.throws(
    () =>
      compareInventories(inventory, resign(schemaDrift), {
        platformVariance: 'upgrade-pg-net-0.19.5',
      }),
    /Fresh and Upgrade differ/u
  )

  for (const extension of [
    { name: 'pg_net', namespace: 'extensions', owner: 'supabase_admin', version: '0.19.4' },
    { name: 'pg_graphql', namespace: 'graphql', owner: 'supabase_admin', version: '1.5.11' },
    {
      name: 'pg_stat_statements',
      namespace: 'extensions',
      owner: 'supabase_admin',
      version: '1.11',
    },
    { name: 'supabase_vault', namespace: 'vault', owner: 'supabase_admin', version: '0.3.1' },
    { name: 'plpgsql', namespace: 'pg_catalog', owner: 'supabase_admin', version: '1.0' },
  ]) {
    const extensionDrift = structuredClone(inventory)
    extensionDrift.cluster_contract.platform_extensions = [extension]
    assert.throws(
      () =>
        compareInventories(inventory, resign(extensionDrift), {
          platformVariance: 'upgrade-pg-net-0.19.5',
        }),
      /permits only the measured Upgrade-only pg_net 0\.19\.5/u
    )
  }
})

test('comparison mode is explicit and exact mode permits no platform extension variance', () => {
  assert.throws(
    () => compareInventories(inventory, inventory),
    /requires an explicit supported platform variance mode/u
  )
  assert.match(
    compareInventories(inventory, structuredClone(inventory), { platformVariance: 'exact' }),
    /^[0-9a-f]{64}$/u
  )
  const upgrade = structuredClone(inventory)
  upgrade.cluster_contract.platform_extensions = [
    {
      name: 'pg_net',
      namespace: 'extensions',
      owner: 'supabase_admin',
      version: '0.19.5',
    },
  ]
  assert.throws(
    () => compareInventories(inventory, resign(upgrade), { platformVariance: 'exact' }),
    /permits no platform extension variance/u
  )
})

test('semantic inventory rejects stale digests, payload tampering, and extra keys', () => {
  assert.equal(validateSemanticInventory(inventory), inventory)

  const stale = { ...inventory, sha256: 'f'.repeat(64) }
  assert.throws(() => validateSemanticInventory(stale), /full-document self-digest differs/u)
  assert.throws(
    () => compareInventories(inventory, stale, { platformVariance: 'exact' }),
    /full-document self-digest differs/u
  )

  const tampered = structuredClone(inventory)
  tampered.schema_dump = 'CREATE TABLE "public"."tampered" ();\n'
  assert.throws(() => validateSemanticInventory(tampered), /comparison digest differs/u)
  assert.throws(
    () => validateSemanticInventory({ ...inventory, unexpected: true }),
    /document keys differ/u
  )
})

test('full-document digest binds comparison-normalized role and platform fields', () => {
  const rolePayload = structuredClone(inventoryPayload)
  rolePayload.cluster_contract.roles = [{ name: 'sara_app', valid_until: null }]
  const roleDocument = finalizeSemanticInventory(rolePayload)
  const roleTamper = structuredClone(roleDocument)
  roleTamper.cluster_contract.roles[0].valid_until = 'infinity'
  assert.equal(
    semanticInventorySha256(roleTamper),
    roleDocument.semantic_inventory_sha256,
    'the comparison digest intentionally normalizes equivalent no-expiry spellings'
  )
  assert.throws(() => validateSemanticInventory(roleTamper), /full-document self-digest differs/u)

  const extensionPayload = structuredClone(inventoryPayload)
  extensionPayload.cluster_contract.platform_extensions = [
    {
      name: 'pg_net',
      namespace: 'extensions',
      owner: 'supabase_admin',
      version: '0.19.5',
    },
  ]
  const extensionDocument = finalizeSemanticInventory(extensionPayload)
  const extensionTamper = structuredClone(extensionDocument)
  extensionTamper.cluster_contract.platform_extensions = []
  assert.equal(
    semanticInventorySha256(extensionTamper),
    extensionDocument.semantic_inventory_sha256,
    'the comparison digest intentionally removes the one measured platform variance'
  )
  assert.throws(
    () => validateSemanticInventory(extensionTamper),
    /full-document self-digest differs/u
  )
})

test('compare CLI parser rejects missing, duplicate, and unknown mode options', () => {
  assert.deepEqual(
    parseCompareArguments([
      '--fresh',
      'fresh.json',
      '--upgrade',
      'upgrade.json',
      '--platform-variance',
      'exact',
    ]),
    {
      freshPath: 'fresh.json',
      platformVariance: 'exact',
      upgradePath: 'upgrade.json',
    }
  )
  for (const arguments_ of [
    ['--fresh', 'fresh.json', '--upgrade', 'upgrade.json'],
    ['--fresh', 'a', '--fresh', 'b', '--upgrade', 'c', '--platform-variance', 'exact'],
    ['--fresh', 'a', '--upgrade', 'b', '--unexpected', 'exact'],
  ]) {
    assert.throws(() => parseCompareArguments(arguments_), /requires exact, non-duplicated/u)
  }
})

test('drift variance is bound to the immutable Schema V1 origin', () => {
  assert.equal(platformVarianceForOrigin('fresh'), 'exact')
  assert.equal(platformVarianceForOrigin('adopted'), 'upgrade-pg-net-0.19.5')
  for (const origin of [undefined, null, 'legacy', '']) {
    assert.throws(() => platformVarianceForOrigin(origin), /origin is absent or unsupported/u)
  }
})

test('plugin catalog phase accepts only individually validated installation instances', () => {
  const postW1 = resign({
    ...inventory,
    schema_dump: 'CREATE SCHEMA "plugin_platform";\nCREATE TABLE "public"."example" ();\n',
  })
  const catalog = instanceCatalog()
  assert.equal(assertPluginCatalogPhase(postW1, catalog), true)
  assert.deepEqual([...validatedPluginInstances(catalog).keys()], [SUFFIX])
  assert.deepEqual(validatedPluginRoleNames(catalog), [`plugin_o_${SUFFIX}`, `plugin_r_${SUFFIX}`])

  // The comparator rejected the instance: every one of its names stays drift, with the reason.
  assert.throws(
    () =>
      assertPluginCatalogPhase(
        postW1,
        instanceCatalog({
          instances: [
            instance(SUFFIX, {
              ok: false,
              status: 'violation',
              violations: ['relations.note.force_row_security: expected true, observed false'],
            }),
          ],
        })
      ),
    /unreviewed dynamic plugin schemas require a complete reviewed template \(.*force_row_security/u
  )
  // An evaluation that is ok but not status ok, or names off the shared suffix, is not validated.
  assert.throws(
    () =>
      assertPluginCatalogPhase(
        postW1,
        instanceCatalog({
          instances: [instance(SUFFIX, { ok: true, status: 'not_provisioned', violations: [] })],
        })
      ),
    /unreviewed dynamic plugin schemas/u
  )
  assert.throws(
    () =>
      assertPluginCatalogPhase(
        postW1,
        instanceCatalog({
          instances: [{ ...instance(), owner_role_name: `plugin_o_${OTHER_SUFFIX}` }],
        })
      ),
    /unreviewed dynamic plugin schemas/u
  )
  // No instance evaluation at all.
  assert.throws(
    () => assertPluginCatalogPhase(postW1, instanceCatalog({ instances: [] })),
    /unreviewed dynamic plugin schemas/u
  )
})

test('a validated instance does not cover a second, unreviewed installation', () => {
  const postW1 = resign({
    ...inventory,
    schema_dump: 'CREATE SCHEMA "plugin_platform";\nCREATE TABLE "public"."example" ();\n',
  })
  assert.throws(
    () =>
      assertPluginCatalogPhase(
        postW1,
        instanceCatalog({ extraSchemas: [`plugin_i_${OTHER_SUFFIX}`] })
      ),
    /unreviewed dynamic plugin schemas/u
  )
  for (const role of [`plugin_r_${OTHER_SUFFIX}`, `plugin_o_${OTHER_SUFFIX}`]) {
    assert.throws(
      () => assertPluginCatalogPhase(postW1, instanceCatalog({ extraRoles: [role] })),
      /unreviewed dynamic plugin roles/u
    )
  }
  // A validated instance whose names are not all live is incomplete, not accepted.
  assert.throws(
    () =>
      assertPluginCatalogPhase(
        postW1,
        pluginCatalog({
          schemas: ['plugin_platform', `plugin_i_${SUFFIX}`],
          roles: [`plugin_r_${SUFFIX}`],
          instances: [instance()],
        })
      ),
    /validated plugin installation storage is incomplete/u
  )
  // Two validated installations are each accepted on their own evaluation.
  const two = instanceCatalog({
    instances: [instance(), instance(OTHER_SUFFIX)],
    extraSchemas: [`plugin_i_${OTHER_SUFFIX}`],
    extraRoles: [`plugin_r_${OTHER_SUFFIX}`, `plugin_o_${OTHER_SUFFIX}`],
  })
  assert.equal(assertPluginCatalogPhase(postW1, two), true)
  assert.equal(validatedPluginRoleNames(two).length, 4)
})

test('cluster comparison excludes exactly the validated roles and their memberships', () => {
  const contract = {
    database: { owner: 'supabase_admin', acl: [] },
    extensions: [],
    platform_extensions: [],
    roles: [
      { name: 'sara_app' },
      { name: `plugin_o_${SUFFIX}` },
      { name: `plugin_r_${SUFFIX}` },
      { name: `plugin_r_${OTHER_SUFFIX}` },
    ],
    memberships: [
      { role: `plugin_o_${SUFFIX}`, member: 'sara_app', grantor: 'supabase_admin' },
      { role: `plugin_r_${SUFFIX}`, member: 'sara_app', grantor: 'supabase_admin' },
      { role: `plugin_r_${OTHER_SUFFIX}`, member: 'sara_app', grantor: 'supabase_admin' },
      { role: 'sara_app', member: 'postgres', grantor: 'supabase_admin' },
    ],
    role_settings: [{ role: `plugin_o_${SUFFIX}`, settings: ['x=1'] }],
  }
  const excluded = excludeValidatedPluginRoles(
    contract,
    validatedPluginRoleNames(instanceCatalog())
  )
  assert.deepEqual(
    excluded.roles.map((role) => role.name),
    ['sara_app', `plugin_r_${OTHER_SUFFIX}`]
  )
  assert.deepEqual(
    excluded.memberships.map((membership) => membership.role),
    [`plugin_r_${OTHER_SUFFIX}`, 'sara_app']
  )
  assert.deepEqual(excluded.role_settings, [])
  assert.equal(excludeValidatedPluginRoles(contract, []), contract)
})
