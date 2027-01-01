import { proseTable, proseTableContentClass } from '@/design-system/patterns/ProseTable'
import DOMPurify from 'dompurify'

// Notes editor conversion and browser-command helpers. These functions preserve the current
// editor semantics while the workspace is decomposed into focused modules.
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function parseInlineMarkdownToHtml(text: string): string {
  let html = escapeHtml(text)
  html = html.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" class="text-primary underline underline-offset-2">$1</a>'
  )
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  html = html.replace(/_([^_]+)_/g, '<em>$1</em>')
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>')
  return html
}

export function encodeDataValue(value: string): string {
  return encodeURIComponent(value)
}

export function decodeDataValue(value: string | null | undefined): string {
  if (!value) return ''
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export function safeQueryCommandValue(command: string): string {
  if (typeof document === 'undefined') return ''
  const fn = (document as any).queryCommandValue
  if (typeof fn !== 'function') return ''
  try {
    return String(fn.call(document, command) || '')
  } catch {
    return ''
  }
}

export function safeQueryCommandState(command: string): boolean {
  if (typeof document === 'undefined') return false
  const fn = (document as any).queryCommandState
  if (typeof fn !== 'function') return false
  try {
    return Boolean(fn.call(document, command))
  } catch {
    return false
  }
}

export function safeExecCommand(command: string, value?: string): boolean {
  if (typeof document === 'undefined') return false
  const fn = (document as any).execCommand
  if (typeof fn !== 'function') return false
  try {
    return Boolean(fn.call(document, command, false, value))
  } catch {
    return false
  }
}

export function parseTableCells(line: string): string[] {
  const normalized = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return normalized.split('|').map((cell) => cell.trim())
}

export function markdownToVisualHtml(markdown: string): string {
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

      closeUntilLevel(level)

      const top = stack[stack.length - 1]
      if (!top || top.level < level || top.type !== type) {
        if (top && top.liOpen && top.level < level) {
          // Keep parent <li> open; nested list will be inside it.
        } else if (top && top.liOpen && top.level === level) {
          parts.push('</li>')
          top.liOpen = false
        }
        parts.push(`<${type}>`)
        stack.push({ level, type, liOpen: false })
      } else if (top.level === level && top.liOpen) {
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
      // The table looks like the one of a chat answer: same classes from the design system.
      const alignments = parseTableCells(tableLines[1]).map((cell) =>
        cell.endsWith(':') ? (cell.startsWith(':') ? proseTable.alignCenter : proseTable.alignRight) : ''
      )
      const cellHtml = (tag: 'th' | 'td', className: string, cell: string, index: number) =>
        `<${tag} class="${[className, alignments[index]].filter(Boolean).join(' ')}">` +
        `<div class="${proseTableContentClass(cell)}">${parseInlineMarkdownToHtml(cell)}</div></${tag}>`
      const headerHtml = headerCells
        .map((cell, index) => cellHtml('th', proseTable.tableHeadCell, cell, index))
        .join('')
      const bodyHtml = bodyLines
        .map((row) => {
          const cells = parseTableCells(row)
          const tone = cells.some((cell) => cell.includes('❌')) ? ` class="${proseTable.tableRowAttention}"` : ''
          return `<tr${tone}>${cells.map((cell, index) => cellHtml('td', proseTable.tableCell, cell, index)).join('')}</tr>`
        })
        .join('')

      out.push(
        `<div class="${proseTable.tableScroller} ${proseTable.bleedEnd}" contenteditable="false" data-md-table="${encodeDataValue(tableLines.join('\n'))}">` +
          `<table class="${proseTable.table}"><thead><tr>${headerHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>`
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

export function sanitizeRenderedMarkdownHtml(html: string): string {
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
      'target',
      'rel',
      'contenteditable',
      'data-md-raw',
      'data-md-fence',
      'data-md-table',
      'data-task-item',
      'data-task-toggle',
    ],
    // Only the data-* attributes the markdown round-trip actually uses. ALLOW_DATA_ATTR would
    // let any attacker-chosen data-* through note content.
    ALLOW_DATA_ATTR: false,
  })
}

export function markdownToSafeVisualHtml(markdown: string): string {
  return sanitizeRenderedMarkdownHtml(markdownToVisualHtml(markdown))
}

export function inlineNodeToMarkdown(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.textContent || ''
  }
  if (!(node instanceof HTMLElement)) {
    return ''
  }

  const children = Array.from(node.childNodes).map(inlineNodeToMarkdown).join('')
  const tag = node.tagName.toLowerCase()

  if (tag === 'strong' || tag === 'b') return `**${children}**`
  if (tag === 'em' || tag === 'i') return `_${children}_`
  if (tag === 'code') return `\`${children}\``
  if (tag === 'input') return ''
  if (tag === 'a') {
    const href = node.getAttribute('href') || ''
    return href ? `[${children}](${href})` : children
  }
  if (tag === 'br') return '\n'

  return children
}

export function visualHtmlToMarkdown(root: HTMLElement): string {
  const blockTags = new Set(['h1', 'h2', 'h3', 'h4', 'p', 'ul', 'ol', 'div', 'blockquote', 'pre'])

  const elementToBlocks = (element: HTMLElement, depth = 0): string[] => {
    const tag = element.tagName.toLowerCase()

    if (tag === 'h1') {
      return [`# ${Array.from(element.childNodes).map(inlineNodeToMarkdown).join('').trim()}`]
    }
    if (tag === 'h2') {
      return [`## ${Array.from(element.childNodes).map(inlineNodeToMarkdown).join('').trim()}`]
    }
    if (tag === 'h3') {
      return [`### ${Array.from(element.childNodes).map(inlineNodeToMarkdown).join('').trim()}`]
    }
    if (tag === 'h4') {
      return [`#### ${Array.from(element.childNodes).map(inlineNodeToMarkdown).join('').trim()}`]
    }
    if (tag === 'ul' || tag === 'ol') {
      const lis = Array.from(element.children).filter(
        (child): child is HTMLElement => child.tagName.toLowerCase() === 'li'
      )
      const lines: string[] = []
      for (const li of lis) {
        const nestedLists = Array.from(li.children).filter((child) => {
          const childTag = child.tagName.toLowerCase()
          return childTag === 'ul' || childTag === 'ol'
        })
        const inlineNodes = Array.from(li.childNodes).filter((child) => {
          return !(
            child instanceof HTMLElement &&
            (child.tagName.toLowerCase() === 'ul' || child.tagName.toLowerCase() === 'ol')
          )
        })
        const inline = inlineNodes.map(inlineNodeToMarkdown).join('').trim()
        const taskInput = li.querySelector<HTMLInputElement>(
          ':scope > label > input[type="checkbox"]'
        )
        const taskChecked = taskInput ? taskInput.checked : false
        const indent = '  '.repeat(depth)
        const marker = tag === 'ol' ? '1.' : '-'
        const line = taskInput
          ? `${indent}- [${taskChecked ? 'x' : ' '}] ${inline.replace(/^\s+/, '')}`
          : `${indent}${marker} ${inline}`
        lines.push(line.trimEnd())

        for (const nested of nestedLists) {
          const nestedBlocks = elementToBlocks(nested as HTMLElement, depth + 1)
          if (nestedBlocks.length > 0) {
            lines.push(...nestedBlocks.join('\n').split('\n'))
          }
        }
      }
      return lines.length > 0 ? [lines.join('\n')] : []
    }

    if (tag === 'blockquote') {
      const inner: string[] = []
      for (const child of Array.from(element.childNodes)) {
        if (child instanceof HTMLElement) {
          inner.push(...elementToBlocks(child, depth))
        } else {
          const txt = (child.textContent || '').trim()
          if (txt) inner.push(txt)
        }
      }
      if (inner.length === 0) return ['>']
      return [inner.map((line) => (line.trim().length === 0 ? '>' : `> ${line}`)).join('\n')]
    }

    if (tag === 'hr') {
      return ['---']
    }

    if (tag === 'pre') {
      const rawCode = decodeDataValue(element.getAttribute('data-md-raw'))
      const lang = element.getAttribute('data-md-fence') || ''
      const content = rawCode || element.innerText || ''
      return [`\`\`\`${lang}\n${content}\n\`\`\``]
    }

    if (tag === 'div' && element.hasAttribute('data-md-table')) {
      const rawTable = decodeDataValue(element.getAttribute('data-md-table'))
      if (rawTable) return [rawTable]
    }

    const childBlocks: string[] = []
    for (const child of Array.from(element.childNodes)) {
      if (!(child instanceof HTMLElement)) continue
      const childTag = child.tagName.toLowerCase()
      if (blockTags.has(childTag)) {
        childBlocks.push(...elementToBlocks(child, depth))
      }
    }

    if (childBlocks.length > 0) {
      return childBlocks
    }

    const paragraph = Array.from(element.childNodes).map(inlineNodeToMarkdown).join('').trim()
    return paragraph ? [paragraph] : []
  }

  const output: string[] = []
  for (const node of Array.from(root.childNodes)) {
    if (node instanceof HTMLElement) {
      output.push(...elementToBlocks(node))
      continue
    }
    const text = (node.textContent || '').trim()
    if (text) output.push(text)
  }

  return output
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()
}

