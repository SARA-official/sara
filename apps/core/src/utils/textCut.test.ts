import { describe, expect, it } from 'vitest'
import { serializeToolBrokerPersistenceValue } from '../toolbroker/ToolBrokerPersistenceBudget'
import { cutText, databaseJson } from './textCut'

describe('a cut through a text', () => {
  const text = 'Dialekt \u{1F60F} fertig'

  it('leaves out an emoji on either edge whole and changes nothing else', () => {
    expect(cutText(text, 0, 9)).toBe('Dialekt ')
    expect(cutText(text, 0, 10)).toBe('Dialekt \u{1F60F}')
    expect(cutText(text, 9, text.length)).toBe(' fertig')
    expect(cutText(text, 8, 200)).toBe('\u{1F60F} fertig')
    expect(cutText(text, 0, 5)).toBe('Diale')
  })

  it('stores what another cut has split, and keeps whole characters and written escapes', () => {
    const value = { half: text.slice(0, 9), whole: text, written: 'the letters \\ud83d' }
    expect(JSON.parse(databaseJson(value))).toEqual({ ...value, half: 'Dialekt \uFFFD' })
    expect(serializeToolBrokerPersistenceValue(value).bytes.toString('utf8')).not.toMatch(/(?<!\\)\\ud83d/)
    expect(databaseJson(null)).toBe('null')
  })
})
