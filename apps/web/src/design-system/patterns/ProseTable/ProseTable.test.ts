import { describe, expect, it } from 'vitest'

import { proseTable, proseTableContentClass } from './proseTable'

describe('proseTable', () => {
  it('names every part and lets only longer values share the room', () => {
    for (const value of Object.values(proseTable)) expect(value).not.toBe('')
    expect(proseTableContentClass('short')).not.toContain('longContent')
    expect(proseTableContentClass('a clearly longer value')).toContain('longContent')
    expect(proseTableContentClass('a clearly longer value')).not.toContain('runningText')
    expect(proseTableContentClass('a whole sentence that explains what this server is used for')).toContain('runningText')
    expect(proseTableContentClass('[label](https://example.com/a/very/long/address/that/nobody/reads)')).not.toContain('runningText')
  })
})
