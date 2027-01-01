import { readFileSync } from 'node:fs'
import path from 'node:path'

import { render } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it } from 'vitest'

import { presentSemanticMessage } from '../../../model/semantic-message'
import { MarkdownBody } from '../MarkdownBody'
import { SemanticMessage } from '../SemanticMessage'
import { messageView, testMessages } from './test-harness'

const catalogue = {
  de: JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/de/chat.json'), 'utf8')),
  en: JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/en/chat.json'), 'utf8')),
} as const

const BODY_CSS = readFileSync(
  path.resolve(process.cwd(), 'src/features/chat/panes/conversation/MarkdownBody.module.css'),
  'utf8'
)
const TABLE_CSS = readFileSync(
  path.resolve(process.cwd(), 'src/design-system/patterns/ProseTable/ProseTable.module.css'),
  'utf8'
)

function renderMessage(role: 'user' | 'assistant', content: string, locale: 'de' | 'en' = 'de') {
  const message = messageView({ role, content, semanticType: 'plain' })

  return render(
    <NextIntlClientProvider
      locale={locale}
      timeZone="Europe/Vienna"
      messages={{
        status: testMessages.status,
        errors: testMessages.errors,
        chat: catalogue[locale],
      }}
    >
      <SemanticMessage
        message={message}
        presentation={presentSemanticMessage(message)}
        onAnswerProposal={null}
        onOpenRun={null}
      />
    </NextIntlClientProvider>
  )
}

const LONG_CELL = 'Der Vertragstext wiederholt sich, bis die Zelle deutlich länger ist. '.repeat(6)

const STATUS_TABLE = [
  '| Name | Status | Hinweis |',
  '| --- | --- | --- |',
  '| Alpha | ✅ | geprüft |',
  '| Beta | ❌ | Nachweis fehlt |',
  '| Gamma | ⚠️ | Rückfrage offen |',
].join('\n')

/** Twelve columns: wider than any phone pane, so it has to scroll rather than push. */
const WIDE_TABLE = [
  `| ${Array.from({ length: 12 }, (_, i) => `S${i + 1}`).join(' | ')} |`,
  `| ${Array.from({ length: 12 }, () => '---').join(' | ')} |`,
  `| ${Array.from({ length: 12 }, (_, i) => `Wert ${i + 1}`).join(' | ')} |`,
].join('\n')

const LONG_TABLE = ['| Feld | Wert |', '| --- | --- |', `| Lang | ${LONG_CELL} |`].join('\n')

describe('a chat table', () => {
  it('scrolls in its own container in an assistant turn', () => {
    const { container } = renderMessage('assistant', WIDE_TABLE)

    const table = container.querySelector('table')
    expect(table).not.toBeNull()

    const scroller = table?.parentElement
    expect(scroller?.className).toContain('tableScroller')
    /* The scroller is the table's own box, not the message body's root. */
    expect(scroller?.className).not.toContain('root')
    expect(container.querySelectorAll('table')).toHaveLength(1)
  })

  it('leaves a user turn verbatim — a pasted pipe row is text, not a table', () => {
    /* Decided 2026-10-10: the "user messages too" half of D6 is withdrawn; the documented
       intent "user turns are never parsed as markdown" stands. */
    const { container } = renderMessage('user', WIDE_TABLE)

    expect(container.querySelector('table')).toBeNull()
    expect(container.textContent).toContain('| S1 | S2 |')
  })

  it('tones only the row that carries the ❌ glyph', () => {
    const { container } = renderMessage('assistant', STATUS_TABLE)

    const rows = Array.from(container.querySelectorAll('tbody tr'))
    expect(rows).toHaveLength(3)

    expect(rows[0]?.getAttribute('data-tone')).toBeNull()
    expect(rows[1]?.getAttribute('data-tone')).toBe('attention')
    expect(rows[1]?.className).toContain('tableRowAttention')
    expect(rows[2]?.getAttribute('data-tone')).toBeNull()
  })

  it('keeps the attention tone in the stylesheet on the shared warning surface', () => {
    /* --sara-color-status-warning-bg is the pale amber tone (§6(b)); asserting the token is
       what stops a later pass from hardcoding a hex or swapping in the louder warning solid. */
    expect(TABLE_CSS).toMatch(/\.tableRowAttention \.tableCell \{[^}]*--sara-color-status-warning-bg/)
  })

  it.each(['de', 'en'] as const)('shows a long value in full without a toggle (%s)', (locale) => {
    const { container } = renderMessage('assistant', LONG_TABLE, locale)

    expect(container.querySelectorAll('tbody td')[1]?.textContent).toBe(LONG_CELL.trim())
    expect(container.querySelector('table button')).toBeNull()
    expect(TABLE_CSS).not.toContain('line-clamp')
  })

  it('preserves alignment, long links and inline code, leaving fenced code separate', () => {
    const token = 'abc'.repeat(100)
    const url = `https://example.com/${token}`
    const { container } = renderMessage('assistant', [
      '| Nr. | Link | Code |',
      '| ---: | :---: | :--- |',
      `| 1 | [${url}](${url}) | \`${token}\` |`,
      '',
      '```txt',
      token,
      '```',
    ].join('\n'))

    for (const selector of ['th', 'td']) {
      const cells = Array.from(container.querySelectorAll<HTMLElement>(selector))
      expect(cells.map((cell) => cell.style.textAlign)).toEqual(['right', 'center', 'left'])
    }
    expect(container.querySelectorAll('th[scope="col"]')).toHaveLength(3)
    const contents = container.querySelectorAll('td > div')
    expect(contents[0]?.className).not.toContain('longContent')
    expect(contents[1]?.className).toContain('longContent')
    expect(contents[2]?.className).toContain('longContent')
    const link = container.querySelector('td a')
    expect(link?.getAttribute('href')).toBe(url)
    expect(link?.textContent).toBe(url)
    expect(container.querySelector('td code')?.textContent).toBe(token)
    expect(container.querySelector('pre')?.className).toContain('codeBlock')
    expect(container.querySelector('pre code')?.textContent?.trim()).toBe(token)
  })
})

describe('a table never widens the pane at 390px', () => {
  /* jsdom performs no layout, so the widening guarantee is asserted on the declarations that carry
     it — the same source-computed approach DECISIONS D7 asks for — and measured for real in the
     Playwright harness at 390px. */
  function rule(selector: string, source = TABLE_CSS): string {
    /* Anchored to a line start so `.table {` cannot resolve inside `.tableScroller {`. */
    const css = `\n${source}`
    const start = css.indexOf(`\n${selector}`)
    expect(start, `missing rule ${selector}`).toBeGreaterThan(-1)
    const end = css.indexOf('}', start)
    return css.slice(start, end)
  }

  it('gives the scroller its own overflow and a hard width cap', () => {
    const scroller = rule('.tableScroller {')

    expect(scroller).toMatch(/overflow-x: auto;/)
    expect(scroller).toMatch(/max-width: 100%;/)
    expect(scroller).toMatch(/min-width: 0;/)
    expect(scroller).toMatch(/width: 100%;/)
    expect(scroller).toMatch(/box-sizing: border-box;/)
  })

  it('uses the available width with content-dependent columns', () => {
    const table = rule('.table {')

    expect(table).toMatch(/width: 100%;/)
    expect(table).toMatch(/table-layout: auto;/)
  })

  it('keeps the body root from establishing a width of its own', () => {
    const root = rule('.root {', BODY_CSS)

    expect(root).toMatch(/min-width: 0;/)
    expect(root).toMatch(/max-width: 100%;/)
  })

  it('wraps long tokens in cells without breaking every word or changing code blocks', () => {
    const content = rule('.cellContent {')
    expect(content).toMatch(/overflow-wrap: break-word;/)
    expect(content).toMatch(/word-break: normal;/)
    expect(rule('.longContent {')).toMatch(/overflow-wrap: anywhere;/)
    expect(rule('.longContent {')).toMatch(/min-width: [1-9]\d*ch;/)
    expect(rule('.cellContent a,')).toMatch(/word-break: normal;/)
    expect(rule('.codeBlock {', BODY_CSS)).toMatch(/overflow-x: auto;/)
  })
})

describe('stored Markdown with images as alt text', () => {
  it('keeps formatting and image descriptions in prose, headers and cells without loading images', () => {
    const content = [
      '**Stored emphasis**',
      '',
      '- Stored list item',
      '',
      '![Prose image](https://example.com/prose.png)',
      '',
      '| ![Header image](https://example.com/header.png) | Value |',
      '| --- | --- |',
      '| ![Cell image](https://example.com/cell.png) | **Stored cell** |',
    ].join('\n')
    const { container, rerender } = render(
      <NextIntlClientProvider locale="en" messages={{ chat: catalogue.en }}>
        <MarkdownBody content={content} images="alt" />
      </NextIntlClientProvider>
    )

    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('strong')?.textContent).toBe('Stored emphasis')
    expect(container.querySelector('ul li')?.textContent).toBe('Stored list item')
    expect(container.querySelector('table')?.parentElement?.className).toContain('tableScroller')
    expect(container.querySelector('th')?.textContent).toBe('Header image')
    expect(container.querySelector('td')?.textContent).toBe('Cell image')
    expect(container.textContent).toContain('Prose image')

    rerender(
      <NextIntlClientProvider locale="en" messages={{ chat: catalogue.en }}>
        <MarkdownBody content={content} />
      </NextIntlClientProvider>
    )
    expect(container.querySelectorAll('img')).toHaveLength(3)
  })
})


describe('stored Markdown density', () => {
  it('opts into compact prose while leaving the default unchanged', () => {
    const { container, rerender } = render(<MarkdownBody content="Stored paragraph" density="compact" />)
    expect(container.firstElementChild?.className).toContain('compact')

    rerender(<MarkdownBody content="Stored paragraph" />)
    expect(container.firstElementChild?.className).not.toContain('compact')
  })
})

describe('a fenced block without a language', () => {
  it('is a block, not code in a sentence', () => {
    const { container } = renderMessage('assistant', ['```', 'H1   Title', '     Byline', '```', '', 'and `inline` code'].join('\n'))

    expect(container.querySelector('pre code')?.className).not.toContain('codeInline')
    expect(container.querySelector('p code')?.className).toContain('codeInline')
  })
})
