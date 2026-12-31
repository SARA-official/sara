import { describe, expect, it } from 'vitest'
import { markdownToTelegramHtml } from './markdownToTelegramHtml'

describe('markdownToTelegramHtml', () => {
  it('converts headings and emphasis', () => {
    const html = markdownToTelegramHtml('# Title\n**Bold** and *italic* and ~~gone~~')
    expect(html).toContain('<b>Title</b>')
    expect(html).toContain('<b>Bold</b>')
    expect(html).toContain('<i>italic</i>')
    expect(html).toContain('<s>gone</s>')
  })

  it('converts links and inline code', () => {
    const html = markdownToTelegramHtml('Use [SARA](https://example.com) and `npm run dev`')
    expect(html).toContain('<a href="https://example.com">SARA</a>')
    expect(html).toContain('<code>npm run dev</code>')
  })

  it('converts fenced code blocks', () => {
    const html = markdownToTelegramHtml('```ts\nconst a = 1 < 2\n```')
    expect(html).toContain('<pre>')
    expect(html).toContain('const a = 1 &lt; 2')
    expect(html).toContain('</pre>')
  })

  it('converts list items', () => {
    const html = markdownToTelegramHtml('- one\n2. two')
    expect(html).toContain('• one')
    expect(html).toContain('• two')
  })
})
