/**
 * Lane C — `normalizeSettings` coercion only.
 *
 * Scope: junk yields the shipped default instead of NaN, the string `'false'` never enables a
 * boolean, and out-of-range values still clamp. Lane C's numbers are corpus-eligibility gates, so
 * a NaN there silently makes every `>=` comparison false and the corpus never qualifies.
 *
 * Defaults and clamp bounds below are measured from `getDefaultSettings` / `normalizeSettings` in
 * `EmailGateLaneCService.ts` on 2026-08-09 and asserted as literals on purpose.
 *
 * No database contact: `../config/database` is mocked because the module instantiates the
 * `emailGateLaneCService` singleton at import time, and the service under test is given a db stub.
 */
import type { Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'

vi.mock('../config/database', () => ({
  getDatabase: () => ({}) as unknown,
}))

import { EmailGateLaneCService, type EmailGateLaneCSettings } from './EmailGateLaneCService'

/** A db that throws on any use, so a coercion test can never silently reach the database. */
const noDb = new Proxy(
  {},
  {
    get() {
      throw new Error('Lane C settings coercion must not touch the database')
    },
  }
) as unknown as Kysely<Database>

function createService() {
  return new EmailGateLaneCService(noDb)
}

const SHIPPED_DEFAULTS: EmailGateLaneCSettings = {
  enabled: false,
  topic_provider: 'bertopic',
  topic_model_name: 'bertopic-bge-small-v1',
  spacy_model: 'en_core_web_sm',
  language_mode: 'segmented',
  min_total_docs: 150,
  min_docs_per_language: 25,
  min_mean_text_length: 120,
  max_duplicate_ratio: 0.35,
  cluster_margin_threshold: 0.05,
  corpus_preview_limit: 200,
}

const NUMERIC_FIELDS: Array<{
  field: keyof EmailGateLaneCSettings
  min: number
  max: number
}> = [
  { field: 'min_total_docs', min: 10, max: 100000 },
  { field: 'min_docs_per_language', min: 5, max: 100000 },
  { field: 'min_mean_text_length', min: 20, max: 10000 },
  { field: 'max_duplicate_ratio', min: 0, max: 1 },
  { field: 'cluster_margin_threshold', min: 0, max: 1 },
  { field: 'corpus_preview_limit', min: 50, max: 5000 },
]

const BOOLEAN_FIELDS: Array<keyof EmailGateLaneCSettings> = ['enabled']

function numericField(settings: EmailGateLaneCSettings, field: keyof EmailGateLaneCSettings) {
  return settings[field] as number
}

function booleanField(settings: EmailGateLaneCSettings, field: keyof EmailGateLaneCSettings) {
  return settings[field] as boolean
}

describe('EmailGateLaneCService.normalizeSettings', () => {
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
    expect(numericField(service.normalizeSettings({ [field]: inRange }), field)).toBe(inRange)
  })

  it.each(BOOLEAN_FIELDS)('%s does not treat the string "false" as true', (field) => {
    const service = createService()
    expect(booleanField(service.normalizeSettings({ [field]: 'false' }), field)).toBe(false)
  })

  /**
   * `enabled` ships as `false`, so the `'false'` assertion above could pass by accident if the
   * value were simply ignored. This proves the string is genuinely parsed in both directions.
   */
  it.each(BOOLEAN_FIELDS)('%s reads the string "true" as true', (field) => {
    const service = createService()
    expect(booleanField(service.normalizeSettings({ [field]: 'true' }), field)).toBe(true)
  })

  it.each(BOOLEAN_FIELDS)('%s keeps an explicit boolean', (field) => {
    const service = createService()
    expect(booleanField(service.normalizeSettings({ [field]: false }), field)).toBe(false)
    expect(booleanField(service.normalizeSettings({ [field]: true }), field)).toBe(true)
  })
})
