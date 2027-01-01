import { describe, expect, it } from 'vitest'

import { markdownToSafeVisualHtml, visualHtmlToMarkdown } from '../lib/editor/markdown'

const MARKDOWN = [
  '## Offer',
  '| Item | Owner | Due | Amount | Comment |',
  '| :--- | --- | :---: | ---: | --- |',
  '| **Alpha** | Sales | 31.12. | 1200 | [link](https://example.com) and `code` |',
  '| Beta | ❌ | - | 3 | a \\ backslash |',
  'After the table.',
].join('\n')

describe('a note with a table', () => {
  it('draws it with the shared table style', () => {
    const root = document.createElement('div')
    root.innerHTML = markdownToSafeVisualHtml(MARKDOWN)
    expect(root.querySelector('[data-md-table]')?.className).toContain('tableScroller')
    expect(root.querySelectorAll('th')).toHaveLength(5)
    expect(root.querySelectorAll('td')[3]?.className).toContain('alignRight')
    expect(root.querySelector('tbody tr:last-child')?.className).toContain('tableRowAttention')
  })

  it('saves the table exactly as it was stored', () => {
    const root = document.createElement('div')
    root.innerHTML = markdownToSafeVisualHtml(MARKDOWN)
    const table = MARKDOWN.split('\n').slice(1, 5).join('\n')
    expect(visualHtmlToMarkdown(root)).toBe(`## Offer\n\n${table}\n\nAfter the table.`)
  })
})
