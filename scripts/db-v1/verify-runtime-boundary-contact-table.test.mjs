// The registered-phase runtime boundary variant (verify-runtime-boundary-contact-table.sql), the
// history switch that selects it, and the contact-canonical migrations it exists for.
// Decision E7b (ii), ledger event.
//
// The static tests run everywhere. The catalog tests run only inside the governed Schema V1
// test-db lifecycle (scripts/test-db/run-schema-v1-smokes), against a clone that `cli.mjs fresh`
// already migrated through V20261005010100. Every mutation is in a transaction that is rolled back.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  CONTACT_CANONICAL_MIGRATION_VERSION,
  CONTACT_VIEW_OWNER_REMEDY,
  contactCanonicalApplied,
  contactCanonicalPending,
  renderVerificationSql,
  spliceBoardsContract,
  spliceRuntimeBoundaryContract,
  verificationSqlFiles,
} from './lib.mjs'

const require = createRequire(import.meta.url)
const { Client } = require('pg')

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (path) => readFileSync(resolve(repositoryRoot, path), 'utf8')

const START = 'DO $sara_schema_v1_runtime_boundary$'
const END = '$sara_schema_v1_runtime_boundary$;'
const block = (sql) => sql.slice(sql.indexOf(START), sql.indexOf(END) + END.length)

const verifySql = read('database/schema-v1/verify.sql')
const variantSql = read('scripts/db-v1/verify-runtime-boundary-contact-table.sql')
const boardsSql = read('scripts/db-v1/verify-boards-either-owner.sql')
const pinnedBlock = block(verifySql)
const variantBlock = block(variantSql)
// Folded into the 2026-10-05 baseline and archived; read as evidence only.
const M1 =
  'database/archive/schema-v1-folded-2026-10-05/migrations/V20261005010000__contacts_canonical_m1_satellite_tables.sql'
const M2 =
  'database/archive/schema-v1-folded-2026-10-05/migrations/V20261005010100__contacts_canonical_m2_contact_table.sql'

const ALL =
  "ARRAY['DELETE','INSERT','MAINTAIN','REFERENCES','SELECT','TRIGGER','TRUNCATE','UPDATE']::TEXT[]"

test('the version constant names the M2 migration file', () => {
  assert.equal(CONTACT_CANONICAL_MIGRATION_VERSION, '20261005010100')
  assert.ok(M2.includes(`/V${CONTACT_CANONICAL_MIGRATION_VERSION}__`))
  assert.ok(read(M2).length > 0)
  assert.ok(read(M1).length > 0)
})

test('the history switch: pinned before M2, variant only after a successful M2 row', () => {
  const row = (version, success = true) => ({ version, success })
  const before = [row('20261001010000'), row('20261005010000')]
  const after = [...before, row(CONTACT_CANONICAL_MIGRATION_VERSION)]
  const failed = [...before, row(CONTACT_CANONICAL_MIGRATION_VERSION, false)]
  assert.equal(contactCanonicalApplied(before), false)
  assert.equal(contactCanonicalApplied(failed), false)
  assert.equal(contactCanonicalApplied(after), true)
  assert.equal(contactCanonicalApplied(undefined), false)

  const release = [...before, row(CONTACT_CANONICAL_MIGRATION_VERSION)]
  assert.equal(contactCanonicalPending(before, release), true)
  assert.equal(contactCanonicalPending(failed, release), true)
  assert.equal(contactCanonicalPending(after, release), false)
  // A release without M2 never converges anything.
  assert.equal(contactCanonicalPending(before, before), false)
})

test('the pinned boundary stays fixed outside two S117 owners and the S7 policy', () => {
  const [fresh] = verificationSqlFiles('fresh-pre-registration')
  assert.equal(renderVerificationSql(fresh, read), verifySql)
  assert.match(pinnedBlock, /\('contact', 'r'::"char", 'sara_migration_admin', TRUE, TRUE\)/u)
  assert.doesNotMatch(pinnedBlock, /\('contact', 'v'::"char"/u)

  let fixedExpectations = variantBlock.replace(
    /  contact_import_owner TEXT;\n[\s\S]*?(?=  WITH pageinspect_routine AS)/u,
    'BEGIN\n'
  )
  for (const [table, owner] of [
    ['contact_email_import_candidate', 'contact_import_owner'],
    ['evidence_research_event', 'research_event_owner'],
  ]) {
    fixedExpectations = fixedExpectations
      .replace(`('${table}', 'r'::"char", ${owner},`, `('${table}', 'r'::"char", 'postgres',`)
      .replace(`('${table}', ${owner},`, `('${table}', 'postgres',`)
  }
  // Remove only the exact S7 extension before comparing every original assertion byte for byte.
  fixedExpectations = fixedExpectations
    .replace('WITH baseline_policy(', 'WITH expected_policy(')
    .replace(
      `  ), expected_policy AS (
    SELECT baseline_policy.*, TRUE AS permissive FROM baseline_policy
    UNION ALL
    SELECT 'atomic_unit_memory_promotion_link', 'visible_parent_atomic_unit_id', 'sara_app', 'r', FALSE
    WHERE private_unit_dependents_applied
`,
      ''
    )
    .replace(
      'actual_policy.permissive IS DISTINCT FROM expected_policy.permissive',
      'actual_policy.permissive IS DISTINCT FROM TRUE'
    )
  assert.equal(fixedExpectations, pinnedBlock)
})

test('the registered verifier asserts contact is the table and person the view', () => {
  const [entry] = verificationSqlFiles('registered')
  const rendered = renderVerificationSql(entry, read)
  assert.equal(
    rendered,
    spliceRuntimeBoundaryContract(spliceBoardsContract(verifySql, boardsSql), variantSql)
  )
  assert.equal(block(rendered), variantBlock)
  assert.match(variantBlock, /\('contact', 'r'::"char", 'sara_migration_admin', TRUE, TRUE\)/u)
  assert.match(variantBlock, /\('person', 'v'::"char", 'sara_migration_admin', FALSE, FALSE\)/u)
  assert.doesNotMatch(variantBlock, /\('contact', 'v'::"char"/u)
  // Everything outside the runtime boundary block is the boards-spliced verify.sql, unchanged.
  const boardsSpliced = spliceBoardsContract(verifySql, boardsSql)
  assert.ok(rendered.startsWith(boardsSpliced.slice(0, boardsSpliced.indexOf(START))))
  assert.ok(rendered.endsWith(boardsSpliced.slice(boardsSpliced.indexOf(END) + END.length)))
})

test('the runtime boundary splice refuses a missing or duplicated block on either side', () => {
  for (const [target, replacement] of [
    ['SELECT 1;', variantSql],
    [verifySql, 'SELECT 1;'],
    [`${verifySql}\n${pinnedBlock}`, variantSql],
    [verifySql, `${variantSql}\n${variantBlock}`],
  ]) {
    assert.throws(
      () => spliceRuntimeBoundaryContract(target, replacement),
      /RUNTIME_BOUNDARY_CONTRACT_BLOCK_INVALID/u
    )
  }
})

test('cli.mjs converges the contact view owner after the board grant and before Flyway', () => {
  const cli = read('scripts/db-v1/cli.mjs')
  const migrate = cli.slice(
    cli.indexOf('const migrateAndVerify = async'),
    cli.indexOf('const reportTarget = ')
  )
  const order = [
    'await convergeBoardReferenceGrant(context)',
    'await convergeContactViewOwnership(context)',
    "await runFlyway({ command: 'migrate', context })",
    "await verifySql({ context, phase: 'registered', quiet: false })",
  ].map((call) => migrate.indexOf(call))
  assert.ok(
    order.every((index) => index >= 0),
    JSON.stringify(order)
  )
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order
  )
  assert.equal(
    CONTACT_VIEW_OWNER_REMEDY,
    'ALTER VIEW public.contact OWNER TO sara_migration_admin;'
  )
  assert.ok(read(M2).includes(CONTACT_VIEW_OWNER_REMEDY))
})

test('the migrations never revoke on a table and never write a row', () => {
  for (const path of [M1, M2]) {
    const sql = read(path).replace(/--.*$/gmu, '')
    for (const statement of sql.matchAll(/REVOKE[^;]*;/gu)) {
      assert.match(
        statement[0],
        /ON TABLE public\.person(?:_company|_hats|_project|_relation)? FROM PUBLIC, anon, authenticated/u
      )
    }
    assert.doesNotMatch(sql, /\b(?:INSERT\s+INTO|UPDATE\s+public\.|DELETE\s+FROM|TRUNCATE)\b/iu)
    assert.doesNotMatch(sql, /\bDROP\s+(?:TABLE|COLUMN|POLICY|TRIGGER|INDEX)\b/iu)
  }
})

// ---------------------------------------------------------------------------------------------
// Catalog proof, both poles, on the governed migrated clone.
// ---------------------------------------------------------------------------------------------

const integrationEnabled =
  process.env.SARA_INTEGRATION_TESTS === '1' &&
  typeof process.env.SARA_TEST_ADMIN_DATABASE_URL === 'string'

// The pre-M2 catalog, rebuilt inside a transaction from the migrated one: exactly what M2 changed,
// inverted, with the view owned by postgres as the baseline leaves it.
const UNDO_M2 = `
  DROP VIEW public.person;
  ALTER TABLE public.contact RENAME TO person;
  CREATE VIEW public.contact WITH (security_invoker = 'true') AS
    SELECT id, tenant_id, title_before, first_name, last_name, title_after, gender, formality,
           nickname, avatar_url, avatar_storage_bucket, avatar_storage_path, avatar_content_type,
           avatar_uploaded_at, contacts, notes, metadata, linkedin_url, preferred_language, tags,
           created_at, updated_at
      FROM public.person;
  ALTER VIEW public.contact OWNER TO postgres;
  REVOKE ALL ON TABLE public.contact FROM PUBLIC, anon, authenticated;
  GRANT ALL ON TABLE public.contact TO service_role;
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.contact TO sara_app;
`

test(
  'on the migrated clone: the contract passes, and refuses the pre-M2 shape',
  {
    skip: integrationEnabled ? false : 'run inside the governed Schema V1 test-db lifecycle',
    timeout: 120_000,
  },
  async () => {
    const client = new Client({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL })
    await client.connect()
    const outcome = async (mutation, contract) => {
      await client.query('BEGIN')
      try {
        await client.query(
          'SET LOCAL search_path = pg_catalog, public; SET LOCAL row_security = on'
        )
        if (mutation !== '') await client.query(mutation)
        await client.query(contract)
        return 'pass'
      } catch (error) {
        return error.message
      } finally {
        await client.query('ROLLBACK')
      }
    }
    try {
      const { rows } = await client.query(
        `SELECT relation.relname, relation.relkind::text AS relkind,
                pg_catalog.pg_get_userbyid(relation.relowner) AS owner,
                relation.relrowsecurity AS rls, relation.relforcerowsecurity AS force_rls
           FROM pg_catalog.pg_class AS relation
          WHERE relation.relnamespace = 'public'::regnamespace
            AND relation.relname IN ('contact', 'person', 'contact_company', 'person_company',
                                     'contact_hats', 'person_hats', 'contact_project',
                                     'person_project', 'contact_relation', 'person_relation')
          ORDER BY relation.relname`
      )
      assert.deepEqual(
        rows.map((row) => `${row.relname}:${row.relkind}:${row.owner}:${row.rls}:${row.force_rls}`),
        [
          'contact:r:sara_migration_admin:true:true',
          'contact_company:r:sara_migration_admin:true:true',
          'contact_hats:r:sara_migration_admin:true:true',
          'contact_project:r:sara_migration_admin:true:true',
          'contact_relation:r:sara_migration_admin:true:true',
          'person:v:sara_migration_admin:false:false',
          'person_company:v:sara_migration_admin:false:false',
          'person_hats:v:sara_migration_admin:false:false',
          'person_project:v:sara_migration_admin:false:false',
          'person_relation:v:sara_migration_admin:false:false',
        ]
      )

      // Both poles of the (now native) contract: the clone passes, the pre-M2 shape (M2 inverted
      // in the transaction) is refused. The pre-fold pinned block no longer exists to compare.
      assert.equal(await outcome('', variantBlock), 'pass')
      assert.match(await outcome(UNDO_M2, variantBlock), /Core-only relation owner\/kind\/RLS/u)

      // Rewind one S117 history entry at a time; the other table stays migrated.
      for (const [table, version] of [
        ['contact_email_import_candidate', '20261204141624'],
        ['evidence_research_event', '20261204141632'],
      ]) {
        const rewind = `UPDATE sara_migrations.flyway_schema_history
          SET success = FALSE WHERE version = '${version}'`
        assert.equal(
          await outcome(rewind, variantBlock),
          `Schema V1 Core-only relation owner/kind/RLS/browser ACL differs: ${table}`
        )
        assert.equal(
          await outcome(`${rewind}; ALTER TABLE public.${table} OWNER TO postgres`, variantBlock),
          'pass'
        )
      }

      const link = 'public.atomic_unit_memory_promotion_link'
      const parentPolicy = 'visible_parent_atomic_unit_id'
      const removeParent = `DROP POLICY ${parentPolicy} ON ${link}`
      const rewindS7 = `UPDATE sara_migrations.flyway_schema_history
        SET success = FALSE WHERE version = '20261215130000'`
      const mismatch = /policy set differs: atomic_unit_memory_promotion_link:visible_parent_atomic_unit_id/u
      assert.equal(await outcome(`${rewindS7}; ${removeParent}`, variantBlock), 'pass')
      for (const change of [
        rewindS7,
        removeParent,
        `ALTER POLICY ${parentPolicy} ON ${link} TO PUBLIC`,
        `${removeParent}; CREATE POLICY ${parentPolicy} ON ${link} AS PERMISSIVE FOR SELECT TO sara_app USING (true)`,
        `${removeParent}; CREATE POLICY ${parentPolicy} ON ${link} AS RESTRICTIVE FOR ALL TO sara_app USING (true)`,
      ]) {
        assert.match(await outcome(change, variantBlock), mismatch)
      }
      const tenantPolicy = 'atomic_unit_memory_promotion_tenant_policy'
      assert.match(
        await outcome(
          `DROP POLICY ${tenantPolicy} ON ${link};
           CREATE POLICY ${tenantPolicy} ON ${link} AS RESTRICTIVE FOR ALL TO PUBLIC USING (true)`,
          variantBlock
        ),
        /policy set differs: atomic_unit_memory_promotion_link:atomic_unit_memory_promotion_tenant_policy/u
      )

      // The variant still refuses the defects it exists to catch.
      assert.match(
        await outcome('GRANT SELECT ON public.person TO anon', variantBlock),
        /Core-only relation owner\/kind\/RLS\/browser ACL differs: person/u
      )
      assert.match(
        await outcome('ALTER TABLE public.contact NO FORCE ROW LEVEL SECURITY', variantBlock),
        /differs: contact/u
      )
      assert.match(
        await outcome('GRANT TRUNCATE ON public.contact TO sara_app', variantBlock),
        /Core-only relation ACL differs: contact:sara_app/u
      )
      assert.match(
        await outcome('DROP POLICY tenant_rls ON public.contact', variantBlock),
        /policy set differs: contact:tenant_rls/u
      )
    } finally {
      await client.end()
    }
  }
)

test(
  'on the migrated clone: writes through the legacy names reach the canonical tables under RLS',
  {
    skip: integrationEnabled ? false : 'run inside the governed Schema V1 test-db lifecycle',
    timeout: 120_000,
  },
  async () => {
    const client = new Client({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL })
    await client.connect()
    const tenant = '00000000-0000-4000-8000-00000000c001'
    const contact = '00000000-0000-4000-8000-00000000c002'
    const hat = '00000000-0000-4000-8000-00000000c003'
    const company = '00000000-0000-4000-8000-00000000c004'
    try {
      await client.query('BEGIN')
      await client.query(`INSERT INTO public.tenant (id, name) VALUES ($1, 'canonical')`, [tenant])
      const inserted = await client.query(
        `INSERT INTO public.person (id, tenant_id, first_name, last_name)
         VALUES ($1, $2, 'Nora', 'Freitag') RETURNING record_version`,
        [contact, tenant]
      )
      assert.equal(inserted.rows[0].record_version, 1)
      const updated = await client.query(
        `UPDATE public.person SET nickname = 'I.' WHERE id = $1 RETURNING record_version`,
        [contact]
      )
      assert.equal(updated.rows[0].record_version, 2)
      const canonical = await client.query(
        'SELECT nickname, record_version FROM public.contact WHERE id = $1',
        [contact]
      )
      assert.deepEqual(canonical.rows, [{ nickname: 'I.', record_version: 2 }])
      // A late-bound guard function that still names public.person.
      await client.query(
        `INSERT INTO public.contact_postal_address (tenant_id, person_id, value_raw)
         VALUES ($1, $2, 'Hauptplatz 1')`,
        [tenant, contact]
      )
      await client.query(`INSERT INTO public.hats (id, tenant_id, name) VALUES ($1, $2, 'Hat')`, [
        hat,
        tenant,
      ])
      await client.query(
        `INSERT INTO public.person_hats (person_id, hat_id, tenant_id) VALUES ($1, $2, $3)`,
        [contact, hat, tenant]
      )
      await client.query(
        `INSERT INTO public.person_hats (person_id, hat_id, tenant_id, role_in_context)
         VALUES ($1, $2, $3, 'lead')
         ON CONFLICT (person_id, hat_id) DO UPDATE SET role_in_context = EXCLUDED.role_in_context`,
        [contact, hat, tenant]
      )
      const hats = await client.query(
        'SELECT contact_id, role_in_context FROM public.contact_hats WHERE contact_id = $1',
        [contact]
      )
      assert.deepEqual(hats.rows, [{ contact_id: contact, role_in_context: 'lead' }])
      await client.query(`INSERT INTO public.company (id, tenant_id, name) VALUES ($1, $2, 'Co')`, [
        company,
        tenant,
      ])
      await client.query(
        `INSERT INTO public.contact_company (contact_id, company_id, tenant_id, is_current)
         VALUES ($1, $2, $3, true)`,
        [contact, company, tenant]
      )
      const legacy = await client.query(
        'SELECT person_id FROM public.person_company WHERE company_id = $1',
        [company]
      )
      assert.deepEqual(legacy.rows, [{ person_id: contact }])

      await client.query('SET LOCAL ROLE sara_app')
      const invisible = await client.query(
        'SELECT (SELECT count(*) FROM public.person)::int AS legacy, (SELECT count(*) FROM public.contact)::int AS canonical'
      )
      assert.deepEqual(invisible.rows, [{ legacy: 0, canonical: 0 }])
    } finally {
      await client.query('ROLLBACK')
      await client.end()
    }
  }
)
