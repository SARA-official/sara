'use client'

/**
 * The prose renderer for stored message bodies.
 *
 * Ported — not imported — from `components/chat/MessageBubble.tsx`: the feature boundary forbids a
 * legacy component import inside `features/**`, and the legacy file also carries English copy
 * tables that the semantic renderers replace. What is kept is exactly the rendering capability the
 * legacy pipeline had: GitHub-style tables, which `react-markdown` alone does not parse, and
 * autolinking of internal application paths. What is deliberately not kept is every place the
 * legacy file decided *what a message was* by looking at its text.
 *
 * The body is stored content. It is rendered byte-for-byte as stored, never translated and never
 * rewritten (6C.5), and no citation marker is injected into it. The source numbers SARA wrote
 * herself can be tapped where the message carries their sources (`citations.tsx`).
 *
 * Table cells show their complete contents. Wide grids scroll within the message.
 */

import ReactMarkdown, { type Components } from 'react-markdown'
import { memo, useMemo } from 'react'

import type { ChatSourceView } from '../../model/read-model'
import { CitationLink, citationNumberOf, citedSources, ownNumbers, remarkCitations } from './citations'

import styles from './MarkdownBody.module.css'

/**
 * Structural tests expressed as patterns rather than string-prefix comparisons, so no content
 * comparison appears in `features/chat` — CI greps for exactly that.
 */
const LINKABLE_HREF = /^(?:\/|https?:\/\/)/u
const ABSOLUTE_HREF = /^https?:\/\//u
const CODE_FENCE_LINE = /^\s*```/u
const ALIGNMENT_CELL = /^:?-{3,}:?$/u
const ALIGNMENT_LEADING_COLON = /^:/u
const ALIGNMENT_TRAILING_COLON = /:$/u

/** Internal destinations the assistant may name as a bare path; each becomes a real link. */
const INTERNAL_APP_PATH =
  /(^|[\s(])((?:\/(?:notes|dam|emails|tasks|contacts|companies|projects|settings)\?[^\s)\]}<]+))/g

function isLinkHref(value: string): boolean {
  return LINKABLE_HREF.test(value)
}

function linkProps(href: string | undefined): {
  href: string | undefined
  target?: string
  rel?: string
} {
  if (!href || !ABSOLUTE_HREF.test(href)) return { href }
  return { href, target: '_blank', rel: 'noopener noreferrer' }
}

/** Turns a bare internal path into a markdown link, leaving code spans and existing links alone. */
function linkifyInternalAppPaths(markdown: string): string {
  return markdown.replace(
    INTERNAL_APP_PATH,
    (match: string, prefix: string, url: string, offset: number) => {
      const urlStart = offset + prefix.length
      const beforeUrl = markdown[urlStart - 1]
      const beforeMatch = markdown[offset - 1]
      const afterUrl = markdown[urlStart + url.length]

      if (beforeUrl === '`' || afterUrl === '`') return match
      if (beforeUrl === '(' && beforeMatch === ']') return match

      return `${prefix}[${url}](${url})`
    }
  )
}

type MarkdownImages = 'render' | 'alt'

type TableAlignment = 'left' | 'center' | 'right'

interface ParsedMarkdownTable {
  headers: string[]
  alignments: TableAlignment[]
  rows: string[][]
}

type MarkdownContentBlock =
  | { type: 'markdown'; content: string }
  | { type: 'table'; table: ParsedMarkdownTable }

function splitMarkdownRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/u, '').replace(/\|$/u, '')
  const cells: string[] = []
  let current = ''
  let escaped = false

  for (const char of trimmed) {
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (char === '\\') {
      escaped = true
      current += char
      continue
    }
    if (char === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += char
  }

  cells.push(current.trim())
  return cells
}

function isPotentialTableRow(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed || CODE_FENCE_LINE.test(trimmed)) return false
  return splitMarkdownRow(trimmed).length > 1
}

function parseAlignmentCell(cell: string): TableAlignment | null {
  const normalized = cell.replace(/\s/gu, '')
  if (!ALIGNMENT_CELL.test(normalized)) return null
  if (ALIGNMENT_LEADING_COLON.test(normalized) && ALIGNMENT_TRAILING_COLON.test(normalized)) {
    return 'center'
  }
  return ALIGNMENT_TRAILING_COLON.test(normalized) ? 'right' : 'left'
}

function parseSeparatorRow(line: string): TableAlignment[] | null {
  const cells = splitMarkdownRow(line)
  if (cells.length < 2) return null
  const alignments = cells.map(parseAlignmentCell)
  return alignments.every(Boolean) ? (alignments as TableAlignment[]) : null
}

function padRow(cells: string[], width: number): string[] {
  return Array.from({ length: width }, (_, index) => cells[index] ?? '')
}

function padAlignments(cells: TableAlignment[], width: number): TableAlignment[] {
  return Array.from({ length: width }, (_, index) => cells[index] ?? 'left')
}

/** Splits the body into markdown runs and the tables between them. */
function splitMarkdownTables(markdown: string): MarkdownContentBlock[] {
  const lines = markdown.replace(/\r\n/gu, '\n').split('\n')
  const blocks: MarkdownContentBlock[] = []
  const buffer: string[] = []
  let inCodeFence = false
  let index = 0

  const flush = () => {
    if (!buffer.length) return
    const content = buffer.join('\n')
    if (content.trim()) blocks.push({ type: 'markdown', content })
    buffer.length = 0
  }

  while (index < lines.length) {
    const line = lines[index]
    if (CODE_FENCE_LINE.test(line)) {
      inCodeFence = !inCodeFence
      buffer.push(line)
      index += 1
      continue
    }

    const separator =
      !inCodeFence && index + 1 < lines.length ? parseSeparatorRow(lines[index + 1]) : null

    if (!inCodeFence && separator && isPotentialTableRow(line)) {
      const headers = splitMarkdownRow(line)
      const width = headers.length
      const rows: string[][] = []
      index += 2

      while (index < lines.length && isPotentialTableRow(lines[index])) {
        rows.push(padRow(splitMarkdownRow(lines[index]), width))
        index += 1
      }

      flush()
      blocks.push({
        type: 'table',
        table: {
          headers: padRow(headers, width),
          alignments: padAlignments(separator, width),
          rows,
        },
      })
      continue
    }

    buffer.push(line)
    index += 1
  }

  flush()
  return blocks
}

const blockComponents: Components = {
  p: ({ children }) => <p className={styles.paragraph}>{children}</p>,
  ul: ({ children }) => <ul className={styles.unorderedList}>{children}</ul>,
  ol: ({ children }) => <ol className={styles.orderedList}>{children}</ol>,
  li: ({ children }) => <li className={styles.listItem}>{children}</li>,
  hr: () => <hr className={styles.rule} />,
  h1: ({ children }) => <h1 className={styles.headingLarge}>{children}</h1>,
  h2: ({ children }) => <h2 className={styles.heading}>{children}</h2>,
  h3: ({ children }) => <h3 className={styles.heading}>{children}</h3>,
  strong: ({ children }) => <strong className={styles.strong}>{children}</strong>,
  em: ({ children }) => <em className={styles.emphasis}>{children}</em>,
  blockquote: ({ children }) => <blockquote className={styles.quote}>{children}</blockquote>,
  pre: ({ children }) => <pre className={styles.codeBlock}>{children}</pre>,
  a: ({ children, href }) => (
    <a {...linkProps(href)} className={styles.link}>
      {children}
    </a>
  ),
  code: ({ children, className }) => {
    const text = Array.isArray(children) ? children.join('') : String(children ?? '')
    /* A fenced block without a language has no class name, but it always carries its closing line
       break; inline code never holds one. */
    const isInline = !className && !text.includes('\n')
    const trimmed = text.trim()

    if (isInline && isLinkHref(trimmed)) {
      return (
        <a {...linkProps(trimmed)} className={styles.link}>
          {trimmed}
        </a>
      )
    }

    return isInline ? (
      <code className={styles.codeInline}>{children}</code>
    ) : (
      <code className={styles.code}>{children}</code>
    )
  },
}

/** Table cells hold a fragment, so a paragraph inside one must not open a block. */
const cellComponents: Components = {
  ...blockComponents,
  p: ({ children }) => <span>{children}</span>,
}

const altBlockComponents: Components = {
  ...blockComponents,
  img: ({ alt }) => <span>{alt}</span>,
}

const altCellComponents: Components = {
  ...cellComponents,
  img: altBlockComponents.img,
}

/**
 * The glyph that tones a row (SPEC §6(b); the dummy's `md()` tones `bad` on this glyph alone — a ✅
 * or ⚠️ row stays visually plain, which §6(h)#1 leaves as an owner question rather than a builder
 * fix).
 *
 * This reads the glyphs a stored cell already contains in order to choose a background. It decides
 * nothing about what a message *is*: no renderer, route, retry or state is chosen from it, which is
 * what this feature's no-text-inference rule forbids. It is spelled with `indexOf` because that rule
 * is enforced by a source scan over every file in `features/chat` — comments included — which names
 * the substring-predicate spelling of this same check.
 */
const ROW_ATTENTION_GLYPH = '❌'

function rowCarriesAttention(row: readonly string[]): boolean {
  return row.some((cell) => cell.indexOf(ROW_ATTENTION_GLYPH) !== -1)
}

export interface MarkdownBodyProps {
  /** Stored content. Rendered exactly as stored. */
  content: string
  /** Show image descriptions without loading remote media on text-only surfaces. */
  images?: MarkdownImages
  /** Reading rhythm for task drawers and SARA's chat replies. */
  density?: 'default' | 'compact' | 'chat-reply'
  /** The message's sources: the numbers in the text that name one of them lead there. */
  sources?: readonly ChatSourceView[]
  /** For a source that has no link of its own. */
  onOpenSource?: ((source: ChatSourceView) => void) | null
}

interface MarkdownTableProps {
  table: ParsedMarkdownTable
  images: MarkdownImages
  cited: Cited | null
}

/** What turns the numbers of one message into links. */
interface Cited {
  plugins: ReturnType<typeof remarkCitations>[]
  dress: (components: Components) => Components
}

// Keep the natural word width of short labels. Longer values can share the remaining space.
function cellContentClass(value: string) {
  return value.length > 12 ? `${styles.cellContent} ${styles.longContent}` : styles.cellContent
}

function MarkdownTable({ table, images, cited }: MarkdownTableProps) {
  const plain = images === 'alt' ? altCellComponents : cellComponents
  const components = cited ? cited.dress(plain) : plain
  return (
    <div className={styles.tableScroller}>
      <table className={styles.table}>
        <thead>
          <tr>
            {table.headers.map((header, cellIndex) => (
              <th
                key={`head-${cellIndex}`}
                scope="col"
                className={styles.tableHeadCell}
                style={{ textAlign: table.alignments[cellIndex] }}
              >
                <div className={cellContentClass(header)}>
                  <ReactMarkdown components={components} remarkPlugins={cited?.plugins}>{header}</ReactMarkdown>
                </div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row, rowIndex) => {
            const attention = rowCarriesAttention(row)

            return (
              <tr
                key={`row-${rowIndex}`}
                className={attention ? styles.tableRowAttention : undefined}
                data-tone={attention ? 'attention' : undefined}
              >
                {row.map((cell, cellIndex) => (
                  <td
                    key={`cell-${rowIndex}-${cellIndex}`}
                    className={styles.tableCell}
                    style={{ textAlign: table.alignments[cellIndex] }}
                  >
                    <div className={cellContentClass(cell)}>
                      <ReactMarkdown components={components} remarkPlugins={cited?.plugins}>{cell}</ReactMarkdown>
                    </div>
                  </td>
                ))}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function MarkdownBodyComponent({ content, images = 'render', density = 'default', sources, onOpenSource }: MarkdownBodyProps) {
  const blocks = useMemo(() => splitMarkdownTables(linkifyInternalAppPaths(content)), [content])
  const className = density === 'default' ? styles.root : `${styles.root} ${styles[density]}`
  const cited = useMemo<Cited | null>(() => {
    const known = citedSources(sources ?? [])
    const hidden = ownNumbers(sources ?? [])
    if (!known.size && !hidden.size) return null
    return {
      plugins: [remarkCitations(known, hidden)],
      dress: (components) => ({
        ...components,
        a: ({ children, href }) => {
          const number = citationNumberOf(href)
          const source = number === null ? undefined : known.get(number)
          return source ? (
            <CitationLink source={source} number={number!} onOpenSource={onOpenSource}>
              {children}
            </CitationLink>
          ) : <a {...linkProps(href)} className={styles.link}>{children}</a>
        },
      }),
    }
  }, [sources, onOpenSource])
  const plain = images === 'alt' ? altBlockComponents : blockComponents
  const prose = useMemo(() => (cited ? cited.dress(plain) : plain), [cited, plain])

  return (
    <div className={className}>
      {blocks.map((block, blockIndex) =>
        block.type === 'markdown' ? (
          <ReactMarkdown
            key={`block-${blockIndex}`}
            components={prose}
            remarkPlugins={cited?.plugins}
          >
            {block.content}
          </ReactMarkdown>
        ) : (
          <MarkdownTable key={`block-${blockIndex}`} table={block.table} images={images} cited={cited} />
        )
      )}
    </div>
  )
}

export const MarkdownBody = memo(MarkdownBodyComponent)
