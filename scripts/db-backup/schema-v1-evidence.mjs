import { createRequire } from 'node:module'

import { EPOCH, HISTORY_SCHEMA, HISTORY_TABLE } from '../db-v1/lib.mjs'

const require = createRequire(import.meta.url)
const { Client } = require('pg')

const SHA256 = /^[0-9a-f]{64}$/u

export const SCHEMA_V1_BACKUP_EVIDENCE_SCHEMA = 'sara.db-backup-evidence.schema-v1.v1'
export const SCHEMA_V1_RESTORE_PROOF_SCHEMA = 'sara.db-restore-proof.schema-v1.v1'
export const SCHEMA_V1_BINDING_KEYS = Object.freeze([
  'baseline_package_sha256',
  'cutover_manifest_sha256',
  'cutover_upgrade_sha256',
  'flyway_history_sha256',
  'image_contract_sha256',
  'integrity_report_sha256',
  'producer_git_commit_sha',
  'role_contract_sha256',
  'schema_epoch',
])
export const SCHEMA_V1_PRE_ADOPTION_BINDING_KEYS = Object.freeze([
  'baseline_package_sha256',
  'cutover_manifest_sha256',
  'cutover_upgrade_sha256',
  'image_contract_sha256',
  'integrity_report_sha256',
  'producer_git_commit_sha',
  'role_contract_sha256',
  'schema_v1_phase',
])

const historyDigestExpression = `
encode(
  extensions.digest(
    pg_catalog.convert_to(
      coalesce(
        string_agg(
          concat_ws(
            E'\\x1f',
            installed_rank::text,
            coalesce(version, ''),
            description,
            type,
            script,
            coalesce(checksum::text, ''),
            installed_by,
            success::text
          ),
          E'\\x1e' ORDER BY installed_rank
        ),
        ''
      ),
      'UTF8'
    ),
    'sha256'
  ),
  'hex'
)`

export const SCHEMA_V1_STATE_SQL = Object.freeze({
  presence: `
    SELECT
      to_regclass('public.sara_v1_epoch') IS NOT NULL AS epoch_present,
      to_regclass('${HISTORY_SCHEMA}.${HISTORY_TABLE}') IS NOT NULL AS history_present
  `,
  epoch: `
    SELECT epoch, baseline_package_sha256
    FROM public.sara_v1_epoch
    ORDER BY epoch
  `,
  history: `
    SELECT
      count(*)::integer AS row_count,
      count(*) FILTER (WHERE type = 'BASELINE' AND version = '1' AND success)::integer
        AS baseline_count,
      count(*) FILTER (WHERE NOT success)::integer AS failed_count,
      ${historyDigestExpression} AS flyway_history_sha256
    FROM ${HISTORY_SCHEMA}.${HISTORY_TABLE}
  `,
})

function fail(message) {
  throw new Error(message)
}

function literal(value, label, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) fail(`${label} is invalid`)
  return `'${value}'`
}

export function validateSchemaV1State(state, expectedBaselinePackageSha256 = null) {
  if (
    !state ||
    state.schema_epoch !== EPOCH ||
    !SHA256.test(String(state.baseline_package_sha256 ?? '')) ||
    !SHA256.test(String(state.flyway_history_sha256 ?? ''))
  ) {
    fail('Schema V1 backup state is invalid')
  }
  if (
    expectedBaselinePackageSha256 !== null &&
    state.baseline_package_sha256 !== expectedBaselinePackageSha256
  ) {
    fail('Schema V1 baseline package differs at the backup boundary')
  }
  return Object.freeze({ ...state })
}

export async function readSchemaV1State({
  databaseUrl,
  expectedBaselinePackageSha256,
  createClient,
}) {
  const client = createClient
    ? await createClient({ connectionString: databaseUrl })
    : new Client({
        connectionString: databaseUrl,
        application_name: 'sara-schema-v1-backup-state',
      })
  await client.connect()
  try {
    const presence = await client.query(SCHEMA_V1_STATE_SQL.presence)
    if (
      presence.rowCount !== 1 ||
      presence.rows[0]?.epoch_present !== true ||
      presence.rows[0]?.history_present !== true
    ) {
      fail('Schema V1 epoch and Flyway history must both exist at the backup boundary')
    }
    const [epoch, history] = await Promise.all([
      client.query(SCHEMA_V1_STATE_SQL.epoch),
      client.query(SCHEMA_V1_STATE_SQL.history),
    ])
    if (
      epoch.rowCount !== 1 ||
      epoch.rows[0]?.epoch !== EPOCH ||
      history.rowCount !== 1 ||
      history.rows[0]?.row_count < 1 ||
      history.rows[0]?.baseline_count !== 1 ||
      history.rows[0]?.failed_count !== 0
    ) {
      fail('Schema V1 epoch or Flyway history is incomplete at the backup boundary')
    }
    return validateSchemaV1State(
      {
        schema_epoch: epoch.rows[0].epoch,
        baseline_package_sha256: epoch.rows[0].baseline_package_sha256,
        flyway_history_sha256: history.rows[0].flyway_history_sha256,
      },
      expectedBaselinePackageSha256
    )
  } finally {
    await client.end()
  }
}

export function schemaV1AssertionSql({ baselinePackageSha256, flywayHistorySha256 }) {
  const baseline = literal(baselinePackageSha256, 'Schema V1 baseline package SHA-256', SHA256)
  const history = literal(flywayHistorySha256, 'Flyway history SHA-256', SHA256)
  return `
DO $sara_schema_v1_backup_assertion$
DECLARE
  observed_epoch_count integer;
  observed_baseline text;
  observed_history_count integer;
  observed_baseline_count integer;
  observed_failed_count integer;
  observed_history_sha256 text;
BEGIN
  SELECT count(*)::integer, min(baseline_package_sha256)
    INTO observed_epoch_count, observed_baseline
  FROM public.sara_v1_epoch
  WHERE epoch = '${EPOCH}';

  SELECT count(*)::integer,
         count(*) FILTER (WHERE type = 'BASELINE' AND version = '1' AND success)::integer,
         count(*) FILTER (WHERE NOT success)::integer,
         ${historyDigestExpression}
    INTO observed_history_count, observed_baseline_count, observed_failed_count,
         observed_history_sha256
  FROM ${HISTORY_SCHEMA}.${HISTORY_TABLE};

  IF observed_epoch_count <> 1
    OR observed_baseline <> ${baseline}
    OR observed_history_count < 1
    OR observed_baseline_count <> 1
    OR observed_failed_count <> 0
    OR observed_history_sha256 <> ${history}
  THEN
    RAISE EXCEPTION 'Schema V1 epoch, baseline package, or Flyway history differs';
  END IF;
END
$sara_schema_v1_backup_assertion$;
`
}

export function schemaV1PreAdoptionAssertionSql() {
  return `
DO $sara_schema_v1_pre_adoption_backup_assertion$
BEGIN
  IF pg_catalog.to_regclass('public.sara_v1_epoch') IS NOT NULL THEN
    RAISE EXCEPTION 'pre-adoption backup source already carries the Schema V1 epoch';
  END IF;
  IF pg_catalog.to_regclass('public.tenant') IS NULL
    OR pg_catalog.to_regclass('public.task') IS NULL
    OR pg_catalog.to_regclass('public.agent_session') IS NULL
    OR pg_catalog.to_regclass('public.agent_session_run') IS NULL
    OR pg_catalog.to_regclass('public.board_scope') IS NULL
    OR pg_catalog.to_regclass('public.board_membership') IS NULL
  THEN
    RAISE EXCEPTION 'pre-adoption backup source lacks the reviewed cutover prerequisites';
  END IF;
  IF pg_catalog.to_regclass('public.sara_v1_verification_candidate') IS NOT NULL THEN
    RAISE EXCEPTION 'pre-adoption backup source is already a verification candidate';
  END IF;
END
$sara_schema_v1_pre_adoption_backup_assertion$;
`
}
