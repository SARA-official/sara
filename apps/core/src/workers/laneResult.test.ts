import { describe, expect, it } from 'vitest'
import { assertLaneExecutionSucceeded, LaneExecutionFailedError } from './laneResult'

describe('assertLaneExecutionSucceeded', () => {
  it('returns successful lane executor results unchanged', () => {
    const result = { success: true, item_id: 'item-1', sync_status: 'partial',
      continuation_required: true, deferred_reason: 'IMAP_IMPORT_ALREADY_RUNNING' }
    expect(assertLaneExecutionSucceeded(result)).toBe(result)
  })

  it('throws failed lane executor results so BullMQ records a real failure', () => {
    expect(() =>
      assertLaneExecutionSucceeded({
        success: false,
        item_id: 'item-2',
        error: 'native extraction failed',
      })
    ).toThrow(LaneExecutionFailedError)
  })
})
