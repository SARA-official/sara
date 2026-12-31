import { describe, expect, it } from 'vitest'

import { fitHistoryRows } from './historyFit'

describe('fitHistoryRows', () => {
  it('never includes a row that only partially fits', () => {
    expect(fitHistoryRows([52, 52, 52], 110, 6, 8)).toBe(1)
    expect(fitHistoryRows([52, 52, 52], 118, 6, 8)).toBe(2)
  })

  it('counts the gap only between rows and respects the list bottom padding', () => {
    expect(fitHistoryRows([52, 52, 52], 170, 6, 8)).toBe(2)
    expect(fitHistoryRows([52, 52, 52], 164, 6, 8)).toBe(2)
  })

  it('shows no row when the available list is empty', () => {
    expect(fitHistoryRows([52], 8, 6, 8)).toBe(0)
    expect(fitHistoryRows([], 300, 6, 8)).toBe(0)
  })
})
