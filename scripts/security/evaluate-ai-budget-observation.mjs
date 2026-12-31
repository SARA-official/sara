#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const CONTAINER = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u
const DATABASE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/u
const EXACT_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u
const OBSERVATION_MS = 72 * 60 * 60 * 1000

export const DEFAULT_FROM = '2026-07-22T20:35:00.000Z'
export const DEFAULT_TO = '2026-07-25T20:35:00.000Z'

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
  if (!value || !EXACT_ISO.test(value)) {
    fail(`${flag} must be an exact UTC ISO timestamp such as ${DEFAULT_FROM}`)
  }
  const parsed = new Date(value)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    fail(`${flag} is not a valid UTC timestamp`)
  }
  return parsed
}

function sqlText(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

export function parseObservationOptions(argv) {
  const known = new Set(['--from', '--to', '--container', '--database'])
  for (const argument of argv) {
    if (argument.startsWith('--') && !known.has(argument)) fail(`unknown option: ${argument}`)
  }

  const fromValue = valueAfter(argv, '--from')
  const toValue = valueAfter(argv, '--to')
  if (Boolean(fromValue) !== Boolean(toValue)) {
    fail('--from and --to must be supplied together')
  }
  const from = exactDate(fromValue ?? DEFAULT_FROM, '--from')
  const to = exactDate(toValue ?? DEFAULT_TO, '--to')
  if (to.getTime() - from.getTime() !== OBSERVATION_MS) {
    fail('the hard-budget observation window must be exactly 72 hours')
  }

  const container = valueAfter(argv, '--container') ?? 'supabase_db_web'
  const database = valueAfter(argv, '--database') ?? 'postgres'
  if (!CONTAINER.test(container)) fail('--container is invalid')
  if (!DATABASE.test(database)) fail('--database is invalid')

  return { from, to, container, database }
}

export function buildObservationSql(options) {
  const from = sqlText(options.from.toISOString())
  const to = sqlText(options.to.toISOString())
  return `
BEGIN;
SET TRANSACTION READ ONLY;
WITH bounds AS (
  SELECT ${from}::TIMESTAMPTZ AS from_ts, ${to}::TIMESTAMPTZ AS to_ts
), attempt_window AS (
  SELECT
    attempt.id AS attempt_id,
    attempt.tenant_id,
    attempt.started_at,
    projection.attempt_id IS NOT NULL AS projection_present,
    EXISTS (
      SELECT 1
      FROM public.ai_provider_attempt_outcome AS outcome
      WHERE outcome.tenant_id = attempt.tenant_id
        AND outcome.attempt_id = attempt.id
    ) AS outcome_present,
    COALESCE(projection.terminal_known, false) AS terminal_known,
    COALESCE(projection.usage_known, false) AS usage_known,
    COALESCE(projection.cost_known, false) AS cost_known
  FROM public.ai_provider_attempt AS attempt
  LEFT JOIN public.ai_usage_attempt_projection_v1 AS projection
    ON projection.tenant_id = attempt.tenant_id
    AND projection.attempt_id = attempt.id
  CROSS JOIN bounds
  WHERE attempt.started_at >= bounds.from_ts
    AND attempt.started_at < bounds.to_ts
    AND attempt.resolved_provider IS NOT NULL
), reservation_events AS (
  SELECT event.liability_quality, event.lifecycle_state
  FROM public.ai_budget_reservation_event AS event
  JOIN attempt_window AS attempt
    ON attempt.tenant_id = event.tenant_id
    AND attempt.attempt_id = event.attempt_id
  CROSS JOIN bounds
  WHERE event.observed_at >= bounds.from_ts
    AND event.observed_at < bounds.to_ts
), reservation_state_at_end AS (
  SELECT DISTINCT ON (event.tenant_id, event.reservation_id)
    event.liability_quality,
    event.lifecycle_state
  FROM public.ai_budget_reservation_event AS event
  JOIN attempt_window AS attempt
    ON attempt.tenant_id = event.tenant_id
    AND attempt.attempt_id = event.attempt_id
  CROSS JOIN bounds
  WHERE event.observed_at < bounds.to_ts
  ORDER BY event.tenant_id, event.reservation_id, event.event_sequence DESC
)
SELECT json_build_object(
  'schema', 'sara.ai-budget-observation.v1',
  'window', json_build_object(
    'from', bounds.from_ts,
    'to', bounds.to_ts,
    'duration_hours', 72
  ),
  'scope', 'ai_provider_attempt rows with resolved_provider IS NOT NULL',
  'attempts', (
    SELECT json_build_object(
      'total', count(*),
      'missing_projection', count(*) FILTER (WHERE NOT projection_present),
      'missing_outcome', count(*) FILTER (WHERE NOT outcome_present),
      'terminal_unknown', count(*) FILTER (WHERE NOT terminal_known),
      'usage_unknown', count(*) FILTER (WHERE NOT usage_known),
      'cost_unknown', count(*) FILTER (WHERE NOT cost_known)
    )
    FROM attempt_window
  ),
  'reservations', json_build_object(
    'event_total', (SELECT count(*) FROM reservation_events),
    'unknown_event_count', (
      SELECT count(*)
      FROM reservation_events
      WHERE liability_quality <> 'known' OR lifecycle_state = 'unknown-liability'
    ),
    'state_at_window_end_total', (SELECT count(*) FROM reservation_state_at_end),
    'unknown_state_at_window_end_count', (
      SELECT count(*)
      FROM reservation_state_at_end
      WHERE liability_quality <> 'known'
        OR lifecycle_state = 'unknown-liability'
    )
  )
)::TEXT AS observation
FROM bounds;
ROLLBACK;
  `
}

export function evaluateObservation(observation) {
  const attempts = observation.attempts
  const reservations = observation.reservations
  const completeEgressEvidence =
    attempts.total > 0 &&
    attempts.missing_projection === 0 &&
    attempts.missing_outcome === 0 &&
    attempts.terminal_unknown === 0
  const zeroUnknownCost = attempts.cost_unknown === 0
  const zeroUnknownReservationLiability =
    reservations.unknown_event_count === 0 && reservations.unknown_state_at_window_end_count === 0

  const checks = {
    exact_72_hour_window: observation.window.duration_hours === 72,
    complete_egress_evidence: completeEgressEvidence,
    zero_unknown_cost: zeroUnknownCost,
    zero_unknown_reservation_liability: zeroUnknownReservationLiability,
  }
  const hasEvidenceGap = !completeEgressEvidence
  const status = hasEvidenceGap
    ? 'incomplete'
    : !zeroUnknownCost || !zeroUnknownReservationLiability
      ? 'contaminated'
      : 'passed'

  return { ...observation, status, checks }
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
    fail(result.stderr?.trim() || 'psql failed without an error message')
  }
  return result.stdout.trim()
}

async function main() {
  if (process.getuid?.() !== 0) fail('must run as root')
  const options = parseObservationOptions(process.argv.slice(2))
  const raw = runPsql(options, buildObservationSql(options))
  if (!raw) fail('read-only observation query returned no result')
  const parsedObservation = JSON.parse(raw)
  const observation = {
    ...parsedObservation,
    window: {
      ...parsedObservation.window,
      from: options.from.toISOString(),
      to: options.to.toISOString(),
    },
  }
  const evaluated = evaluateObservation({
    ...observation,
    observed_at: new Date().toISOString(),
  })
  process.stdout.write(`${JSON.stringify(evaluated, null, 2)}\n`)
  if (evaluated.status !== 'passed') process.exitCode = 2
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : null
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(
      `[ai-budget-observation] ERROR: ${error instanceof Error ? error.message : String(error)}\n`
    )
    process.exitCode = 1
  })
}
