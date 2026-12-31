import { describe, expect, it } from 'vitest'
import { wrapPastedBlocks } from './pastedBlocks'

const wrap = (content: string, blocks: Array<{ start: number; end: number; author_label?: string }>) =>
  wrapPastedBlocks(content, JSON.stringify(blocks))

describe('pasted block markers', () => {
  it('wraps a paste in inserted_text, names the unknown author in English and keeps the span on its own text', () => {
    const content = 'Owner words. Pasted report.'
    const wrapped = wrap(content, [{ start: 13, end: content.length, author_label: 'unbekannt' }])

    expect(wrapped.content).toBe('Owner words. <inserted_text author="unknown">Pasted report.</inserted_text>')
    const [block] = wrapped.blocks
    expect(wrapped.content!.slice(block!.start, block!.end)).toBe('Pasted report.')
    expect(block!.author_label).toBe('unknown')
  })

  it('keeps the owner label unchanged', () => {
    expect(wrap('a b c', [{ start: 2, end: 3, author_label: 'owner' }]).content)
      .toBe('a <inserted_text author="owner">b</inserted_text> c')
  })

  it('falls back to unknown without a label and never lets markup into the marker', () => {
    expect(wrap('ab', [{ start: 0, end: 2 }]).content).toBe('<inserted_text author="unknown">ab</inserted_text>')
    expect(wrap('ab', [{ start: 0, end: 2, author_label: 'no"<pe>' }]).content)
      .toBe('<inserted_text author="nope">ab</inserted_text>')
  })

  it('leaves historical German markers and invalid spans readable as stored text', () => {
    const historical = 'Owner <eingefuegt verfasser="unbekannt">pasted</eingefuegt> words.'
    expect(wrap(historical, []).content).toBe(historical)
    const content = 'short text'
    expect(wrap(content, [{ start: 5, end: 500 }]).content).toBe(content)
  })
})
