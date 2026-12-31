import { describe, expect, it } from 'vitest'

import { toolBrokerRereadNotice } from './ToolBrokerFreshReplay'

describe('Tool Broker fresh replay disclosure', () => {
  it('states the exact re-read time and that old bytes were not reused', () => {
    expect(toolBrokerRereadNotice('2026-09-28T09:42:00.000Z')).toEqual({
      re_read_at: '2026-09-28T09:42:00.000Z',
      stored_result_reused: false,
      message: 'Re-read at 2026-09-28T09:42:00.000Z, stored result not reused.',
    })
  })

  it.each(['', 'yesterday', '2026-09-28T09:42:00Z', '2026-09-28T11:42:00+02:00'])(
    'refuses a noncanonical timestamp: %s',
    (timestamp) => {
      expect(() => toolBrokerRereadNotice(timestamp)).toThrow()
    }
  )
})
