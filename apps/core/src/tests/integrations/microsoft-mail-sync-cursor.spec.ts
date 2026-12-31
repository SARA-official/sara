/**
 * The two cursors of the Microsoft mail walk, in isolation.
 *
 * `buildMicrosoftMailDeltaCursor` is where the no-skip invariant is actually enforced: it is the
 * only place that decides whether the committed frontier moves. `readMicrosoftMailWalkState` is
 * the other half - it decides whether a stored tail may be trusted, and every rejection has to
 * degrade to a full re-walk from the frontier rather than to a skip.
 */
import { describe, it, expect } from 'vitest'
import {
  MICROSOFT_MAIL_CURSOR_STRATEGY,
  buildMicrosoftMailDeltaCursor,
  readMicrosoftMailWalkState,
  resolveMicrosoftMailSyncBudgetMs,
} from '../../services/ExternalSyncService'

const NOW_MS = Date.parse('2026-08-12T10:00:00.000Z')

const baseInput = {
  nowIso: '2026-08-12T10:00:00.000Z',
  storedWatermark: '2026-08-01T00:00:00.000Z',
  frontier: '2026-08-01T00:00:00.000Z',
  pendingHigh: '2026-08-11T00:00:00.000Z',
  usedFilter: true,
  tailLink: 'page-41',
  filterSince: '2026-08-01T00:00:00.000Z',
  walkStartedAt: '2026-08-12T09:30:00.000Z',
  walkProcessed: 250,
  walkAttempt: 3,
}

describe('resolveMicrosoftMailSyncBudgetMs', () => {
  it('defaults below the calendar budget so both fit one heartbeat lease', () => {
    expect(resolveMicrosoftMailSyncBudgetMs({})).toBe(45_000)
    expect(resolveMicrosoftMailSyncBudgetMs({ MICROSOFT_MAIL_SYNC_BUDGET_MS: 'nonsense' })).toBe(
      45_000
    )
  })

  it('honours an override and clamps it to a sane range', () => {
    expect(resolveMicrosoftMailSyncBudgetMs({ MICROSOFT_MAIL_SYNC_BUDGET_MS: '20000' })).toBe(
      20_000
    )
    expect(resolveMicrosoftMailSyncBudgetMs({ MICROSOFT_MAIL_SYNC_BUDGET_MS: '1' })).toBe(5_000)
    expect(resolveMicrosoftMailSyncBudgetMs({ MICROSOFT_MAIL_SYNC_BUDGET_MS: '99999999' })).toBe(
      600_000
    )
  })
})

describe('buildMicrosoftMailDeltaCursor', () => {
  it('commits the parked watermark and clears the tail once the walk covered its range', () => {
    const cursor = buildMicrosoftMailDeltaCursor({ ...baseInput, walkComplete: true })

    expect(cursor.strategy).toBe(MICROSOFT_MAIL_CURSOR_STRATEGY)
    expect(cursor.last_modified_since).toBe('2026-08-11T00:00:00.000Z')
    expect(cursor.walk).toBeNull()
  })

  it('holds the frontier and records the tail when the walk was interrupted', () => {
    const cursor = buildMicrosoftMailDeltaCursor({ ...baseInput, walkComplete: false })

    // The whole point: the newest observed value is known but must not become the filter floor.
    expect(cursor.last_modified_since).toBe('2026-08-01T00:00:00.000Z')
    expect(cursor.walk).toMatchObject({
      next_link: 'page-41',
      frontier: '2026-08-01T00:00:00.000Z',
      filter_since: '2026-08-01T00:00:00.000Z',
      pending_high: '2026-08-11T00:00:00.000Z',
      processed: 250,
      attempts: 3,
    })
  })

  it('never invents a frontier for an interrupted first import', () => {
    const cursor = buildMicrosoftMailDeltaCursor({
      ...baseInput,
      walkComplete: false,
      storedWatermark: null,
      frontier: null,
      filterSince: null,
    })

    expect(cursor.last_modified_since).toBeNull()
    expect(cursor.walk.pending_high).toBe('2026-08-11T00:00:00.000Z')
  })

  it('keeps the incremental watermark an interrupted backfill has not replaced yet', () => {
    // A backfill deliberately walks from the range cutoff and so has no frontier of its own,
    // but the stored incremental floor still describes covered ground and must survive.
    const cursor = buildMicrosoftMailDeltaCursor({
      ...baseInput,
      walkComplete: false,
      frontier: null,
      filterSince: '2025-08-12T00:00:00.000Z',
    })

    expect(cursor.last_modified_since).toBe('2026-08-01T00:00:00.000Z')
    expect(cursor.walk.frontier).toBeNull()
  })

  it('drops the walk when an interrupted attempt has no usable tail', () => {
    const cursor = buildMicrosoftMailDeltaCursor({
      ...baseInput,
      walkComplete: false,
      tailLink: null,
    })

    expect(cursor.last_modified_since).toBe('2026-08-01T00:00:00.000Z')
    expect(cursor.walk).toBeNull()
  })

  it('falls back to the attempt time only when a completed walk saw nothing at all', () => {
    const cursor = buildMicrosoftMailDeltaCursor({
      ...baseInput,
      walkComplete: true,
      pendingHigh: null,
    })

    expect(cursor.last_modified_since).toBe('2026-08-12T10:00:00.000Z')
  })
})

describe('readMicrosoftMailWalkState', () => {
  const stored = {
    next_link: 'page-41',
    frontier: '2026-08-01T00:00:00.000Z',
    filter_since: '2026-08-01T00:00:00.000Z',
    pending_high: '2026-08-11T00:00:00.000Z',
    used_filter: true,
    started_at: '2026-08-12T09:30:00.000Z',
    processed: 250,
    attempts: 2,
  }

  it('reads a well-formed walk', () => {
    expect(readMicrosoftMailWalkState(stored, NOW_MS)).toEqual(stored)
  })

  it('rejects anything without a usable resume link', () => {
    expect(readMicrosoftMailWalkState(null, NOW_MS)).toBeNull()
    expect(readMicrosoftMailWalkState(undefined, NOW_MS)).toBeNull()
    expect(readMicrosoftMailWalkState('page-41', NOW_MS)).toBeNull()
    expect(readMicrosoftMailWalkState([stored], NOW_MS)).toBeNull()
    expect(readMicrosoftMailWalkState({ ...stored, next_link: '  ' }, NOW_MS)).toBeNull()
  })

  it('rejects a walk with no readable start time', () => {
    expect(readMicrosoftMailWalkState({ ...stored, started_at: 'never' }, NOW_MS)).toBeNull()
    expect(readMicrosoftMailWalkState({ ...stored, started_at: undefined }, NOW_MS)).toBeNull()
  })

  it('expires a stale walk so it stops holding the frontier back', () => {
    const dayLater = NOW_MS + 24 * 60 * 60 * 1000 + 1
    expect(readMicrosoftMailWalkState(stored, dayLater)).toBeNull()
  })

  it('normalises partial payloads instead of trusting them', () => {
    const state = readMicrosoftMailWalkState(
      {
        next_link: 'page-41',
        started_at: '2026-08-12T09:30:00.000Z',
        pending_high: '',
        used_filter: 'yes',
        processed: -4,
        attempts: 'many',
      },
      NOW_MS
    )

    expect(state).toEqual({
      next_link: 'page-41',
      frontier: null,
      filter_since: null,
      pending_high: null,
      used_filter: false,
      started_at: '2026-08-12T09:30:00.000Z',
      processed: 0,
      attempts: 0,
    })
  })
})
