import { describe, expect, it } from 'vitest'
import {
  IMAP_FETCH_BATCH_SIZE,
  capImapUidList,
  compressImapUidSet,
  planImapFetchBatches,
} from './imapFetchBatches'

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i)

describe('compressImapUidSet', () => {
  it('collapses consecutive runs and never spans a gap', () => {
    expect(compressImapUidSet([5, 6, 7, 8, 9, 12, 20, 21])).toBe('5:9,12,20:21')
    expect(compressImapUidSet([1, 3, 5])).toBe('1,3,5')
    expect(compressImapUidSet([7])).toBe('7')
    expect(compressImapUidSet([])).toBe('')
  })

  it('does not treat unordered or repeated UIDs as a range', () => {
    expect(compressImapUidSet([4, 3, 2])).toBe('4,3,2')
    expect(compressImapUidSet([2, 2, 3])).toBe('2,2:3')
  })
})

describe('capImapUidList', () => {
  it('takes the lowest (first) UIDs and leaves the input untouched', () => {
    const uids = range(1, 10)
    expect(capImapUidList(uids, 3)).toEqual([1, 2, 3])
    expect(uids).toHaveLength(10)
  })

  it('treats a missing, zero or negative limit as uncapped', () => {
    expect(capImapUidList([1, 2, 3], undefined)).toEqual([1, 2, 3])
    expect(capImapUidList([1, 2, 3], 0)).toEqual([1, 2, 3])
    expect(capImapUidList([1, 2, 3], -5)).toEqual([1, 2, 3])
  })

  it('returns everything when the limit exceeds the list', () => {
    expect(capImapUidList([1, 2], 100)).toEqual([1, 2])
  })
})

describe('planImapFetchBatches', () => {
  it('returns no batch for an empty list', () => {
    expect(planImapFetchBatches([], { maxResults: 10 })).toEqual([])
  })

  it('splits into batches of at most batchSize and keeps order', () => {
    const batches = planImapFetchBatches(range(1, 11), { batchSize: 4 })
    expect(batches.map((b) => b.uids)).toEqual([[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11]])
    expect(batches.map((b) => b.set)).toEqual(['1:4', '5:8', '9:11'])
  })

  it('caps to maxResults before batching so a chunk never fetches more than the limit', () => {
    const batches = planImapFetchBatches(range(1, 37000), { maxResults: 2500, batchSize: 500 })
    expect(batches).toHaveLength(5)
    expect(batches.reduce((n, b) => n + b.uids.length, 0)).toBe(2500)
    expect(batches[0]!.set).toBe('1:500')
    expect(batches[4]!.set).toBe('2001:2500')
  })

  it('handles a cap that ends mid-batch', () => {
    const batches = planImapFetchBatches(range(1, 100), { maxResults: 7, batchSize: 5 })
    expect(batches.map((b) => b.uids.length)).toEqual([5, 2])
  })

  it('uses the default batch size and keeps the command line short for a 37k folder', () => {
    const batches = planImapFetchBatches(range(1, 37646))
    expect(IMAP_FETCH_BATCH_SIZE).toBe(500)
    expect(batches).toHaveLength(76)
    expect(Math.max(...batches.map((b) => b.uids.length))).toBe(500)
    expect(batches.every((b) => b.set.length < 64)).toBe(true)
  })

  it('keeps sparse UIDs exact, never spanning gaps, even within a batch', () => {
    const [batch] = planImapFetchBatches([10, 11, 13, 14, 15, 40], { batchSize: 500 })
    expect(batch!.set).toBe('10:11,13:15,40')
  })

  it('falls back to the default batch size for an invalid batchSize', () => {
    expect(planImapFetchBatches(range(1, 501), { batchSize: 0 })).toHaveLength(2)
  })
})
