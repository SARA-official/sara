import { describe, expect, it } from 'vitest'

import {
  customAdapter,
  githubAdapter,
  manualAdapter,
  observationContentSha256,
  readPath,
  runAdapters,
  saraAdapter,
  sourceRecordKey,
} from '../src/adapters.js'
import {
  statusCoverage,
  upsertObservation,
  type StatusVocabulary,
  type WorkItem,
} from '../src/index.js'

/**
 * DEV-604's exit proofs: the four source adapters, and the three answers each one must keep apart —
 * what was read, what was skipped and why, and whether the source could be read at all.
 *
 * The tests assert the *reasons*, not only the counts. A skipped record whose reason is missing is
 * indistinguishable from a record that was never there, which is the failure these rules exist to
 * prevent.
 */
const T0 = Date.parse('2026-09-08T15:00:00.000Z')

describe('reading a source', () => {
  it('maps GitHub issues by number, title and state', () => {
    const result = githubAdapter.toObservations(
      [
        { number: '42', title: 'Fix login', state: 'open' },
        { number: '43', title: 'Fix logout', state: 'closed' },
      ],
      T0
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.observations.map((entry) => entry.ref.externalId)).toEqual(['42', '43'])
    expect(result.observations[1].rawStatus).toBe('closed')
    expect(result.skipped).toEqual([])
  })

  it('accepts GitHub numeric issue ids without inventing an identity', () => {
    const result = githubAdapter.toObservations(
      [{ number: 42, title: 'Fix login', state: 'open' }],
      T0
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.observations[0]?.ref.externalId).toBe('42')
    expect(result.observations[0]?.sourceKey).toBe('github:2:42')
  })

  it('distinguishes a source that returned nothing from one that could not be read', () => {
    const empty = githubAdapter.toObservations([], T0)
    expect(empty).toMatchObject({
      ok: true,
      observations: [],
      skipped: [],
      conflicts: [],
      cursor: { schemaVersion: 1, source: 'github', recordCount: 0 },
    })

    const unreadable = githubAdapter.toObservations({ message: 'Bad credentials' }, T0)
    expect(unreadable.ok).toBe(false)
    if (unreadable.ok) return
    expect(unreadable.reason).toMatch(/not a list of records/u)
  })
})

describe('stable keys, hashes and cursors', () => {
  it('keeps keys and hashes stable across observation time and input order', () => {
    const first = githubAdapter.toObservations(
      [
        { number: 42, title: 'Fix login', state: 'open' },
        { number: 7, title: 'Fix logout', state: 'closed' },
      ],
      T0
    )
    const second = githubAdapter.toObservations(
      [
        { number: 7, title: 'Fix logout', state: 'closed' },
        { number: 42, title: 'Fix login', state: 'open' },
      ],
      T0 + 1_000
    )
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) return

    expect(first.observations.map(({ sourceKey }) => sourceKey)).toEqual([
      sourceRecordKey('github', '7'),
      sourceRecordKey('github', '42'),
    ])
    expect(first.observations.map(({ contentSha256 }) => contentSha256)).toEqual(
      second.observations.map(({ contentSha256 }) => contentSha256)
    )
    expect(first.cursor).toEqual(second.cursor)
    expect(first.cursor.snapshotSha256).toMatch(/^[0-9a-f]{64}$/u)
    expect(first.cursor.recordCount).toBe(2)
    expect(first.observations.find(({ ref }) => ref.externalId === '42')?.contentSha256).toBe(
      observationContentSha256({
        ref: { source: 'github', externalId: '42' },
        title: 'Fix login',
        rawStatus: 'open',
      })
    )
    expect(JSON.parse(JSON.stringify(first.cursor))).toEqual(first.cursor)
  })

  it('deduplicates identical rows but rejects a conflicting duplicate key', () => {
    const duplicate = saraAdapter.toObservations(
      [
        { key: 'DEV-604', title: 'Adapters', status: 'open' },
        { key: 'DEV-604', title: 'Adapters', status: 'open' },
      ],
      T0
    )
    expect(duplicate.ok).toBe(true)
    if (!duplicate.ok) return
    expect(duplicate.observations).toHaveLength(1)
    expect(duplicate.conflicts).toEqual([])

    const conflict = saraAdapter.toObservations(
      [
        { key: 'DEV-604', title: 'Adapters', status: 'open' },
        { key: 'DEV-604', title: 'Adapters', status: 'done' },
      ],
      T0
    )
    expect(conflict.ok).toBe(true)
    if (!conflict.ok) return
    expect(conflict.observations).toEqual([])
    expect(conflict.cursor.recordCount).toBe(0)
    expect(conflict.conflicts).toEqual([
      {
        sourceKey: sourceRecordKey('sara', 'DEV-604'),
        externalId: 'DEV-604',
        contentSha256: expect.arrayContaining([
          expect.stringMatching(/^[0-9a-f]{64}$/u),
          expect.stringMatching(/^[0-9a-f]{64}$/u),
        ]),
        reason: 'DUPLICATE_SOURCE_KEY',
      },
    ])
  })
})

describe('a record that cannot be mapped is skipped with a reason', () => {
  it('never invents an external id', () => {
    const result = saraAdapter.toObservations(
      [
        { title: 'No key at all', status: 'open' },
        { key: 'AU-7', title: 'Fine', status: 'open' },
      ],
      T0
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.observations).toHaveLength(1)
    expect(result.skipped).toEqual([
      { hint: 'No key at all', reason: expect.stringContaining('does not invent an identity') },
    ])
  })

  it('names the missing field rather than defaulting it', () => {
    const result = manualAdapter.toObservations([{ id: 'm-1', status: 'open' }], T0)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.observations).toEqual([])
    expect(result.skipped[0]).toMatchObject({ hint: 'm-1', reason: 'no value at title' })
  })

  it('holds a manual import to the same rules as an automated one', () => {
    const result = manualAdapter.toObservations([{ title: 'Typed by hand', status: 'open' }], T0)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // The one place duplicates would be created by design, if identity were optional here.
    expect(result.observations).toEqual([])
    expect(result.skipped).toHaveLength(1)
  })
})

describe('a custom source is configured, not coded', () => {
  it('reads nested paths', () => {
    expect(readPath({ a: { b: { c: 'x' } } }, 'a.b.c')).toBe('x')
    expect(readPath({ a: {} }, 'a.b.c')).toBeUndefined()

    const adapter = customAdapter({
      idPath: 'meta.id',
      titlePath: 'fields.name',
      statusPath: 'fields.state',
    })
    const result = adapter.toObservations(
      [{ meta: { id: 'c-1' }, fields: { name: 'Custom item', state: 'wip' } }],
      T0
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.observations[0]).toMatchObject({
      ref: { source: 'custom', externalId: 'c-1' },
      rawStatus: 'wip',
    })
  })

  it('skips a configured path that is absent instead of substituting a default', () => {
    const adapter = customAdapter({ idPath: 'id', titlePath: 'name', statusPath: 'state' })
    const result = adapter.toObservations([{ id: 'c-2', name: 'Has no state' }], T0)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.skipped[0]).toMatchObject({ hint: 'c-2', reason: 'no value at state' })
  })
})

describe('running several sources', () => {
  it('keeps a failure apart from a small import instead of averaging them', () => {
    const report = runAdapters(
      [
        { adapter: githubAdapter, payload: { message: 'Bad credentials' } },
        {
          adapter: saraAdapter,
          payload: [{ key: 'AU-7', title: 'One item', status: 'open' }],
        },
      ],
      T0
    )
    expect(report.allSourcesRead).toBe(false)
    expect(report.bySource.get('github')).toMatchObject({ ok: false })
    expect(report.bySource.get('sara')).toMatchObject({ ok: true, imported: 1 })
    // The pooled observations carry only what was really read.
    expect(report.observations).toHaveLength(1)
  })

  it('feeds the work-item domain, and its unmapped statuses stay visible', () => {
    const vocabulary: StatusVocabulary = {
      bySource: { manual: {}, sara: { open: 'open' }, github: { open: 'open' }, custom: {} },
    }
    const report = runAdapters(
      [
        {
          adapter: githubAdapter,
          payload: [{ number: '42', title: 'Fix login', state: 'triage' }],
        },
        { adapter: saraAdapter, payload: [{ key: 'AU-7', title: 'Ship it', status: 'open' }] },
      ],
      T0
    )
    let counter = 0
    const items = report.observations.reduce<readonly WorkItem[]>(
      (accumulator, observation) =>
        upsertObservation(accumulator, observation, vocabulary, () => `item-${(counter += 1)}`),
      []
    )
    expect(items).toHaveLength(2)
    expect(statusCoverage(items)).toMatchObject({
      total: 2,
      mapped: 1,
      unknown: 1,
      unmappedRawStatuses: ['triage'],
    })
  })
})
