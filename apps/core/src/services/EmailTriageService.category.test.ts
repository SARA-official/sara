import { afterEach, describe, expect, it, vi } from 'vitest'
import { emailTriageService, normalizeStepBCategory, STEP_B_CATEGORIES } from './EmailTriageService'

/**
 * Candidate 5 (triage-quality-2026-08-10): the Step B category vocabulary is closed.
 * The measured corpus produced 43 distinct free-text labels in 99 enrichments; these
 * tests pin the normalization that makes the column aggregatable.
 */

describe('normalizeStepBCategory', () => {
  it('passes canonical categories through and preserves the raw value', () => {
    for (const category of STEP_B_CATEGORIES) {
      expect(normalizeStepBCategory(category)).toEqual({ category, category_raw: category })
    }
  })

  it('is case- and separator-insensitive', () => {
    expect(normalizeStepBCategory('Newsletter').category).toBe('newsletter')
    expect(normalizeStepBCategory('TRANSACTIONAL').category).toBe('transactional')
    expect(normalizeStepBCategory('code review').category).toBe('notification')
    expect(normalizeStepBCategory('code-review').category).toBe('notification')
  })

  it('maps the measured synonym families onto one canonical value', () => {
    // transaction / transactional / transaction_notification appeared as three values.
    expect(normalizeStepBCategory('transaction').category).toBe('transactional')
    expect(normalizeStepBCategory('transaction_notification').category).toBe('transactional')
    expect(normalizeStepBCategory('payment').category).toBe('transactional')
    // information / informational / inform appeared as three values.
    expect(normalizeStepBCategory('information').category).toBe('notification')
    expect(normalizeStepBCategory('informational').category).toBe('notification')
    expect(normalizeStepBCategory('Inform').category).toBe('notification')
    expect(normalizeStepBCategory('automated_notification').category).toBe('notification')
    expect(normalizeStepBCategory('devops').category).toBe('notification')
    expect(normalizeStepBCategory('promotional').category).toBe('marketing')
    expect(normalizeStepBCategory('subscription').category).toBe('newsletter')
  })

  it('keeps the verbatim model output as category_raw', () => {
    const result = normalizeStepBCategory('Transaction Notification')
    expect(result).toEqual({ category: 'transactional', category_raw: 'Transaction Notification' })
  })

  it('falls back to general for unknown labels and non-strings', () => {
    expect(normalizeStepBCategory('quantum-flux')).toEqual({
      category: 'general',
      category_raw: 'quantum-flux',
    })
    expect(normalizeStepBCategory(null)).toEqual({ category: 'general', category_raw: null })
    expect(normalizeStepBCategory(undefined)).toEqual({ category: 'general', category_raw: null })
    expect(normalizeStepBCategory(42)).toEqual({ category: 'general', category_raw: null })
    expect(normalizeStepBCategory('   ')).toEqual({ category: 'general', category_raw: null })
  })

  it('bounds category_raw at 64 characters', () => {
    const long = 'x'.repeat(200)
    const result = normalizeStepBCategory(long)
    expect(result.category).toBe('general')
    expect(result.category_raw).toHaveLength(64)
  })
})

describe('mail sorting before a user has chosen anything', () => {
  afterEach(() => vi.unstubAllEnvs())
  it('is on in a self-hosted installation and stays off for hosted users', () => {
    const sorting = () => {
      const { enabled, ai_step_enabled, rspamd_enabled } = emailTriageService.getDefaultSettings()
      return [enabled, ai_step_enabled, rspamd_enabled]
    }
    vi.stubEnv('SARA_DEPLOYMENT_MODE', undefined)
    expect(sorting()).toEqual([false, false, false])
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    expect(sorting()).toEqual([true, true, true])
  })
})
