import de from '../../../messages/de/navigation.json'
import en from '../../../messages/en/navigation.json'
import { describe, expect, it } from 'vitest'

describe('SARA navigation destination labels', () => {
  it.each([
    ['de', de],
    ['en', en],
  ])('uses SARA for the visible area and route label in %s', (_locale, messages) => {
    expect(messages.areas.ask).toBe('SARA')
    expect(messages.modules.chat).toBe('SARA')
  })
})
