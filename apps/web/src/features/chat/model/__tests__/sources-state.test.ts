import { describe, expect, it } from 'vitest'

import type { ChatMessageCoverage } from '../read-model'
import { partialCoverageDetail, sourcesEmptyReason } from '../sources-state'

const COMPLETE: ChatMessageCoverage = { status: 'complete', detail: null, gaps: [], read: null }
const PARTIAL: ChatMessageCoverage = {
  status: 'partial',
  detail: 'Two mailboxes were not reachable.',
  gaps: ['Postfach Vertrieb'],
  read: null,
}

describe('sources rail empty reason', () => {
  it('names "no turn selected" before anything else', () => {
    expect(sourcesEmptyReason({ messageId: null, sourceCount: 0, coverage: PARTIAL })).toBe(
      'no_turn_selected'
    )
  })

  it('names "no sources" when a turn is open, coverage is complete and it cited nothing', () => {
    expect(sourcesEmptyReason({ messageId: 'm1', sourceCount: 0, coverage: COMPLETE })).toBe(
      'no_sources'
    )
  })

  it('names "no sources" when the backend published no coverage at all', () => {
    expect(sourcesEmptyReason({ messageId: 'm1', sourceCount: 0, coverage: null })).toBe(
      'no_sources'
    )
  })

  it('names partial coverage over an empty list — the two are different disclosures', () => {
    expect(sourcesEmptyReason({ messageId: 'm1', sourceCount: 0, coverage: PARTIAL })).toBe(
      'partial_coverage'
    )
  })

  it('names partial coverage even when the turn did cite sources', () => {
    expect(sourcesEmptyReason({ messageId: 'm1', sourceCount: 4, coverage: PARTIAL })).toBe(
      'partial_coverage'
    )
  })

  it('says nothing when a turn is open, coverage is complete and sources are present', () => {
    expect(sourcesEmptyReason({ messageId: 'm1', sourceCount: 4, coverage: COMPLETE })).toBeNull()
  })
})

describe('partial coverage detail', () => {
  it('carries the backend sentence only while coverage is partial', () => {
    expect(partialCoverageDetail(PARTIAL)).toBe('Two mailboxes were not reachable.')
    expect(partialCoverageDetail(COMPLETE)).toBeNull()
    expect(partialCoverageDetail(null)).toBeNull()
  })
})
