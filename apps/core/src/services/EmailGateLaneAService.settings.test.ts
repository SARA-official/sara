/**
 * Lane A — `normalizeSettings` coercion only.
 *
 * Lane A carries the trust and relevance thresholds, so a junk stored value here is what decides
 * whether mail is dropped, quarantined or kept. Scope: junk yields the shipped default instead of
 * NaN, the string `'false'` never enables a boolean, and out-of-range values still clamp.
 *
 * Defaults and clamp bounds below are measured from `getDefaultSettings` / `normalizeSettings` in
 * `EmailGateLaneAService.ts` on 2026-08-09 and asserted as literals on purpose.
 *
 * No database contact: `../config/database` is mocked because the module instantiates the
 * `emailGateLaneAService` singleton at import time, and the service under test is given a db stub.
 */
import type { Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'

vi.mock('../config/database', () => ({
  getDatabase: () => ({}) as unknown,
}))

import { EmailGateLaneAService, type EmailGateLaneASettings } from './EmailGateLaneAService'

/** A db that throws on any use, so a coercion test can never silently reach the database. */
const noDb = new Proxy(
  {},
  {
    get() {
      throw new Error('Lane A settings coercion must not touch the database')
    },
  }
) as unknown as Kysely<Database>

function createService() {
  return new EmailGateLaneAService(noDb)
}

const SHIPPED_DEFAULTS: EmailGateLaneASettings = {
  enabled: true,
  trust_drop_threshold: 15,
  trust_quarantine_threshold: 30,
  relevance_keep_high_threshold: 70,
  relevance_keep_normal_threshold: 35,
  salvage_min_relevance: 45,
  rspamd_score_multiplier: 1,
  rspamd_soft_reject_penalty: 5,
  rspamd_add_header_penalty: 8,
  rspamd_reject_penalty: 20,
  known_correspondent_trust_bonus: 12,
  reply_thread_relevance_bonus: 25,
  allow_salvage: true,
  include_auto_generated: true,
  bulk_band_enabled: true,
  sender_policy_deny_decisive: true,
  processing_lookback_days: 0,
  // 60, not 0. Unlike processing_lookback_days, the unlimited sentinel is NOT the default here:
  // an unbounded abandoned-lease sweep released an 8,567-row historical cohort unattended on its
  // first deploy. The shipped default has to be the bounded one.
  abandoned_lease_recovery_days: 60,
  preview_limit: 50,
}

const NUMERIC_FIELDS: Array<{
  field: keyof EmailGateLaneASettings
  min: number
  max: number
}> = [
  { field: 'trust_drop_threshold', min: 0, max: 100 },
  { field: 'trust_quarantine_threshold', min: 0, max: 100 },
  { field: 'relevance_keep_high_threshold', min: 0, max: 100 },
  { field: 'relevance_keep_normal_threshold', min: 0, max: 100 },
  { field: 'salvage_min_relevance', min: 0, max: 100 },
  { field: 'rspamd_score_multiplier', min: 0, max: 5 },
  { field: 'rspamd_soft_reject_penalty', min: 0, max: 50 },
  { field: 'rspamd_add_header_penalty', min: 0, max: 50 },
  { field: 'rspamd_reject_penalty', min: 0, max: 50 },
  { field: 'known_correspondent_trust_bonus', min: 0, max: 50 },
  { field: 'reply_thread_relevance_bonus', min: 0, max: 50 },
  { field: 'preview_limit', min: 10, max: 200 },
  { field: 'processing_lookback_days', min: 0, max: 3650 },
  { field: 'abandoned_lease_recovery_days', min: 0, max: 3650 },
]

const BOOLEAN_FIELDS: Array<keyof EmailGateLaneASettings> = [
  'enabled',
  'allow_salvage',
  'include_auto_generated',
  'bulk_band_enabled',
  'sender_policy_deny_decisive',
]

function numericField(settings: EmailGateLaneASettings, field: keyof EmailGateLaneASettings) {
  return settings[field] as number
}

function booleanField(settings: EmailGateLaneASettings, field: keyof EmailGateLaneASettings) {
  return settings[field] as boolean
}

describe('EmailGateLaneAService.normalizeSettings', () => {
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

  it('normalizes a historical fractional preview limit to a whole number', () => {
    expect(createService().normalizeSettings({ preview_limit: 50.6 }).preview_limit).toBe(51)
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

/**
 * Processing lookback.
 *
 * The stored value is read back out of `user_settings` by the gate lane's discovery SQL, which only
 * honours a whole number of days >= 1 and treats everything else as unlimited. These assertions pin
 * the two halves of that contract that live in TypeScript: the shipped default is the unlimited
 * sentinel, and nothing but a whole number can ever be persisted.
 */
describe('EmailGateLaneAService.normalizeSettings processing lookback', () => {
  it('ships unlimited (0) by default so no existing tenant loses processing silently', () => {
    expect(createService().getDefaultSettings().processing_lookback_days).toBe(0)
    expect(createService().normalizeSettings(undefined).processing_lookback_days).toBe(0)
    expect(createService().normalizeSettings({}).processing_lookback_days).toBe(0)
  })

  it('keeps a real window as an exact whole number of days', () => {
    const service = createService()
    expect(
      service.normalizeSettings({ processing_lookback_days: 1 }).processing_lookback_days
    ).toBe(1)
    expect(
      service.normalizeSettings({ processing_lookback_days: 30 }).processing_lookback_days
    ).toBe(30)
    expect(
      service.normalizeSettings({ processing_lookback_days: '90' }).processing_lookback_days
    ).toBe(90)
  })

  it('rounds fractional input, because the discovery SQL only reads whole days', () => {
    const service = createService()
    expect(
      service.normalizeSettings({ processing_lookback_days: 30.4 }).processing_lookback_days
    ).toBe(30)
    expect(
      service.normalizeSettings({ processing_lookback_days: 29.6 }).processing_lookback_days
    ).toBe(30)
    expect(
      service.normalizeSettings({ processing_lookback_days: 0.6 }).processing_lookback_days
    ).toBe(1)
  })

  it('falls back to unlimited for junk instead of inventing a window', () => {
    const service = createService()
    for (const junk of ['abc', '', Number.NaN, {}, [], null]) {
      expect(
        service.normalizeSettings({ processing_lookback_days: junk }).processing_lookback_days
      ).toBe(0)
    }
  })

  it('clamps a negative window to unlimited and an absurd one to the 10-year bound', () => {
    const service = createService()
    expect(
      service.normalizeSettings({ processing_lookback_days: -5 }).processing_lookback_days
    ).toBe(0)
    expect(
      service.normalizeSettings({ processing_lookback_days: 999999 }).processing_lookback_days
    ).toBe(3650)
    expect(
      service.normalizeSettings({ processing_lookback_days: Number.POSITIVE_INFINITY })
        .processing_lookback_days
    ).toBe(3650)
  })

  it('changes the Lane A config hash, so the gate walk re-qualifies under the new window', () => {
    const service = createService()
    const unlimited = service.normalizeSettings({})
    const bounded = service.normalizeSettings({ processing_lookback_days: 30 })
    expect(service.getConfigHash(bounded)).not.toBe(service.getConfigHash(unlimited))
  })
})

/**
 * The abandoned-lease recovery window (an internal task follow-up).
 *
 * The sweep that reclaims gate rows stranded in `processing` shipped unbounded and immediately
 * began draining an 8,567-row historical cohort continuously — performing a data release that was
 * reserved as a reviewable operator step. These pin the two properties that keep the recovery
 * fence and that release separate decisions.
 */
describe('abandoned_lease_recovery_days', () => {
  it('ships bounded by default, because the unbounded version caused an unattended release', () => {
    const service = createService()
    expect(service.getDefaultSettings().abandoned_lease_recovery_days).toBe(60)
    expect(service.normalizeSettings(undefined).abandoned_lease_recovery_days).toBe(60)
    expect(service.normalizeSettings({}).abandoned_lease_recovery_days).toBe(60)
  })

  it('keeps 0 as the deliberate unlimited lever rather than coercing it away', () => {
    // 0 means "release historical cohorts too". It is reachable from settings on purpose, so
    // performing that release does not require a code change.
    expect(
      createService().normalizeSettings({ abandoned_lease_recovery_days: 0 })
        .abandoned_lease_recovery_days
    ).toBe(0)
  })

  it('rounds and clamps like the other day-window setting', () => {
    const service = createService()
    expect(
      service.normalizeSettings({ abandoned_lease_recovery_days: 30.4 })
        .abandoned_lease_recovery_days
    ).toBe(30)
    expect(
      service.normalizeSettings({ abandoned_lease_recovery_days: -5 }).abandoned_lease_recovery_days
    ).toBe(0)
    expect(
      service.normalizeSettings({ abandoned_lease_recovery_days: 99999 })
        .abandoned_lease_recovery_days
    ).toBe(3650)
  })

  it('falls back to the bounded default on junk, never to unlimited', () => {
    // The dangerous failure mode: junk coercing to 0 would silently mean "unlimited" and
    // reintroduce the unattended release.
    const service = createService()
    expect(
      service.normalizeSettings({ abandoned_lease_recovery_days: 'nonsense' })
        .abandoned_lease_recovery_days
    ).toBe(60)
    expect(
      service.normalizeSettings({ abandoned_lease_recovery_days: null })
        .abandoned_lease_recovery_days
    ).toBe(60)
  })
})
