/**
 * — an absent expected total must never render as a percentage.
 *
 * The counter bags below are the ones measured on the shared dev database on 2026-08-14.
 */
import { describe, expect, it } from 'vitest'
import { resolveSyncRunProgress } from './sync-run-progress'

describe('resolveSyncRunProgress', () => {
  it('refuses the 99% that Microsoft mail reports with expected_total: 0', () => {
    const progress = resolveSyncRunProgress({
      expected_total: 0,
      fetched: 1,
      progress_percent: 99,
    })

    expect(progress.mode).toBe('count')
    expect(progress.percent).toBeNull()
    expect(progress.expectedTotal).toBeNull()
    expect(progress.label).toBe('1 processed')
  })

  it('also refuses the literal 100 the success path writes with no denominator', () => {
    const progress = resolveSyncRunProgress({
      expected_total: 0,
      fetched: 12,
      progress_percent: 100,
    })

    expect(progress.mode).toBe('count')
    expect(progress.percent).toBeNull()
    expect(progress.label).toBe('12 processed')
  })

  it('keeps the percentage when the provider gave a real total', () => {
    const progress = resolveSyncRunProgress({
      expected_total: 67,
      fetched: 64,
      progress_percent: 96,
    })

    expect(progress.mode).toBe('percent')
    expect(progress.percent).toBe(96)
    expect(progress.label).toBe('64 of 67 processed')
  })

  it('derives the percentage when the writer did not record one', () => {
    const progress = resolveSyncRunProgress({ expected_total: 200, fetched: 50 })
    expect(progress.percent).toBe(25)
  })

  it('clamps a percentage that overshoots its own total', () => {
    const progress = resolveSyncRunProgress({
      expected_total: 10,
      fetched: 25,
      progress_percent: 250,
    })
    expect(progress.percent).toBe(100)
  })

  it('says nothing rather than zero when no counters exist at all', () => {
    const progress = resolveSyncRunProgress({})
    expect(progress.mode).toBe('unknown')
    expect(progress.percent).toBeNull()
    expect(progress.processed).toBeNull()
    expect(progress.label).toBe('No progress reported')
  })

  it('tolerates a null or non-object counter bag', () => {
    expect(resolveSyncRunProgress(null).mode).toBe('unknown')
    expect(resolveSyncRunProgress('nonsense').mode).toBe('unknown')
    expect(resolveSyncRunProgress([1, 2, 3]).mode).toBe('unknown')
  })

  it('reads jsonb round-tripped numeric strings', () => {
    const progress = resolveSyncRunProgress({ expected_total: '67', fetched: '64' })
    expect(progress.mode).toBe('percent')
    expect(progress.percent).toBe(96)
  })

  it('falls back to `processed` when the bag has no `fetched`', () => {
    expect(resolveSyncRunProgress({ processed: 8 }).label).toBe('8 processed')
  })

  it('carries the folder, label and phase context through untouched', () => {
    const progress = resolveSyncRunProgress({
      fetched: 3,
      current_folder: 'INBOX/Archive',
      current_label: 'CATEGORY_UPDATES',
      phase: 'listing_messages',
    })

    expect(progress.currentFolder).toBe('INBOX/Archive')
    expect(progress.currentLabel).toBe('CATEGORY_UPDATES')
    expect(progress.phase).toBe('listing_messages')
  })

  it('treats a negative expected total as no total', () => {
    expect(resolveSyncRunProgress({ expected_total: -5, fetched: 2 }).mode).toBe('count')
  })
})
