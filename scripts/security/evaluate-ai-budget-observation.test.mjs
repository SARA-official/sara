import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_FROM,
  DEFAULT_TO,
  buildObservationSql,
  evaluateObservation,
  parseObservationOptions,
} from './evaluate-ai-budget-observation.mjs'

const cleanObservation = {
  schema: 'sara.ai-budget-observation.v1',
  window: { from: DEFAULT_FROM, to: DEFAULT_TO, duration_hours: 72 },
  attempts: {
    total: 4,
    missing_projection: 0,
    missing_outcome: 0,
    terminal_unknown: 0,
    usage_unknown: 1,
    cost_unknown: 0,
  },
  reservations: {
    event_total: 2,
    unknown_event_count: 0,
    state_at_window_end_total: 2,
    unknown_state_at_window_end_count: 0,
  },
}

test('uses the canonical 72-hour window by default', () => {
  const options = parseObservationOptions([])
  assert.equal(options.from.toISOString(), DEFAULT_FROM)
  assert.equal(options.to.toISOString(), DEFAULT_TO)
})

test('requires exact 72-hour bounds when a custom window is supplied', () => {
  assert.throws(
    () => parseObservationOptions(['--from', DEFAULT_FROM]),
    /must be supplied together/u
  )
  assert.throws(
    () =>
      parseObservationOptions([
        '--from',
        '2026-07-22T20:35:00.000Z',
        '--to',
        '2026-07-25T20:35:01.000Z',
      ]),
    /exactly 72 hours/u
  )
  assert.throws(() => parseObservationOptions(['--unknown']), /unknown option/u)
})

test('builds a strictly read-only query over raw attempts and derived evidence', () => {
  const sql = buildObservationSql(parseObservationOptions([]))
  assert.match(sql, /BEGIN;\s*SET TRANSACTION READ ONLY;/u)
  assert.match(sql, /public\.ai_provider_attempt/u)
  assert.match(sql, /public\.ai_usage_attempt_projection_v1/u)
  assert.match(sql, /public\.ai_budget_reservation_event/u)
  assert.match(sql, /event\.event_sequence DESC/u)
  assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP)\b/iu)
})

test('passes only when traffic has complete egress evidence and no unknown liability', () => {
  const result = evaluateObservation(cleanObservation)
  assert.equal(result.status, 'passed')
  assert.deepEqual(result.checks, {
    exact_72_hour_window: true,
    complete_egress_evidence: true,
    zero_unknown_cost: true,
    zero_unknown_reservation_liability: true,
  })
})

test('reports unknown cost as contamination instead of treating it as zero', () => {
  const result = evaluateObservation({
    ...cleanObservation,
    attempts: { ...cleanObservation.attempts, cost_unknown: 1 },
  })
  assert.equal(result.status, 'contaminated')
  assert.equal(result.checks.zero_unknown_cost, false)
})

test('reports missing egress evidence as incomplete', () => {
  const result = evaluateObservation({
    ...cleanObservation,
    attempts: { ...cleanObservation.attempts, missing_outcome: 1 },
  })
  assert.equal(result.status, 'incomplete')
  assert.equal(result.checks.complete_egress_evidence, false)
})

test('reports an empty observation as incomplete rather than passed', () => {
  const result = evaluateObservation({
    ...cleanObservation,
    attempts: {
      total: 0,
      missing_projection: 0,
      missing_outcome: 0,
      terminal_unknown: 0,
      usage_unknown: 0,
      cost_unknown: 0,
    },
  })
  assert.equal(result.status, 'incomplete')
})

test('reports unknown reservation liability independently of cost quality', () => {
  const result = evaluateObservation({
    ...cleanObservation,
    reservations: {
      ...cleanObservation.reservations,
      unknown_state_at_window_end_count: 1,
    },
  })
  assert.equal(result.status, 'contaminated')
  assert.equal(result.checks.zero_unknown_reservation_liability, false)
})
