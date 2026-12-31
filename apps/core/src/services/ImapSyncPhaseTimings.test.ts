import { describe, expect, it } from 'vitest'
import { IMAP_SYNC_PHASES, ImapSyncPhaseTimings } from './ImapSyncPhaseTimings'

describe('IMAP run phase counters', () => {
  it('adds every phase without changing existing counters or measuring an empty run as work', () => {
    const timing = new ImapSyncPhaseTimings(() => 100)
    const counters = { fetched: 0, upserted: 0, skipped: 2, errors: 0, folder_progress: { INBOX: 2 }, resumable: true }
    const saved = timing.withCounters(counters)
    expect(saved).toMatchObject(counters)
    expect(saved.imap_phase_ms).toEqual(Object.fromEntries(IMAP_SYNC_PHASES.map(phase => [phase, 0])))
    expect(saved.imap_phase_messages).toEqual(Object.fromEntries(IMAP_SYNC_PHASES.map(phase => [phase, 0])))
    expect(Object.keys(counters)).not.toContain('imap_phase_ms')
    expect(saved.imap_elapsed_ms).toBe(0)
  })

  it('accounts nested job time once and deduplicates repeated work for the same message', () => {
    let now = 0
    const timing = new ImapSyncPhaseTimings(() => now)
    const upsert = timing.begin('upsert', 'INBOX:1:12')
    now = 10
    const job = timing.begin('per_message_jobs')
    now = 25
    job()
    now = 30
    const secondJob = timing.begin('per_message_jobs')
    now = 35
    secondJob()
    now = 40
    upsert()
    upsert() // Cleanup can safely be repeated without inventing time or messages.
    now = 45
    const saved = timing.withCounters({ fetched: 1 })
    expect(saved.imap_phase_ms).toMatchObject({ upsert: 20, per_message_jobs: 20 })
    expect(saved.imap_phase_messages).toMatchObject({ upsert: 1, per_message_jobs: 1 })
    expect(saved.imap_elapsed_ms).toBe(45)
    expect(saved.imap_unattributed_ms).toBe(5)
  })

  it('persists partial timing through failure cleanup and excludes async-generator consumer backpressure', async () => {
    let now = 0
    const timing = new ImapSyncPhaseTimings(() => now)
    const error = new Error('fixture fetch failure')
    async function* messages() {
      const fetch = timing.begin('fetch', 'INBOX:1:12')
      now += 8
      fetch()
      yield 12
      const nextFetch = timing.begin('fetch')
      try { now += 2; throw error } finally { nextFetch() }
    }
    await expect((async () => {
      for await (const _message of messages()) {
        const write = timing.begin('upsert', 'INBOX:1:12')
        now += 40
        write()
      }
    })()).rejects.toBe(error)
    const saved = timing.withCounters({ fetched: 1, errors: 1 })
    expect(saved.imap_phase_ms).toMatchObject({ fetch: 10, upsert: 40 })
    expect(saved.imap_phase_messages).toMatchObject({ fetch: 1, upsert: 1 })
    expect(saved.imap_unattributed_ms).toBe(0)
  })
})
