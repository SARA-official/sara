import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'

import { REVIEWED_SHARED_FORWARD_MIGRATIONS } from '../db-forward-shared/reviewed-migrations.mjs'
import { assertGeneratedArtifactsCurrent, buildCutoverDelta } from './build-cutover-delta.mjs'
import { compareDataEvidence } from './compare-data-evidence.mjs'

const ROOT_URL = new URL('../../', import.meta.url)
const LOGGING_ID = '20260912080000_logging_partition_tenant_rls_v1'
const LOGGING_SHA = '14db130da3049590d0c1274d5e6b790ae33f5adbfe2d7134fd96cae34a77322f'
const TOOL_SCOPE_VALIDATION_ID = 'validate-agent-session-run-tool-scope-v1'
const AGENT_STEP_BACKFILL_ID = 'finalize-agent-session-step-backfill-v1'
const RUNTIME_BOUNDARY_ID = 'security-runtime-boundary-v1'
const EVIDENCE_TABLES = Object.freeze([
  'agent_session',
  'agent_session_run',
  'agent_session_step',
  'audit_activity',
  'audit_revisions',
  'board_membership',
  'board_membership_origin',
  'board_scope',
  'board_view',
  'board_view_item_position',
  'chat_turn',
  'email_qualification',
  'interaction_debug',
  'interaction_event',
  'object_ref',
  'rag_chunk',
  'task',
  'tenant',
  'tool_broker_run',
  'workplanner_run',
])

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function readRepoFile(path) {
  return readFileSync(new URL(path, ROOT_URL))
}

function makeEvidence() {
  return {
    schema: 'sara.schema-v1-data-evidence.v1',
    database: 'sara_v1_work',
    database_oid: '16677',
    system_identifier: '7684664267114528807',
    captured_at: '2026-09-12T17:00:00Z',
    comparison_contract: 'tables_exact',
    tables: EVIDENCE_TABLES.map((table, index) => ({
      table,
      row_count: String(index),
      primary_key_sha256: String(index % 10).repeat(64),
      preserved_row_sha256: String((index + 1) % 10).repeat(64),
    })),
  }
}

test('committed generated artifacts are byte-exact formatted generator output', async () => {
  const manifest = await assertGeneratedArtifactsCurrent()
  assert.equal(manifest.steps.length, 15)
})

test('the manifest binds every executable input, tool pin, and postcondition', () => {
  const first = buildCutoverDelta()
  const second = buildCutoverDelta()
  assert.equal(first.upgradeSql, second.upgradeSql)
  assert.deepEqual(first.manifest, second.manifest)
  assert.equal(first.manifest.schema, 'sara.schema-v1-cutover-manifest.v2')

  const { sha256: manifestSha256, ...manifestCore } = first.manifest
  assert.equal(manifestSha256, digest(Buffer.from(JSON.stringify(manifestCore), 'utf8')))
  assert.match(manifestSha256, /^[0-9a-f]{64}$/u)

  const operationalPaths = first.manifest.operational_files.map((entry) => entry.path)
  assert.deepEqual(operationalPaths, [
    'database/cutover/schema-v1/inspect-adoption-state.sql',
    'database/cutover/schema-v1/preflight.sql',
    'database/cutover/schema-v1/capture-data-evidence.sql',
    'scripts/schema-v1/compare-data-evidence.mjs',
    'database/cutover/schema-v1/upgrade.sql',
    'database/cutover/schema-v1/finalize-verification-candidate.sql',
    'database/cutover/schema-v1/verify-data.sql',
  ])
  for (const binding of first.manifest.operational_files) {
    assert.equal(binding.sha256, digest(readRepoFile(binding.path)), binding.path)
  }
  for (const binding of first.manifest.build_inputs) {
    assert.equal(binding.sha256, digest(readRepoFile(binding.path)), binding.path)
  }

  const toolchain = first.manifest.toolchain.postgres
  assert.match(toolchain.image, /^public\.ecr\.aws\/supabase\/postgres@sha256:[0-9a-f]{64}$/u)
  assert.equal(toolchain.client_major, 17)
  assert.equal(toolchain.execution, 'psql inside the digest-pinned image')
  assert.equal(toolchain.registry_sha256, digest(readRepoFile(toolchain.registry_path)))

  for (const step of first.manifest.steps) {
    assert.equal(step.source_sha256, digest(readRepoFile(step.source_path)), step.id)
    assert.match(step.postcondition_sha256, /^[0-9a-f]{64}$/u, step.id)
    assert.match(step.lock_timeout, /^[0-9]+(?:ms|s|min)$/u, step.id)
    assert.match(step.statement_timeout, /^[0-9]+(?:ms|s|min)$/u, step.id)
    if (step.pre_convergence_path) {
      assert.equal(
        step.pre_convergence_sha256,
        digest(readRepoFile(step.pre_convergence_path)),
        step.id
      )
    }

    if (step.id === LOGGING_ID) {
      assert.equal(step.source_sha256, LOGGING_SHA)
      assert.equal(step.execution_authority, 'direct:supabase_admin')
      continue
    }
    if (step.id === 'security-boards-acl-v1' || step.id === RUNTIME_BOUNDARY_ID) {
      assert.match(
        step.origin,
        /explicit section 6 security delta|measured Core-only runtime security convergence/u
      )
      assert.equal(step.execution_authority, 'direct:supabase_admin')
      assert.equal(step.postcondition_origin, 'inline-in-source')
      continue
    }
    if (step.id === TOOL_SCOPE_VALIDATION_ID || step.id === AGENT_STEP_BACKFILL_ID) {
      assert.match(
        step.origin,
        /historical NOT VALID exception|reviewed backfill above forced RLS/u
      )
      assert.equal(
        step.execution_authority,
        step.id === TOOL_SCOPE_VALIDATION_ID ? 'role:sara_migration_admin' : 'direct:supabase_admin'
      )
      assert.equal(step.postcondition_origin, 'inline-in-source')
      continue
    }

    const reviewed = REVIEWED_SHARED_FORWARD_MIGRATIONS[step.id]
    assert.ok(reviewed, `step ${step.id} must come from the reviewed registry`)
    assert.equal(step.source_sha256, reviewed.sha256, step.id)
    assert.equal(step.execution_authority, 'role:sara_migration_admin')
  }
})

test('the active cutover README inventories the exact generated package', () => {
  const manifest = buildCutoverDelta().manifest
  const readme = readRepoFile('database/cutover/schema-v1/README.md').toString('utf8')
  assert.match(readme, new RegExp(manifest.sha256, 'u'))
  assert.match(
    readme,
    new RegExp(digest(readRepoFile('database/cutover/schema-v1/manifest.json')), 'u')
  )
  for (const binding of manifest.operational_files) {
    assert.match(readme, new RegExp(binding.path.split('/').at(-1), 'u'), binding.path)
    assert.match(readme, new RegExp(binding.sha256, 'u'), binding.path)
  }

  const sourceDirectory = new URL('database/cutover/schema-v1/sources/', ROOT_URL)
  const sourceNames = readdirSync(sourceDirectory).sort()
  assert.equal(sourceNames.length, 7)
  for (const name of sourceNames) {
    const path = `database/cutover/schema-v1/sources/${name}`
    assert.match(readme, new RegExp(name.replaceAll('.', '\\.')), path)
    assert.match(readme, new RegExp(digest(readRepoFile(path)), 'u'), path)
  }
})

test('each step has explicit role, search path, and timeout boundaries', () => {
  const { upgradeSql, manifest } = buildCutoverDelta()
  assert.match(
    upgradeSql,
    /\\set ON_ERROR_STOP on\nBEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED;/u
  )
  assert.match(upgradeSql, /schema-v1 cutover requires a direct supabase_admin superuser session/u)
  assert.equal(upgradeSql.trimEnd().endsWith('COMMIT;'), true)

  let cursor = 0
  for (const step of manifest.steps) {
    const banner = upgradeSql.indexOf(`-- step: ${step.id}`, cursor)
    assert.ok(banner >= cursor, `step ${step.id} must appear in manifest order`)
    const nextBanner = upgradeSql.indexOf('-- step:', banner + 1)
    const section = upgradeSql.slice(
      banner,
      nextBanner === -1 ? upgradeSql.lastIndexOf('COMMIT;') : nextBanner
    )
    cursor = banner + 1

    const sourceBoundary = [
      `-- phase: source; authority: ${step.execution_authority}`,
      'RESET ROLE;',
      'SET LOCAL search_path = pg_catalog, public;',
      `SET LOCAL lock_timeout = '${step.lock_timeout}';`,
      `SET LOCAL statement_timeout = '${step.statement_timeout}';`,
    ]
    if (step.execution_authority === 'role:sara_migration_admin') {
      sourceBoundary.push('SET LOCAL ROLE sara_migration_admin;')
    }
    assert.ok(section.includes(sourceBoundary.join('\n')), `${step.id} source boundary differs`)
    assert.match(
      section,
      /-- phase: step-exit; authority: direct:supabase_admin\nRESET ROLE;\nSET LOCAL search_path = pg_catalog, public;/u,
      `${step.id} exit boundary differs`
    )

    if (step.pre_convergence_sha256) {
      assert.match(section, /v1_converge_heartbeat_function_acl/u)
      assert.equal(section.includes('sara_atomic_owner_transition_caller'), false)
    } else if (step.owner_transition) {
      assert.ok(
        section.indexOf('sara_atomic_owner_transition_caller') <
          section.indexOf('-- phase: source;'),
        `${step.id} owner transition must precede its source phase`
      )
    }
  }

  const order = manifest.steps.map((step) => step.id)
  assert.ok(
    order.indexOf('20260824000000_runtime_environment_demo_v1') <
      order.indexOf(TOOL_SCOPE_VALIDATION_ID)
  )
  assert.ok(
    order.indexOf(TOOL_SCOPE_VALIDATION_ID) <
      order.indexOf('20260906000000_email_qualification_autovacuum_insert_v1')
  )
  assert.ok(
    order.indexOf('20260912040000_agent_session_step_durability_v1') <
      order.indexOf(AGENT_STEP_BACKFILL_ID)
  )
  assert.ok(
    order.indexOf(AGENT_STEP_BACKFILL_ID) < order.indexOf('20260912050000_agent_session_wait_v1')
  )
  assert.ok(
    order.indexOf('20260912000000_brd3_01_entity_registry_v1') <
      order.indexOf('20260912030000_atomic_unit_representation_ownership_v1')
  )
  assert.ok(order.indexOf(LOGGING_ID) > order.indexOf('20260912070000_agent_subprocess_result_v1'))
  assert.ok(order.indexOf('security-boards-acl-v1') < order.indexOf(RUNTIME_BOUNDARY_ID))
  assert.equal(order.at(-1), RUNTIME_BOUNDARY_ID)
})

test('heartbeat convergence preserves owner EXECUTE through the ownership transfer', () => {
  const source = readRepoFile(
    'database/cutover/schema-v1/sources/20260815000000_heartbeat_enrich_claim_failed_retry_v1.pre.sql'
  ).toString('utf8')
  assert.match(
    source,
    /REVOKE ALL ON FUNCTION public\.heartbeat_claim_enrich_lease\(uuid,uuid,text,integer\)\n\s+FROM PUBLIC, anon, authenticated;\n\s+ALTER FUNCTION public\.heartbeat_claim_enrich_lease\(uuid,uuid,text,integer\)\n\s+OWNER TO sara_migration_admin;/u
  )
  assert.doesNotMatch(source, /FROM PUBLIC, anon, authenticated, postgres/u)
  assert.match(
    source,
    /has_function_privilege\(\n\s+'sara_migration_admin',\n\s+fn,\n\s+'EXECUTE'/u
  )

  const { upgradeSql } = buildCutoverDelta()
  const heartbeatStart = upgradeSql.indexOf(
    '-- step: 20260815000000_heartbeat_enrich_claim_failed_retry_v1'
  )
  const heartbeatEnd = upgradeSql.indexOf('-- step:', heartbeatStart + 1)
  const heartbeatSection = upgradeSql.slice(heartbeatStart, heartbeatEnd)
  assert.ok(
    heartbeatSection.indexOf(
      'heartbeat function owner/EXECUTE ACL did not converge before source replacement'
    ) < heartbeatSection.indexOf('-- phase: source; authority: role:sara_migration_admin'),
    'the exact owner/EXECUTE postcondition must precede SET ROLE and CREATE OR REPLACE'
  )
})

test('restart, evidence, and epoch-registration contracts are fail-closed', () => {
  const { execution_contract: contract } = buildCutoverDelta().manifest
  assert.deepEqual(contract.restart_routes, {
    apply_candidate: 'run_apply_sequence_once',
    verification_candidate: 'run_finalizer_then_verify_and_register_without_reapplying_upgrade',
    marker_present_requires_validation: 'validate_marker_and_package_without_reapplying',
    inconsistent: 'stop',
  })
  assert.deepEqual(contract.after_commit_before_registration, [
    'verification_candidate',
    'verification_candidate_finalization',
    'post_data_evidence_exact_match',
    'independent_verification',
  ])
  assert.deepEqual(contract.verification_candidate_finalization, {
    artifact: 'database/cutover/schema-v1/finalize-verification-candidate.sql',
    allowed_state: 'verification_candidate',
    marker_must_be_absent: true,
    direct_caller: 'supabase_admin',
    writer_pause_proof_required: true,
    replay_upgrade: false,
    row_data_changes: true,
    preserved_projection_evidence_required: true,
    exact_mutations: [
      'VALIDATE CONSTRAINT public.agent_session_run.agent_session_run_tool_scope_snapshot_object',
      'backfill public.agent_session_step.status, started_at, completed_at by the reviewed rule',
      'revoke PUBLIC access on schema public',
      'remove direct supabase_admin self-membership from governed SARA roles',
      'revoke pageinspect EXECUTE from PUBLIC, anon, authenticated, service_role, and sara_app while retaining explicit migration/admin access',
      'revoke PUBLIC, anon, and authenticated relation privileges on the seven measured Core-only relations and force RLS on their five tenant tables',
    ],
  })
  assert.deepEqual(contract.registration_contract, {
    relation: 'public.sara_v1_epoch',
    exactly_one_row: true,
    epoch: 'schema-v1',
    baseline_package_sha256: '64-character lowercase hexadecimal SHA-256',
    origin: ['fresh', 'adopted'],
    registered_at: 'timestamptz NOT NULL DEFAULT clock_timestamp()',
    registered_by: 'name NOT NULL DEFAULT current_user',
    relation_owner: 'sara_migration_admin',
    denied_roles: ['PUBLIC', 'anon', 'authenticated', 'service_role', 'sara_app'],
    only_after: [
      'verification_candidate_finalization',
      'independent_verification',
      'post_data_evidence_exact_match',
    ],
  })
})

test('fresh upgrade and marker-free recovery share exact finalization sources', () => {
  const constraintSource = readRepoFile(
    'database/cutover/schema-v1/sources/validate-agent-session-run-tool-scope-v1.sql'
  ).toString('utf8')
  const backfillSource = readRepoFile(
    'database/cutover/schema-v1/sources/finalize-agent-session-step-backfill-v1.sql'
  ).toString('utf8')
  const runtimeBoundarySource = readRepoFile(
    'database/cutover/schema-v1/sources/security-runtime-boundary-v1.sql'
  ).toString('utf8')
  const { upgradeSql, verificationCandidateFinalizerSql, manifest } = buildCutoverDelta()

  assert.equal(upgradeSql.includes(constraintSource.trim()), true)
  assert.equal(verificationCandidateFinalizerSql.includes(constraintSource.trim()), true)
  assert.equal(upgradeSql.includes(backfillSource.trim()), true)
  assert.equal(verificationCandidateFinalizerSql.includes(backfillSource.trim()), true)
  assert.equal(upgradeSql.includes(runtimeBoundarySource.trim()), true)
  assert.equal(verificationCandidateFinalizerSql.includes(runtimeBoundarySource.trim()), true)
  assert.match(
    constraintSource,
    /ALTER TABLE public\.agent_session_run\n\s+VALIDATE CONSTRAINT agent_session_run_tool_scope_snapshot_object;/u
  )
  assert.match(constraintSource, /actual_owner IS DISTINCT FROM 'sara_migration_admin'/u)
  assert.match(
    constraintSource,
    /CHECK \(\(jsonb_typeof\(tool_scope_snapshot_json\) = ''object''::text\)\)/u
  )
  assert.match(backfillSource, /relation_record\.relforcerowsecurity/u)
  assert.match(backfillSource, /current_user <> 'supabase_admin'/u)
  assert.match(backfillSource, /found a live or partial lifecycle state/u)
  assert.match(
    backfillSource,
    /UPDATE public\.agent_session_step\nSET status = CASE WHEN result_json IS NOT NULL THEN 'completed' ELSE 'unknown' END/u
  )
  assert.match(
    backfillSource,
    /started_at = created_at - pg_catalog\.make_interval\(secs => latency_ms \/ 1000\.0\)/u
  )
  assert.match(
    verificationCandidateFinalizerSql,
    /schema-v1 finalization requires exact verification_candidate sentinels/u
  )
  assert.match(verificationCandidateFinalizerSql, /relation_count <> 6/u)
  assert.match(verificationCandidateFinalizerSql, /column_count <> 22/u)
  assert.match(verificationCandidateFinalizerSql, /environment_count <> 8/u)
  assert.match(verificationCandidateFinalizerSql, /OR NOT heartbeat_after/u)
  assert.match(
    verificationCandidateFinalizerSql,
    /schema-v1 cutover requires a direct supabase_admin superuser session/u
  )
  assert.doesNotMatch(verificationCandidateFinalizerSql, /-- step: 20260815000000/u)
  assert.equal(
    manifest.execution_contract.verification_candidate_finalization.replay_upgrade,
    false
  )
})

test('runtime security convergence removes browser paths and preserves bounded authorities', () => {
  const source = readRepoFile(
    'database/cutover/schema-v1/sources/security-runtime-boundary-v1.sql'
  ).toString('utf8')

  assert.match(source, /actual_count <> 31/u)
  assert.match(source, /REVOKE ALL PRIVILEGES ON SCHEMA public FROM PUBLIC/u)
  assert.match(
    source,
    /REVOKE sara_migration_admin, sara_rls_definer, sara_migration_executor\s+FROM supabase_admin/u
  )
  assert.match(source, /left PUBLIC access on schema public/u)
  assert.match(source, /left administrator self-membership/u)
  assert.match(source, /extension_record\.extname = 'pageinspect'/u)
  assert.match(
    source,
    /REVOKE ALL PRIVILEGES ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role, sara_app/u
  )
  assert.match(source, /GRANT EXECUTE ON FUNCTION %s TO sara_migration_admin/u)
  assert.match(
    source,
    /REVOKE ALL PRIVILEGES ON TABLE public\.%I FROM PUBLIC, anon, authenticated/u
  )
  assert.match(source, /'brd_apply_20260907_audit'/u)
  assert.match(source, /'contact'/u)
  assert.match(source, /'runtime_instance_heartbeat'/u)
  assert.match(source, /ALTER TABLE public\.%I FORCE ROW LEVEL SECURITY/u)
  assert.match(source, /expected_acl/u)
  assert.match(source, /actual_acl/u)
  assert.match(source, /privilege\.grantee = 0/u)
  assert.match(source, /'sara_migration_admin', routine_record\.oid, 'EXECUTE'/u)
  assert.match(source, /'service_role', routine_record\.oid, 'EXECUTE'/u)
  assert.match(source, /\) <> 93 THEN/u)
  assert.doesNotMatch(source, /REVOKE ALL PRIVILEGES ON TABLE public\.%I FROM[^\n]*sara_app/u)
})

test('preflight and independent verification match the reviewed source effects', () => {
  const preflight = readRepoFile('database/cutover/schema-v1/preflight.sql').toString('utf8')
  const verification = readRepoFile('database/cutover/schema-v1/verify-data.sql').toString('utf8')
  const boards = readRepoFile(
    'database/cutover/schema-v1/sources/security-boards-acl-v1.sql'
  ).toString('utf8')

  assert.match(preflight, /idx_task_tenant_due differs from the reviewed definition/u)
  assert.match(preflight, /autovacuum_vacuum_insert_threshold=2000/u)
  assert.match(preflight, /an additive V1 column already exists/u)
  assert.doesNotMatch(preflight, /representation_owner|runtime_environment_id/u)

  assert.match(verification, /heartbeat failed-retry admission differs/u)
  assert.match(verification, /native entity-type seed is incomplete/u)
  assert.match(verification, /privilege\.grantee = 0/u)
  assert.match(verification, /privilege\.is_grantable/u)
  assert.match(verification, /board table public\.% policy set differs/u)
  assert.match(verification, /pageinspect direct ACL differs/u)
  assert.match(verification, /browser relation access remains/u)
  assert.match(verification, /Core-only relation ACL differs/u)
  assert.match(verification, /Core-only relation policy set differs/u)
  assert.match(verification, /actual_policy/u)
  assert.doesNotMatch(verification, /graded AND/u)

  assert.match(boards, /table_target TEXT;/u)
  assert.doesNotMatch(boards, /table_target RECORD/u)
  assert.match(boards, /current_acl_count NOT IN \(20, 44\)/u)
  assert.match(boards, /current_acl_count NOT IN \(3, 6\)/u)
  assert.match(boards, /REVOKE ALL ON TABLE public\.%I FROM PUBLIC/u)
  assert.doesNotMatch(boards, /REVOKE ALL ON SCHEMA/u)
})

test('the generated delta contains no destructive row or table operation', () => {
  const built = buildCutoverDelta()
  const uncommented = `${built.upgradeSql}\n${built.verificationCandidateFinalizerSql}`.replaceAll(
    /--[^\n]*/gu,
    ''
  )
  assert.doesNotMatch(uncommented, /\bDELETE\s+FROM\b/iu)
  assert.doesNotMatch(uncommented, /\bTRUNCATE\s+(?:TABLE\s+)?[a-z_"]/iu)
  assert.doesNotMatch(uncommented, /\bDROP\s+TABLE\b/iu)
})

test('data evidence comparison requires exact identity, rows, and preserved content', () => {
  const before = makeEvidence()
  const after = structuredClone(before)
  after.captured_at = '2026-09-12T17:05:00Z'
  assert.deepEqual(compareDataEvidence(before, after), {
    database: 'sara_v1_work',
    database_oid: '16677',
    system_identifier: '7684664267114528807',
    table_count: 20,
  })

  const changedRow = structuredClone(after)
  changedRow.tables[0].preserved_row_sha256 = 'f'.repeat(64)
  assert.throws(() => compareDataEvidence(before, changedRow), /pre\/post table evidence differs/u)

  const changedTarget = structuredClone(after)
  changedTarget.system_identifier = '1'
  assert.throws(
    () => compareDataEvidence(before, changedTarget),
    /target identity differs at system_identifier/u
  )
})
