#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/=@+-]{0,199}$/u
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const CONTAINER = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u
const DATABASE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/u
const DAILY_LIMIT_MICROS = 25_000_000
const MIN_DAILY_LIMIT_MICROS = 1
const MONTHLY_LIMIT_MICROS = 250_000_000
const WARNING_THRESHOLD_BPS = 8_000

function fail(message) {
  throw new Error(message)
}

function valueAfter(argv, flag) {
  const index = argv.indexOf(flag)
  if (index < 0) return null
  const value = argv[index + 1]
  if (!value || value.startsWith('--')) fail(`${flag} requires a value`)
  return value
}

function exactDate(value, flag) {
  if (!value) fail(`${flag} is required`)
  const parsed = new Date(value)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    fail(`${flag} must be an exact UTC ISO timestamp such as 2026-07-23T00:00:00.000Z`)
  }
  return parsed
}

function exactIdentifier(value, flag) {
  if (!value || !IDENTIFIER.test(value)) {
    fail(`${flag} must be a bounded content-free identifier`)
  }
  return value
}

export function parseBudgetPolicyOptions(argv) {
  const known = new Set([
    '--scope',
    '--tenant-id',
    '--effective-from',
    '--effective-until',
    '--actor',
    '--change-ref',
    '--container',
    '--database',
    '--daily-limit-usd',
    '--execute',
    '--confirm',
  ])
  for (const argument of argv) {
    if (argument.startsWith('--') && !known.has(argument)) fail(`unknown option: ${argument}`)
  }

  const scope = valueAfter(argv, '--scope')
  if (scope !== 'tenant' && scope !== 'platform') {
    fail('--scope must be tenant or platform')
  }
  const tenantId = valueAfter(argv, '--tenant-id')
  if (scope === 'tenant' && (!tenantId || !UUID.test(tenantId))) {
    fail('--tenant-id is required and must be a UUID for tenant scope')
  }
  if (scope === 'platform' && tenantId) fail('--tenant-id is forbidden for platform scope')

  const effectiveFrom = exactDate(valueAfter(argv, '--effective-from'), '--effective-from')
  const effectiveUntil = exactDate(valueAfter(argv, '--effective-until'), '--effective-until')
  if (effectiveUntil.getTime() <= effectiveFrom.getTime()) {
    fail('--effective-until must be later than --effective-from')
  }

  const actor = exactIdentifier(valueAfter(argv, '--actor'), '--actor')
  const changeRef = exactIdentifier(valueAfter(argv, '--change-ref'), '--change-ref')
  const container = valueAfter(argv, '--container') ?? 'supabase_db_web'
  const database = valueAfter(argv, '--database') ?? 'postgres'
  const dailyLimitValue = valueAfter(argv, '--daily-limit-usd')
  let dailyLimitMicros = DAILY_LIMIT_MICROS
  if (dailyLimitValue !== null) {
    if (scope !== 'tenant') fail('--daily-limit-usd is accepted only for tenant scope')
    const match = /^(\d+)(?:\.(\d{1,6}))?$/u.exec(dailyLimitValue)
    if (!match) fail('--daily-limit-usd must be a positive USD amount with at most six decimals')
    const wholeDollars = Number(match[1])
    const fractionalMicros = Number((match[2] ?? '').padEnd(6, '0'))
    dailyLimitMicros = wholeDollars * 1_000_000 + fractionalMicros
  }
  if (
    !Number.isSafeInteger(dailyLimitMicros) ||
    dailyLimitMicros < MIN_DAILY_LIMIT_MICROS ||
    dailyLimitMicros > DAILY_LIMIT_MICROS
  ) {
    fail(`--daily-limit-usd must be greater than zero and no more than 25 USD`)
  }
  if (!CONTAINER.test(container)) fail('--container is invalid')
  if (!DATABASE.test(database)) fail('--database is invalid')

  const execute = argv.includes('--execute')
  const target = scope === 'tenant' ? `tenant:${tenantId}` : 'platform'
  const expectedConfirmation = `activate AI budgets for ${target}`
  const confirmation = valueAfter(argv, '--confirm')
  if (execute && confirmation !== expectedConfirmation) {
    fail(`--execute requires --confirm ${JSON.stringify(expectedConfirmation)}`)
  }
  if (!execute && confirmation) fail('--confirm is accepted only with --execute')

  return {
    scope,
    tenantId: tenantId ?? null,
    effectiveFrom,
    effectiveUntil,
    actor,
    changeRef,
    container,
    database,
    dailyLimitMicros,
    execute,
    expectedConfirmation,
  }
}

function sqlText(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

function desiredRowsSql(options) {
  const tenant = options.tenantId ? `${sqlText(options.tenantId)}::UUID` : 'NULL::UUID'
  return `
    SELECT * FROM (VALUES
      (${sqlText(options.scope)}::TEXT, ${tenant}, 'ai-cost-total'::TEXT, 'USD'::TEXT,
       ${options.dailyLimitMicros}::BIGINT, ${WARNING_THRESHOLD_BPS}::INTEGER, 'day'::TEXT,
       'UTC'::TEXT, 'enforce'::TEXT),
      (${sqlText(options.scope)}::TEXT, ${tenant}, 'ai-cost-total'::TEXT, 'USD'::TEXT,
       ${MONTHLY_LIMIT_MICROS}::BIGINT, ${WARNING_THRESHOLD_BPS}::INTEGER, 'month'::TEXT,
       'UTC'::TEXT, 'enforce'::TEXT)
    ) AS desired(scope, tenant_id, budget_key, currency, limit_micros,
      warning_threshold_bps, period_kind, period_timezone, mode)
  `
}

function preconditionsSql(options) {
  const tenantCheck = options.tenantId
    ? `
  IF NOT EXISTS (SELECT 1 FROM public.tenant WHERE id = ${sqlText(options.tenantId)}::UUID) THEN
    RAISE EXCEPTION 'target tenant does not exist';
  END IF;`
    : ''
  return `
DO $$
BEGIN
  IF to_regprocedure('public.app_reserve_ai_budget(uuid,uuid,text,text,text,bigint,boolean,timestamp with time zone)') IS NULL THEN
    RAISE EXCEPTION 'SET-M12 enforcement migration is not applied';
  END IF;${tenantCheck}
END;
$$;
  `
}

function statusSql(options) {
  const desired = desiredRowsSql(options)
  const from = sqlText(options.effectiveFrom.toISOString())
  const until = sqlText(options.effectiveUntil.toISOString())
  return `
WITH desired AS (${desired}), status AS (
  SELECT desired.*,
    count(policy.id) FILTER (
      WHERE tstzrange(policy.effective_from, policy.effective_until, '[)')
        && tstzrange(${from}::TIMESTAMPTZ, ${until}::TIMESTAMPTZ, '[)')
    ) AS overlapping_rows,
    count(policy.id) FILTER (
      WHERE policy.limit_micros = desired.limit_micros
        AND policy.warning_threshold_bps = desired.warning_threshold_bps
        AND policy.mode = desired.mode
        AND policy.effective_from = ${from}::TIMESTAMPTZ
        AND policy.effective_until = ${until}::TIMESTAMPTZ
    ) AS exact_rows
  FROM desired
  LEFT JOIN public.ai_budget_policy_version AS policy
    ON policy.scope = desired.scope
    AND policy.tenant_id IS NOT DISTINCT FROM desired.tenant_id
    AND policy.budget_key = desired.budget_key
    AND policy.currency = desired.currency
    AND policy.period_kind = desired.period_kind
    AND policy.period_timezone = desired.period_timezone
  GROUP BY desired.scope, desired.tenant_id, desired.budget_key, desired.currency,
    desired.limit_micros, desired.warning_threshold_bps, desired.period_kind,
    desired.period_timezone, desired.mode
)
SELECT json_build_object(
  'scope', ${sqlText(options.scope)},
  'tenant_id', ${options.tenantId ? `${sqlText(options.tenantId)}::UUID` : 'NULL::UUID'},
  'mode', ${sqlText(options.execute ? 'execute' : 'preview')},
  'change_ref', ${sqlText(options.changeRef)},
  'effective_from', ${from}::TIMESTAMPTZ,
  'effective_until', ${until}::TIMESTAMPTZ,
  'daily_limit_micros', ${options.dailyLimitMicros},
  'monthly_limit_micros', ${MONTHLY_LIMIT_MICROS},
  'warning_threshold_bps', ${WARNING_THRESHOLD_BPS},
  'rows', (SELECT json_agg(status ORDER BY period_kind) FROM status)
)::TEXT;
  `
}

export function buildBudgetPolicySql(options) {
  const desired = desiredRowsSql(options)
  const from = sqlText(options.effectiveFrom.toISOString())
  const until = sqlText(options.effectiveUntil.toISOString())
  if (!options.execute) return `${preconditionsSql(options)}\n${statusSql(options)}`

  return `
BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended(
  ${sqlText(`sara-ai-budget-policy:${options.scope}:${options.tenantId ?? 'platform'}`)}, 0
));
${preconditionsSql(options)}
DO $$
DECLARE conflicting_rows INTEGER;
BEGIN
  WITH desired AS (${desired})
  SELECT count(*)::INTEGER INTO conflicting_rows
  FROM desired
  JOIN public.ai_budget_policy_version AS policy
    ON policy.scope = desired.scope
    AND policy.tenant_id IS NOT DISTINCT FROM desired.tenant_id
    AND policy.budget_key = desired.budget_key
    AND policy.currency = desired.currency
    AND policy.period_kind = desired.period_kind
    AND policy.period_timezone = desired.period_timezone
    AND tstzrange(policy.effective_from, policy.effective_until, '[)')
      && tstzrange(${from}::TIMESTAMPTZ, ${until}::TIMESTAMPTZ, '[)')
  WHERE policy.limit_micros IS DISTINCT FROM desired.limit_micros
    OR policy.warning_threshold_bps IS DISTINCT FROM desired.warning_threshold_bps
    OR policy.mode IS DISTINCT FROM desired.mode
    OR policy.effective_from IS DISTINCT FROM ${from}::TIMESTAMPTZ
    OR policy.effective_until IS DISTINCT FROM ${until}::TIMESTAMPTZ;
  IF conflicting_rows <> 0 THEN
    RAISE EXCEPTION 'conflicting immutable AI budget policy window exists';
  END IF;
END;
$$;

WITH desired AS (${desired})
INSERT INTO public.ai_budget_policy_version (
  scope, tenant_id, budget_key, currency, limit_micros, warning_threshold_bps,
  period_kind, period_timezone, mode, effective_from, effective_until,
  source_revision, created_by
)
SELECT desired.scope, desired.tenant_id, desired.budget_key, desired.currency,
  desired.limit_micros, desired.warning_threshold_bps, desired.period_kind,
  desired.period_timezone, desired.mode, ${from}::TIMESTAMPTZ,
  ${until}::TIMESTAMPTZ, ${sqlText(options.changeRef)}, ${sqlText(options.actor)}
FROM desired
WHERE NOT EXISTS (
  SELECT 1 FROM public.ai_budget_policy_version AS policy
  WHERE policy.scope = desired.scope
    AND policy.tenant_id IS NOT DISTINCT FROM desired.tenant_id
    AND policy.budget_key = desired.budget_key
    AND policy.currency = desired.currency
    AND policy.limit_micros = desired.limit_micros
    AND policy.warning_threshold_bps = desired.warning_threshold_bps
    AND policy.period_kind = desired.period_kind
    AND policy.period_timezone = desired.period_timezone
    AND policy.mode = desired.mode
    AND policy.effective_from = ${from}::TIMESTAMPTZ
    AND policy.effective_until = ${until}::TIMESTAMPTZ
);
${statusSql(options)}
COMMIT;
  `
}

function runPsql(options, source) {
  const result = spawnSync(
    'docker',
    [
      'exec',
      '-i',
      options.container,
      'psql',
      '-U',
      'postgres',
      '-d',
      options.database,
      '-X',
      '-qAt',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    { encoding: 'utf8', input: source, maxBuffer: 1024 * 1024 }
  )
  if (result.status !== 0) {
    const message = result.stderr?.trim() || 'psql failed without an error message'
    fail(message)
  }
  return result.stdout.trim()
}

async function main() {
  if (process.getuid?.() !== 0) fail('must run as root')
  const options = parseBudgetPolicyOptions(process.argv.slice(2))
  const output = runPsql(options, buildBudgetPolicySql(options))
  process.stdout.write(`${output}\n`)
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : null
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(
      `[ai-budget-policy] ERROR: ${error instanceof Error ? error.message : String(error)}\n`
    )
    process.exit(1)
  })
}
