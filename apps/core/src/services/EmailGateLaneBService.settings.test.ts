/**
 * Lane B — `normalizeSettings` coercion only.
 *
 * Scope: junk yields the shipped default instead of NaN, the string `'false'` never enables a
 * boolean, and out-of-range values still clamp. Lane B's routing thresholds and bonuses are all
 * fractions in [0, 1]; a NaN among them poisons every route score.
 *
 * Defaults and clamp bounds below are measured from `getDefaultSettings` / `normalizeSettings` in
 * `EmailGateLaneBService.ts` on 2026-08-09 and asserted as literals on purpose.
 *
 * No database contact: `../config/database` is mocked because the module instantiates the
 * `emailGateLaneBService` singleton at import time, and the service under test is given a db stub.
 */
import type { Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'

vi.mock('../config/database', () => ({
  getDatabase: () => ({}) as unknown,
}))

import { EmailGateLaneBService, type EmailGateLaneBSettings } from './EmailGateLaneBService'

/** A db that throws on any use, so a coercion test can never silently reach the database. */
const noDb = new Proxy(
  {},
  {
    get() {
      throw new Error('Lane B settings coercion must not touch the database')
    },
  }
) as unknown as Kysely<Database>

function createService() {
  return new EmailGateLaneBService(noDb)
}

const SHIPPED_DEFAULTS: EmailGateLaneBSettings = {
  enabled: true,
  embedding_provider: 'sentence_transformers',
  embedding_model: '',
  embedding_version: '2026-03-22',
  top_hat_count: 5,
  route_priority_threshold: 0.78,
  route_normal_threshold: 0.55,
  route_hold_threshold: 0.38,
  cluster_margin_threshold: 0.05,
  lane_a_keep_normal_bonus: 0.05,
  lane_a_keep_high_bonus: 0.1,
  known_sender_route_bonus: 0.05,
  reply_route_bonus: 0.08,
  invitation_route_bonus: 0.07,
  transactional_route_bonus: 0.06,
  assigned_cluster_bonus: 0,
  high_similarity_cluster_bonus: 0,
  high_similarity_threshold: 0.82,
  cold_outreach_penalty: 0.18,
  newsletter_penalty: 0.08,
  low_confidence_lane_a_penalty: 0.05,
  preview_limit: 50,
}

const NUMERIC_FIELDS: Array<{
  field: keyof EmailGateLaneBSettings
  min: number
  max: number
}> = [
  { field: 'top_hat_count', min: 1, max: 20 },
  { field: 'route_priority_threshold', min: 0, max: 1 },
  { field: 'route_normal_threshold', min: 0, max: 1 },
  { field: 'route_hold_threshold', min: 0, max: 1 },
  { field: 'cluster_margin_threshold', min: 0, max: 1 },
  { field: 'lane_a_keep_normal_bonus', min: 0, max: 1 },
  { field: 'lane_a_keep_high_bonus', min: 0, max: 1 },
  { field: 'known_sender_route_bonus', min: 0, max: 1 },
  { field: 'reply_route_bonus', min: 0, max: 1 },
  { field: 'invitation_route_bonus', min: 0, max: 1 },
  { field: 'transactional_route_bonus', min: 0, max: 1 },
  { field: 'assigned_cluster_bonus', min: 0, max: 1 },
  { field: 'high_similarity_cluster_bonus', min: 0, max: 1 },
  { field: 'high_similarity_threshold', min: 0, max: 1 },
  { field: 'cold_outreach_penalty', min: 0, max: 1 },
  { field: 'newsletter_penalty', min: 0, max: 1 },
  { field: 'low_confidence_lane_a_penalty', min: 0, max: 1 },
  { field: 'preview_limit', min: 10, max: 200 },
]

const BOOLEAN_FIELDS: Array<keyof EmailGateLaneBSettings> = ['enabled']
const INTEGER_FIELDS = new Set<keyof EmailGateLaneBSettings>(['top_hat_count', 'preview_limit'])

function numericField(settings: EmailGateLaneBSettings, field: keyof EmailGateLaneBSettings) {
  return settings[field] as number
}

function booleanField(settings: EmailGateLaneBSettings, field: keyof EmailGateLaneBSettings) {
  return settings[field] as boolean
}

describe('EmailGateLaneBService.normalizeSettings', () => {
  it('returns the shipped default set for a missing stored value', () => {
    expect(createService().normalizeSettings(undefined)).toEqual(SHIPPED_DEFAULTS)
  })

  it.each(NUMERIC_FIELDS)('$field falls back to the default for non-numeric junk', ({ field }) => {
    const service = createService()
    const expected = SHIPPED_DEFAULTS[field] as number
    expect(numericField(service.normalizeSettings({ [field]: 'abc' }), field)).toBe(expected)
    expect(numericField(service.normalizeSettings({ [field]: Number.NaN }), field)).toBe(expected)
    expect(numericField(service.normalizeSettings({ [field]: {} }), field)).toBe(expected)
    expect(numericField(service.normalizeSettings({ [field]: '' }), field)).toBe(expected)
  })

  it.each(NUMERIC_FIELDS)('$field is clamped into [$min, $max]', ({ field, min, max }) => {
    const service = createService()
    expect(numericField(service.normalizeSettings({ [field]: min - 1 }), field)).toBe(min)
    expect(numericField(service.normalizeSettings({ [field]: max + 1 }), field)).toBe(max)
  })

  it.each(NUMERIC_FIELDS)('$field keeps an in-range value untouched', ({ field, min, max }) => {
    const service = createService()
    const inRange = (min + max) / 2
    const expected = INTEGER_FIELDS.has(field) ? Math.round(inRange) : inRange
    expect(numericField(service.normalizeSettings({ [field]: inRange }), field)).toBe(expected)
  })

  it('normalizes historical fractional count settings to whole numbers', () => {
    const normalized = createService().normalizeSettings({
      top_hat_count: 4.6,
      preview_limit: 50.4,
    })
    expect(normalized.top_hat_count).toBe(5)
    expect(normalized.preview_limit).toBe(50)
  })

  it.each(BOOLEAN_FIELDS)('%s does not treat the string "false" as true', (field) => {
    const service = createService()
    expect(booleanField(service.normalizeSettings({ [field]: 'false' }), field)).toBe(false)
  })

  it.each(BOOLEAN_FIELDS)('%s keeps an explicit boolean', (field) => {
    const service = createService()
    expect(booleanField(service.normalizeSettings({ [field]: false }), field)).toBe(false)
    expect(booleanField(service.normalizeSettings({ [field]: true }), field)).toBe(true)
  })
})
