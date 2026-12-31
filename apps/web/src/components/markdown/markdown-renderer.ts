'use client'

import DOMPurify from 'dompurify'
import { Children, isValidElement, type ReactNode } from 'react'
import Markdown from 'react-markdown'

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function parseInlineMarkdownToHtml(text: string): string {
  let html = escapeHtml(text)
  html = html.replace(
    /!\[([^\]]*)\]\(((?:https?:\/\/|\/)[^\s)]+)\)/g,
    '<img src="$2" alt="$1" loading="lazy" referrerpolicy="no-referrer" />'
  )
  html = html.replace(
    /(?<!!)\[([^\]]+)\]\(((?:https?:\/\/|\/)[^\s)]+)\)/g,
    '<a href="$2" class="text-primary underline underline-offset-2" target="_blank" rel="noreferrer">$1</a>'
  )
  html = html.replace(/(\*\*|__)(.+?)\1/g, '<strong>$2</strong>')
  html = html.replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
  html = html.replace(/_([^_]+)_/g, '<em>$1</em>')
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>')
  return html
}

function encodeDataValue(value: string): string {
  return encodeURIComponent(value)
}

function parseTableCells(line: string): string[] {
  const normalized = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return normalized.split('|').map((cell) => cell.trim())
}

function markdownToVisualHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  let i = 0

  const renderListBlock = (startIndex: number): { html: string; nextIndex: number } => {
    type StackEntry = { level: number; type: 'ul' | 'ol'; liOpen: boolean }
    const stack: StackEntry[] = []
    const parts: string[] = []
    let idx = startIndex

    const closeUntilLevel = (targetLevel: number) => {
      while (stack.length > 0 && stack[stack.length - 1].level > targetLevel) {
        const top = stack.pop()!
        if (top.liOpen) parts.push('</li>')
        parts.push(`</${top.type}>`)
      }
    }

    while (idx < lines.length) {
      const raw = lines[idx]
      const match = raw.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/)
      if (!match) break

      const spaces = match[1].replace(/\t/g, '  ').length
      const level = Math.floor(spaces / 2)
      const marker = match[2]
      const type: 'ul' | 'ol' = marker.endsWith('.') ? 'ol' : 'ul'
      let content = match[3].trim()
      let taskMark: 'checked' | 'unchecked' | null = null
      const taskMatch = content.match(/^\[( |x|X)\]\s+(.*)$/)
      if (taskMatch && type === 'ul') {
        taskMark = taskMatch[1].toLowerCase() === 'x' ? 'checked' : 'unchecked'
        content = taskMatch[2]
      }

      const currentTop = stack[stack.length - 1]
      const shouldNestBulletUnderOrderedItem = Boolean(
        currentTop &&
        currentTop.liOpen &&
        currentTop.level === level &&
        currentTop.type === 'ol' &&
        type === 'ul'
      )

      const effectiveLevel = shouldNestBulletUnderOrderedItem ? level + 1 : level

      closeUntilLevel(effectiveLevel)

      const top = stack[stack.length - 1]
      if (!top || top.level < effectiveLevel || top.type !== type) {
        if (top && top.liOpen && top.level < effectiveLevel) {
          // Keep parent <li> open; nested list will be inside it.
        } else if (top && top.liOpen && top.level === effectiveLevel) {
          parts.push('</li>')
          top.liOpen = false
        }
        parts.push(`<${type}>`)
        stack.push({ level: effectiveLevel, type, liOpen: false })
      } else if (top.level === effectiveLevel && top.liOpen) {
        parts.push('</li>')
        top.liOpen = false
      }

      const current = stack[stack.length - 1]
      const renderedContent = parseInlineMarkdownToHtml(content)
      if (taskMark) {
        const checked = taskMark === 'checked' ? ' checked' : ''
        parts.push(
          `<li data-task-item="${taskMark}"><label class="inline-flex items-start gap-2"><input type="checkbox"${checked} data-task-toggle="1" />` +
            `<span>${renderedContent}</span></label>`
        )
      } else {
        parts.push(`<li>${renderedContent}`)
      }
      current.liOpen = true
      idx += 1
    }

    closeUntilLevel(-1)
    return { html: parts.join(''), nextIndex: idx }
  }

  while (i < lines.length) {
    const raw = lines[i]
    const line = raw.trimEnd()

    if (!line.trim()) {
      out.push('<p><br></p>')
      i += 1
      continue
    }

    if (/^####\s+/.test(line)) {
      out.push(`<h4>${parseInlineMarkdownToHtml(line.replace(/^####\s+/, ''))}</h4>`)
      i += 1
      continue
    }
    if (/^###\s+/.test(line)) {
      out.push(`<h3>${parseInlineMarkdownToHtml(line.replace(/^###\s+/, ''))}</h3>`)
      i += 1
      continue
    }
    if (/^##\s+/.test(line)) {
      out.push(`<h2>${parseInlineMarkdownToHtml(line.replace(/^##\s+/, ''))}</h2>`)
      i += 1
      continue
    }
    if (/^#\s+/.test(line)) {
      out.push(`<h1>${parseInlineMarkdownToHtml(line.replace(/^#\s+/, ''))}</h1>`)
      i += 1
      continue
    }

    if (/^```/.test(line.trim())) {
      const lang = line.trim().replace(/^```/, '').trim()
      const block: string[] = []
      i += 1
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        block.push(lines[i])
        i += 1
      }
      if (i < lines.length && /^```/.test(lines[i].trim())) i += 1
      const rawCode = block.join('\n')
      out.push(
        `<pre contenteditable="false" data-md-raw="${encodeDataValue(rawCode)}" data-md-fence="${escapeHtml(lang)}">` +
          `<code>${escapeHtml(rawCode)}</code></pre>`
      )
      continue
    }

    if (line.trim() === '---') {
      out.push('<hr />')
      i += 1
      continue
    }

    if (/^>/.test(line.trim())) {
      const quoteLines: string[] = []
      while (i < lines.length && /^>/.test(lines[i].trim())) {
        quoteLines.push(lines[i].replace(/^\s*> ?/, ''))
        i += 1
      }
      out.push(`<blockquote>${markdownToVisualHtml(quoteLines.join('\n'))}</blockquote>`)
      continue
    }

    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])
    ) {
      const tableLines: string[] = [line, lines[i + 1]]
      i += 2
      while (i < lines.length && lines[i].includes('|') && lines[i].trim().length > 0) {
        tableLines.push(lines[i])
        i += 1
      }

      const headerCells = parseTableCells(tableLines[0])
      const bodyLines = tableLines.slice(2)
      const headerHtml = headerCells
        .map((cell) => `<th>${parseInlineMarkdownToHtml(cell)}</th>`)
        .join('')
      const bodyHtml = bodyLines
        .map((row) => {
          const cells = parseTableCells(row)
          return `<tr>${cells.map((cell) => `<td>${parseInlineMarkdownToHtml(cell)}</td>`).join('')}</tr>`
        })
        .join('')

      out.push(
        `<div contenteditable="false" data-md-table="${encodeDataValue(tableLines.join('\n'))}">` +
          `<table><thead><tr>${headerHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>`
      )
      continue
    }

    if (/^\s*([-*+]|\d+\.)\s+/.test(raw)) {
      const { html, nextIndex } = renderListBlock(i)
      out.push(html)
      i = nextIndex
      continue
    }

    out.push(`<p>${parseInlineMarkdownToHtml(line)}</p>`)
    i += 1
  }

  return out.join('')
}

function sanitizeRenderedMarkdownHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'a',
      'blockquote',
      'br',
      'code',
      'div',
      'em',
      'h1',
      'h2',
      'h3',
      'h4',
      'li',
      'img',
      'ol',
      'p',
      'pre',
      'span',
      'strong',
      'table',
      'tbody',
      'td',
      'th',
      'thead',
      'tr',
      'ul',
    ],
    ALLOWED_ATTR: [
      'class',
      'href',
      'src',
      'alt',
      'loading',
      'referrerpolicy',
      'target',
      'rel',
      'contenteditable',
      'data-md-raw',
      'data-md-fence',
      'data-md-table',
      'data-task-item',
      'data-task-toggle',
    ],
    ALLOW_DATA_ATTR: true,
  })
}

export function markdownToSafeVisualHtml(markdown: string): string {
  return sanitizeRenderedMarkdownHtml(markdownToVisualHtml(markdown))
}

export function markdownToPlainText(markdown: string, mode?: 'plain'): string {
  const normalized = markdown.replace(/\r\n/g, '\n').trim()
  if (mode !== 'plain') return normalized
  // Use the same synchronous Markdown parser as chat, then read its rendered text.
  // This also works during server rendering without a browser DOM.
  const readText = (nodes: ReactNode): string => Children.toArray(nodes).map((node): string => {
    if (!isValidElement<{ children?: ReactNode; alt?: string }>(node)) return String(node)
    if (node.type === 'img') return node.props.alt ?? ''
    if (node.type === 'br') return '\n'
    const value = readText(node.props.children)
    return typeof node.type === 'string' && /^(p|li|blockquote|pre|h[1-6])$/.test(node.type) ? `${value}\n` : value
  }).join('')
  return readText(Markdown({ children: normalized })).trim()
}
