#!/usr/bin/env node

// Deterministic Schema-V1 cutover-delta generator.
//
// The output is one transaction. Every owner transition and source body is
// digest-bound, every phase resets role/search_path/timeouts, and owner-only
// logging/Boards work stays at the direct supabase_admin cutover authority.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { format, resolveConfig } from 'prettier'

import {
  atomicOwnerTransitionForReview,
  buildAtomicOwnerTransitionSql,
} from '../db-forward-shared/atomic-owner-transition.mjs'
import { REVIEWED_SHARED_FORWARD_MIGRATIONS } from '../db-forward-shared/reviewed-migrations.mjs'

const THIS_MODULE = fileURLToPath(import.meta.url)
const ROOT_PATH = resolve(dirname(THIS_MODULE), '../..')
const CUTOVER_DIR = join(ROOT_PATH, 'database/cutover/schema-v1')
const SOURCES_DIR = join(CUTOVER_DIR, 'sources')
const FORWARD_MIGRATIONS_DIR = join(ROOT_PATH, 'database/forward/migrations')
const COMPATIBILITY_REGISTRY_PATH = join(ROOT_PATH, 'database/compatibility/postgres-images.json')

const LOGGING_RULING_A_ID = '20260912080000_logging_partition_tenant_rls_v1'
const LOGGING_RULING_A_SHA256 = '14db130da3049590d0c1274d5e6b790ae33f5adbfe2d7134fd96cae34a77322f'
const TOOL_SCOPE_VALIDATION_ID = 'validate-agent-session-run-tool-scope-v1'
const AGENT_STEP_BACKFILL_ID = 'finalize-agent-session-step-backfill-v1'
const RUNTIME_BOUNDARY_ID = 'security-runtime-boundary-v1'
const VERIFICATION_CANDIDATE_FINALIZER_PATH = join(
  CUTOVER_DIR,
  'finalize-verification-candidate.sql'
)

const DELTA_STEP_IDS = Object.freeze([
  '20260815000000_heartbeat_enrich_claim_failed_retry_v1',
  '20260824000000_runtime_environment_demo_v1',
  TOOL_SCOPE_VALIDATION_ID,
  '20260906000000_email_qualification_autovacuum_insert_v1',
  '20260911000000_task_due_scan_index_v1',
  '20260912000000_brd3_01_entity_registry_v1',
  '20260912030000_atomic_unit_representation_ownership_v1',
  '20260912040000_agent_session_step_durability_v1',
  AGENT_STEP_BACKFILL_ID,
  '20260912050000_agent_session_wait_v1',
  '20260912060000_agent_subprocess_dispatch_v1',
  '20260912070000_agent_subprocess_result_v1',
  LOGGING_RULING_A_ID,
  'security-boards-acl-v1',
  RUNTIME_BOUNDARY_ID,
])

const ROLE_BY_REVIEWED_ROLE = Object.freeze({
  migration_owner: 'sara_migration_admin',
  rls_definer: 'sara_rls_definer',
  executor: 'sara_migration_executor',
})

const STEP_EXECUTION = Object.freeze({
  '20260815000000_heartbeat_enrich_claim_failed_retry_v1': {
    lockTimeout: '2s',
    statementTimeout: '60s',
  },
  '20260824000000_runtime_environment_demo_v1': {
    lockTimeout: '5s',
    statementTimeout: '5min',
  },
  [TOOL_SCOPE_VALIDATION_ID]: {
    lockTimeout: '5s',
    statementTimeout: '15min',
  },
  '20260906000000_email_qualification_autovacuum_insert_v1': {
    lockTimeout: '2s',
    statementTimeout: '60s',
  },
  '20260911000000_task_due_scan_index_v1': {
    lockTimeout: '2s',
    statementTimeout: '60s',
  },
  '20260912000000_brd3_01_entity_registry_v1': {
    lockTimeout: '5s',
    statementTimeout: '5min',
  },
  '20260912030000_atomic_unit_representation_ownership_v1': {
    lockTimeout: '2s',
    statementTimeout: '30s',
  },
  '20260912040000_agent_session_step_durability_v1': {
    lockTimeout: '2s',
    statementTimeout: '30s',
  },
  [AGENT_STEP_BACKFILL_ID]: {
    lockTimeout: '5s',
    statementTimeout: '15min',
    executionRole: 'cutover_admin',
  },
  '20260912050000_agent_session_wait_v1': {
    lockTimeout: '2s',
    statementTimeout: '30s',
  },
  '20260912060000_agent_subprocess_dispatch_v1': {
    lockTimeout: '2s',
    statementTimeout: '30s',
  },
  '20260912070000_agent_subprocess_result_v1': {
    lockTimeout: '2s',
    statementTimeout: '30s',
  },
  [LOGGING_RULING_A_ID]: {
    lockTimeout: '5s',
    statementTimeout: '5min',
    executionRole: 'cutover_admin',
  },
  'security-boards-acl-v1': {
    lockTimeout: '5s',
    statementTimeout: '60s',
    executionRole: 'cutover_admin',
  },
  [RUNTIME_BOUNDARY_ID]: {
    lockTimeout: '5s',
    statementTimeout: '5min',
    executionRole: 'cutover_admin',
  },
})

const OPERATIONAL_INPUTS = Object.freeze([
  [join(CUTOVER_DIR, 'inspect-adoption-state.sql'), 'restart_state_classifier'],
  [join(CUTOVER_DIR, 'preflight.sql'), 'apply_preflight'],
  [join(CUTOVER_DIR, 'capture-data-evidence.sql'), 'pre_post_data_evidence'],
  [join(ROOT_PATH, 'scripts/schema-v1/compare-data-evidence.mjs'), 'data_evidence_comparator'],
  [join(CUTOVER_DIR, 'upgrade.sql'), 'cutover_delta'],
  [VERIFICATION_CANDIDATE_FINALIZER_PATH, 'verification_candidate_finalizer'],
  [join(CUTOVER_DIR, 'verify-data.sql'), 'independent_verification'],
])

function fail(message) {
  throw new Error(message)
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function repoPath(path) {
  return relative(ROOT_PATH, path).replaceAll('\\', '/')
}

function fileBinding(path, purpose) {
  return {
    path: repoPath(path),
    purpose,
    sha256: sha256(readFileSync(path)),
  }
}

function readStepSource(id) {
  const execution = STEP_EXECUTION[id]
  if (!execution) fail(`migration ${id} has no explicit execution boundary`)

  if (id === LOGGING_RULING_A_ID) {
    const sourcePath = join(SOURCES_DIR, `${id}.sql`)
    const postconditionPath = join(SOURCES_DIR, `${id}.postcondition.sql`)
    const sql = readFileSync(sourcePath)
    const digest = sha256(sql)
    if (digest !== LOGGING_RULING_A_SHA256) {
      fail(
        `logging ruling-A source digest ${digest} differs from the pinned ${LOGGING_RULING_A_SHA256}`
      )
    }
    const postconditionSql = readFileSync(postconditionPath, 'utf8')
    return {
      id,
      sourcePath,
      sql: sql.toString('utf8'),
      sha256: digest,
      postconditionSql,
      postconditionPath,
      executionRole: execution.executionRole,
      postconditionRole: 'migration_owner',
      transition: null,
      preSql: null,
      prePath: null,
      origin: 'archived branch feat/logging-partition-tenant-rls (PR #1039), digest-pinned copy',
      ...execution,
    }
  }

  if (id === 'security-boards-acl-v1' || id === RUNTIME_BOUNDARY_ID) {
    const sourcePath = join(SOURCES_DIR, `${id}.sql`)
    const sql = readFileSync(sourcePath)
    return {
      id,
      sourcePath,
      sql: sql.toString('utf8'),
      sha256: sha256(sql),
      postconditionSql: null,
      postconditionPath: null,
      inlinePostcondition: true,
      executionRole: execution.executionRole,
      postconditionRole: null,
      transition: null,
      preSql: null,
      prePath: null,
      origin:
        id === RUNTIME_BOUNDARY_ID
          ? 'database/cutover/schema-v1/sources (measured Core-only runtime security convergence)'
          : 'database/cutover/schema-v1/sources (explicit section 6 security delta)',
      ...execution,
    }
  }

  if (id === TOOL_SCOPE_VALIDATION_ID || id === AGENT_STEP_BACKFILL_ID) {
    const sourcePath = join(SOURCES_DIR, `${id}.sql`)
    const sql = readFileSync(sourcePath)
    const isBackfill = id === AGENT_STEP_BACKFILL_ID
    return {
      id,
      sourcePath,
      sql: sql.toString('utf8'),
      sha256: sha256(sql),
      postconditionSql: null,
      postconditionPath: null,
      inlinePostcondition: true,
      executionRole: isBackfill ? execution.executionRole : 'migration_owner',
      postconditionRole: null,
      transition: null,
      preSql: null,
      prePath: null,
      origin: isBackfill
        ? 'database/cutover/schema-v1/sources (repeat the reviewed backfill above forced RLS)'
        : 'database/cutover/schema-v1/sources (close the reviewed historical NOT VALID exception)',
      ...execution,
    }
  }

  const reviewed = REVIEWED_SHARED_FORWARD_MIGRATIONS[id]
  if (!reviewed) fail(`migration ${id} has no exact historical shared-database review`)
  const sourcePath = join(FORWARD_MIGRATIONS_DIR, `${id}.sql`)
  const sql = readFileSync(sourcePath)
  const digest = sha256(sql)
  if (digest !== reviewed.sha256) {
    fail(
      `migration ${id} file digest ${digest} differs from its reviewed digest ${reviewed.sha256}`
    )
  }
  const prePath = join(SOURCES_DIR, `${id}.pre.sql`)
  const preSql = existsSync(prePath) ? readFileSync(prePath, 'utf8') : null
  return {
    id,
    sourcePath,
    sql: sql.toString('utf8'),
    sha256: digest,
    postconditionSql: reviewed.postconditionSql ?? null,
    postconditionPath: null,
    executionRole: reviewed.executionRole ?? 'executor',
    postconditionRole: reviewed.postconditionRole ?? reviewed.executionRole ?? 'executor',
    transition: atomicOwnerTransitionForReview(reviewed),
    preSql,
    prePath: preSql === null ? null : prePath,
    origin: `${repoPath(sourcePath)} @ reviewed digest`,
    ...execution,
  }
}

function authorityName(reviewedRole) {
  if (reviewedRole === 'cutover_admin') return 'direct:supabase_admin'
  const role = ROLE_BY_REVIEWED_ROLE[reviewedRole]
  if (!role) fail(`unknown reviewed execution role: ${reviewedRole}`)
  return `role:${role}`
}

function phaseBoundarySql(phase, reviewedRole, step) {
  const lines = [
    `-- phase: ${phase}; authority: ${authorityName(reviewedRole)}`,
    'RESET ROLE;',
    'SET LOCAL search_path = pg_catalog, public;',
    `SET LOCAL lock_timeout = '${step.lockTimeout}';`,
    `SET LOCAL statement_timeout = '${step.statementTimeout}';`,
  ]
  if (reviewedRole !== 'cutover_admin') {
    lines.push(`SET LOCAL ROLE ${ROLE_BY_REVIEWED_ROLE[reviewedRole]};`)
  }
  return lines.join('\n')
}

function cutoverAdminAssertionSql() {
  return `DO $schema_v1_cutover_caller$
BEGIN
  IF session_user <> current_user
    OR current_user <> 'supabase_admin'
    OR NOT (SELECT role_record.rolsuper
            FROM pg_catalog.pg_roles AS role_record
            WHERE role_record.rolname = current_user)
  THEN
    RAISE EXCEPTION
      'schema-v1 cutover requires a direct supabase_admin superuser session';
  END IF;
END
$schema_v1_cutover_caller$;`
}

function buildUpgradeSql(steps) {
  const sections = []
  sections.push(`-- Schema-V1 cutover delta (generated -- do not edit by hand).
-- Generator: scripts/schema-v1/build-cutover-delta.mjs
--
-- One transaction only. The wrapper must first prove target identity, write
-- pause, backup/restore evidence, package freshness, and apply_candidate state.
-- A post-commit crash is routed to verification/registration; this delta is
-- never blindly retried.

\\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED;
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '60s';
${cutoverAdminAssertionSql()}`)

  for (const step of steps) {
    const transitionSql =
      step.transition && !step.preSql
        ? buildAtomicOwnerTransitionSql(step.transition, {
            includeCallerAssertion: true,
          })
        : null
    const banner = [
      '-- ============================================================',
      `-- step: ${step.id}`,
      `-- source: ${step.origin}`,
      `-- sha256: ${step.sha256}`,
      `-- source authority: ${authorityName(step.executionRole)}`,
      step.preSql
        ? `-- pre-state handling: ${repoPath(step.prePath)} (${sha256(Buffer.from(step.preSql, 'utf8'))})`
        : transitionSql
          ? `-- owner transition: ${step.transition.kind} -> ${step.transition.targetOwner}`
          : '-- owner transition: none',
      '-- ============================================================',
    ].join('\n')
    const parts = [banner]

    if (step.preSql || transitionSql) {
      parts.push(phaseBoundarySql('owner-transition', 'cutover_admin', step))
      if (step.preSql) {
        if (step.transition) {
          parts.push(
            `-- The reviewed ${step.transition.kind} transition is replaced by the digest-bound V1 convergence block for this measured crossed state.`
          )
        }
        parts.push(step.preSql.trim())
      } else {
        parts.push(transitionSql)
      }
    }

    parts.push(phaseBoundarySql('source', step.executionRole, step))
    parts.push(step.sql.trim())

    if (step.postconditionSql) {
      parts.push(phaseBoundarySql('postcondition', step.postconditionRole, step))
      parts.push(step.postconditionSql.trim())
    }

    parts.push(
      '-- phase: step-exit; authority: direct:supabase_admin',
      'RESET ROLE;',
      'SET LOCAL search_path = pg_catalog, public;',
      "SET LOCAL lock_timeout = '2s';",
      "SET LOCAL statement_timeout = '60s';"
    )
    sections.push(parts.join('\n'))
  }

  sections.push('RESET ROLE;\nCOMMIT;')
  return `${sections.join('\n\n')}\n`
}

function buildVerificationCandidateFinalizerSql(validationStep, backfillStep, runtimeBoundaryStep) {
  return `-- Schema-V1 cutover -- marker-free verification-candidate finalizer (generated).
-- Generator: scripts/schema-v1/build-cutover-delta.mjs
--
-- These are the only recovery mutations permitted after the cutover delta has
-- committed but before independent verification and epoch registration: close
-- the historical NOT VALID exception, repeat the reviewed step backfill above
-- forced RLS, and converge the measured Core-only runtime security boundary.
-- The wrapper must separately re-prove the governed target identity, writer
-- pause, backup/restore evidence, and package hashes. It never replays
-- upgrade.sql.

\\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED;
RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15min';
${cutoverAdminAssertionSql()}

DO $schema_v1_verification_candidate_guard$
DECLARE
  relation_count INTEGER;
  column_count INTEGER;
  environment_count INTEGER;
  heartbeat_after BOOLEAN;
BEGIN
  IF pg_catalog.to_regclass('public.sara_v1_epoch') IS NOT NULL THEN
    RAISE EXCEPTION
      'schema-v1 finalization requires a marker-free verification_candidate state';
  END IF;

  WITH
  expected_relations(relation_name) AS (
    VALUES
      ('entity_type_definition'),
      ('custom_entity_record'),
      ('atomic_unit_representation_binding'),
      ('agent_session_wait'),
      ('agent_subprocess_dispatch'),
      ('agent_subprocess_result')
  ),
  expected_columns(table_name, column_name) AS (
    VALUES
      ('object_ref', 'entity_type_definition_id'),
      ('rag_chunk', 'owner_kind'),
      ('rag_chunk', 'owner_atomic_unit_id'),
      ('rag_chunk', 'owner_head_key'),
      ('rag_chunk', 'owner_head_version'),
      ('rag_chunk', 'owner_virtual_provider_id'),
      ('rag_chunk', 'owner_virtual_provider_version'),
      ('rag_chunk', 'owner_subject_object_ref_id'),
      ('rag_chunk', 'owner_primary_scope_object_ref_id'),
      ('rag_chunk', 'owner_source_object_ref_id'),
      ('rag_chunk', 'owner_source_version'),
      ('rag_chunk', 'owner_source_hash'),
      ('agent_session_step', 'attempt'),
      ('agent_session_step', 'input_hash'),
      ('agent_session_step', 'status'),
      ('agent_session_step', 'checkpoint_json'),
      ('agent_session_step', 'started_at'),
      ('agent_session_step', 'completed_at'),
      ('agent_session_step', 'core_engine_idempotency_key'),
      ('agent_session_run', 'lease_owner'),
      ('agent_session_run', 'lease_expires_at'),
      ('agent_session_run', 'lease_generation')
  ),
  expected_environment(table_name, constraint_name, definition) AS (
    VALUES
      ('agent_session_run', 'agent_session_run_ingress_environment_check',
       'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))'),
      ('agent_session_run', 'agent_session_run_last_worker_environment_check',
       'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))'),
      ('chat_turn', 'chat_turn_ingress_environment_check',
       'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))'),
      ('chat_turn', 'chat_turn_last_worker_environment_check',
       'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))'),
      ('tool_broker_run', 'tool_broker_run_ingress_environment_check',
       'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))'),
      ('tool_broker_run', 'tool_broker_run_last_worker_environment_check',
       'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))'),
      ('workplanner_run', 'workplanner_run_ingress_environment_check',
       'CHECK (((ingress_environment IS NULL) OR (ingress_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))'),
      ('workplanner_run', 'workplanner_run_worker_environment_check',
       'CHECK (((last_worker_environment IS NULL) OR (last_worker_environment = ANY (ARRAY[''production''::text, ''dev''::text, ''demo''::text]))))')
  )
  SELECT
    (SELECT count(*) FROM expected_relations AS expected
     WHERE pg_catalog.to_regclass('public.' || expected.relation_name) IS NOT NULL),
    (SELECT count(*)
     FROM expected_columns AS expected
     WHERE EXISTS (
       SELECT 1
       FROM pg_catalog.pg_attribute AS attribute_record
       JOIN pg_catalog.pg_class AS relation_record
         ON relation_record.oid = attribute_record.attrelid
       JOIN pg_catalog.pg_namespace AS relation_namespace
         ON relation_namespace.oid = relation_record.relnamespace
       WHERE relation_namespace.nspname = 'public'
         AND relation_record.relname = expected.table_name
         AND attribute_record.attname = expected.column_name
         AND NOT attribute_record.attisdropped
     )),
    (SELECT count(*)
     FROM expected_environment AS expected
     JOIN pg_catalog.pg_constraint AS constraint_record
       ON constraint_record.conrelid =
          pg_catalog.to_regclass('public.' || expected.table_name)
      AND constraint_record.conname = expected.constraint_name
      AND constraint_record.contype = 'c'
      AND constraint_record.convalidated
      AND pg_catalog.pg_get_constraintdef(constraint_record.oid, FALSE) = expected.definition),
    EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc AS routine_record
      WHERE routine_record.oid = pg_catalog.to_regprocedure(
        'public.heartbeat_claim_enrich_lease(uuid,uuid,text,integer)'
      )
        AND position('enrich_next_retry_at <= v_now' IN routine_record.prosrc) > 0
    )
  INTO relation_count, column_count, environment_count, heartbeat_after;

  IF relation_count <> 6
    OR column_count <> 22
    OR environment_count <> 8
    OR NOT heartbeat_after
  THEN
    RAISE EXCEPTION
      'schema-v1 finalization requires exact verification_candidate sentinels (relations %, columns %, environment %, heartbeat %)',
      relation_count,
      column_count,
      environment_count,
      heartbeat_after;
  END IF;
END
$schema_v1_verification_candidate_guard$;

${phaseBoundarySql('constraint-finalization', validationStep.executionRole, validationStep)}
${validationStep.sql.trim()}

${phaseBoundarySql('data-finalization', backfillStep.executionRole, backfillStep)}
${backfillStep.sql.trim()}

${phaseBoundarySql('security-finalization', runtimeBoundaryStep.executionRole, runtimeBoundaryStep)}
${runtimeBoundaryStep.sql.trim()}

RESET ROLE;
SET LOCAL search_path = pg_catalog, public;
COMMIT;
`
}

function readToolchain() {
  const registryBytes = readFileSync(COMPATIBILITY_REGISTRY_PATH)
  const registry = JSON.parse(registryBytes.toString('utf8'))
  const current = registry.current_live
  if (
    registry.schema !== 'sara.postgres-compatibility.v1' ||
    typeof current?.image !== 'string' ||
    !current.image.includes('@sha256:') ||
    current.client_major !== 17
  ) {
    fail('PostgreSQL compatibility registry is not the pinned client/server contract')
  }
  return {
    postgres: {
      image: current.image,
      image_tag_evidence: current.image_tag,
      server_version: current.server_version,
      server_version_num: current.server_version_num,
      client_major: current.client_major,
      execution: 'psql inside the digest-pinned image',
      registry_path: repoPath(COMPATIBILITY_REGISTRY_PATH),
      registry_sha256: sha256(registryBytes),
    },
  }
}

export function buildCutoverDelta() {
  const steps = DELTA_STEP_IDS.map(readStepSource)
  const upgradeSql = buildUpgradeSql(steps)
  const upgradeSha = sha256(Buffer.from(upgradeSql, 'utf8'))
  const validationStep = steps.find((step) => step.id === TOOL_SCOPE_VALIDATION_ID)
  if (!validationStep) fail('tool-scope validation step is missing')
  const backfillStep = steps.find((step) => step.id === AGENT_STEP_BACKFILL_ID)
  if (!backfillStep) fail('agent-session-step backfill finalization step is missing')
  const runtimeBoundaryStep = steps.find((step) => step.id === RUNTIME_BOUNDARY_ID)
  if (!runtimeBoundaryStep) fail('runtime-boundary security finalization step is missing')
  const verificationCandidateFinalizerSql = buildVerificationCandidateFinalizerSql(
    validationStep,
    backfillStep,
    runtimeBoundaryStep
  )
  const verificationCandidateFinalizerSha = sha256(
    Buffer.from(verificationCandidateFinalizerSql, 'utf8')
  )

  const operationalFiles = OPERATIONAL_INPUTS.map(([path, purpose]) => {
    if (path === join(CUTOVER_DIR, 'upgrade.sql')) {
      return { path: repoPath(path), purpose, sha256: upgradeSha }
    }
    if (path === VERIFICATION_CANDIDATE_FINALIZER_PATH) {
      return {
        path: repoPath(path),
        purpose,
        sha256: verificationCandidateFinalizerSha,
      }
    }
    return fileBinding(path, purpose)
  })

  const buildInputs = [
    fileBinding(THIS_MODULE, 'generator'),
    fileBinding(
      join(ROOT_PATH, 'scripts/db-forward-shared/atomic-owner-transition.mjs'),
      'owner_transition_generator'
    ),
    fileBinding(
      join(ROOT_PATH, 'scripts/db-forward-shared/reviewed-migrations.mjs'),
      'reviewed_postconditions_and_authority'
    ),
    fileBinding(COMPATIBILITY_REGISTRY_PATH, 'postgres_toolchain_pin'),
  ]

  const manifestCore = {
    schema: 'sara.schema-v1-cutover-manifest.v2',
    generated_by: {
      path: repoPath(THIS_MODULE),
      sha256: buildInputs[0].sha256,
    },
    toolchain: readToolchain(),
    execution_contract: {
      transaction_groups: 1,
      direct_caller: 'supabase_admin',
      direct_caller_superuser_required: true,
      target_identity_required: [
        'container_id_or_governed_target_id',
        'database_name',
        'database_oid',
        'system_identifier',
        'network_or_socket_path',
      ],
      forbidden_target_hints: ['host-port:54322', 'container:supabase_db_web'],
      before_apply: [
        'apply_candidate',
        'writer_pause_proof',
        'backup_restore_proof',
        'pre_data_evidence',
      ],
      after_commit_before_registration: [
        'verification_candidate',
        'verification_candidate_finalization',
        'post_data_evidence_exact_match',
        'independent_verification',
      ],
      restart_routes: {
        apply_candidate: 'run_apply_sequence_once',
        verification_candidate: 'run_finalizer_then_verify_and_register_without_reapplying_upgrade',
        marker_present_requires_validation: 'validate_marker_and_package_without_reapplying',
        inconsistent: 'stop',
      },
      verification_candidate_finalization: {
        artifact: repoPath(VERIFICATION_CANDIDATE_FINALIZER_PATH),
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
      },
      registration_contract: {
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
      },
    },
    operational_files: operationalFiles,
    build_inputs: buildInputs,
    upgrade_sql_sha256: upgradeSha,
    steps: steps.map((step) => {
      const transitionSql =
        step.transition && !step.preSql
          ? buildAtomicOwnerTransitionSql(step.transition, {
              includeCallerAssertion: true,
            })
          : null
      return {
        id: step.id,
        source_path: repoPath(step.sourcePath),
        source_sha256: step.sha256,
        origin: step.origin,
        execution_authority: authorityName(step.executionRole),
        postcondition_authority: step.postconditionSql
          ? authorityName(step.postconditionRole)
          : null,
        lock_timeout: step.lockTimeout,
        statement_timeout: step.statementTimeout,
        owner_transition: step.transition?.kind ?? null,
        owner_transition_sql_sha256:
          transitionSql === null ? null : sha256(Buffer.from(transitionSql, 'utf8')),
        pre_convergence_path: step.prePath === null ? null : repoPath(step.prePath),
        pre_convergence_sha256:
          step.preSql === null ? null : sha256(Buffer.from(step.preSql, 'utf8')),
        postcondition_origin: step.inlinePostcondition
          ? 'inline-in-source'
          : step.postconditionPath
            ? repoPath(step.postconditionPath)
            : step.postconditionSql
              ? 'scripts/db-forward-shared/reviewed-migrations.mjs'
              : null,
        postcondition_sha256: step.inlinePostcondition
          ? step.sha256
          : step.postconditionSql
            ? sha256(Buffer.from(step.postconditionSql, 'utf8'))
            : null,
      }
    }),
  }
  return {
    upgradeSql,
    verificationCandidateFinalizerSql,
    manifest: {
      ...manifestCore,
      sha256: sha256(Buffer.from(JSON.stringify(manifestCore), 'utf8')),
    },
  }
}

async function expectedArtifacts() {
  const built = buildCutoverDelta()
  const manifestPath = join(CUTOVER_DIR, 'manifest.json')
  const prettierConfig = (await resolveConfig(manifestPath)) ?? {}
  return {
    upgradeSql: built.upgradeSql,
    verificationCandidateFinalizerSql: built.verificationCandidateFinalizerSql,
    manifestJson: await format(JSON.stringify(built.manifest), {
      ...prettierConfig,
      filepath: manifestPath,
    }),
    manifest: built.manifest,
  }
}

export async function assertGeneratedArtifactsCurrent() {
  const expected = await expectedArtifacts()
  const actualUpgrade = readFileSync(join(CUTOVER_DIR, 'upgrade.sql'), 'utf8')
  const actualVerificationCandidateFinalizer = readFileSync(
    VERIFICATION_CANDIDATE_FINALIZER_PATH,
    'utf8'
  )
  const actualManifest = readFileSync(join(CUTOVER_DIR, 'manifest.json'), 'utf8')
  if (actualUpgrade !== expected.upgradeSql) {
    fail('database/cutover/schema-v1/upgrade.sql is stale; regenerate it')
  }
  if (actualManifest !== expected.manifestJson) {
    fail('database/cutover/schema-v1/manifest.json is stale; regenerate it')
  }
  if (actualVerificationCandidateFinalizer !== expected.verificationCandidateFinalizerSql) {
    fail('database/cutover/schema-v1/finalize-verification-candidate.sql is stale; regenerate it')
  }
  return expected.manifest
}

async function writeArtifacts() {
  const expected = await expectedArtifacts()
  mkdirSync(CUTOVER_DIR, { recursive: true })
  writeFileSync(join(CUTOVER_DIR, 'upgrade.sql'), expected.upgradeSql)
  writeFileSync(VERIFICATION_CANDIDATE_FINALIZER_PATH, expected.verificationCandidateFinalizerSql)
  writeFileSync(join(CUTOVER_DIR, 'manifest.json'), expected.manifestJson)
  return expected.manifest
}

async function main(args = process.argv.slice(2)) {
  if (args.length > 1 || (args.length === 1 && args[0] !== '--check')) {
    fail('usage: build-cutover-delta.mjs [--check]')
  }
  const manifest =
    args[0] === '--check' ? await assertGeneratedArtifactsCurrent() : await writeArtifacts()
  process.stdout.write(
    `# build-cutover-delta mode=${args[0] === '--check' ? 'check' : 'write'} steps=${manifest.steps.length} upgrade_sha256=${manifest.upgrade_sql_sha256}\n`
  )
}

if (process.argv[1] && resolve(process.argv[1]) === THIS_MODULE) {
  try {
    await main()
  } catch (error) {
    process.stderr.write(`[build-cutover-delta] ERROR: ${error.message}\n`)
    process.exitCode = 1
  }
}
