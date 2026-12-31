import {
  safeExecCommand,
  safeQueryCommandState,
  safeQueryCommandValue,
  visualHtmlToMarkdown,
} from './markdown'
import type { VisualToolbarState } from '../../hooks/useNoteVisualEditor'

export function toggleMarkdownSelectionStyle(
  current: string,
  start: number,
  end: number,
  prefix: string,
  suffix: string
): { value: string; selectionStart: number; selectionEnd: number } {
  const selected = current.slice(start, end)
  if (end > start) {
    const isWrapped =
      selected.length >= prefix.length + suffix.length &&
      selected.startsWith(prefix) &&
      selected.endsWith(suffix)
    if (isWrapped) {
      const unwrapped = selected.slice(prefix.length, selected.length - suffix.length)
      return {
        value: `${current.slice(0, start)}${unwrapped}${current.slice(end)}`,
        selectionStart: start,
        selectionEnd: start + unwrapped.length,
      }
    }
    const wrapped = `${prefix}${selected}${suffix}`
    return {
      value: `${current.slice(0, start)}${wrapped}${current.slice(end)}`,
      selectionStart: start + prefix.length,
      selectionEnd: end + prefix.length,
    }
  }

  const left = current.slice(Math.max(0, start - prefix.length), start)
  const right = current.slice(start, start + suffix.length)
  if (left === prefix && right === suffix) {
    const removeStart = start - prefix.length
    return {
      value: `${current.slice(0, removeStart)}${current.slice(start + suffix.length)}`,
      selectionStart: removeStart,
      selectionEnd: removeStart,
    }
  }
  return {
    value: `${current.slice(0, start)}${prefix}${suffix}${current.slice(start)}`,
    selectionStart: start + prefix.length,
    selectionEnd: start + prefix.length,
  }
}

export function insertMarkdownHorizontalRule(current: string, start: number): string {
  const prefix = current.slice(0, start)
  const suffix = current.slice(start)
  const needsLeadingBreak = prefix.length > 0 && !prefix.endsWith('\n')
  const needsTrailingBreak = suffix.length > 0 && !suffix.startsWith('\n')
  const insert = `${needsLeadingBreak ? '\n' : ''}---\n${needsTrailingBreak ? '\n' : ''}`
  return `${prefix}${insert}${suffix}`
}

export function insertMarkdownCodeBlock(current: string, start: number, end: number): string {
  const selected = current.slice(start, end)
  const block = selected.trim().length ? `\`\`\`\n${selected}\n\`\`\`` : '```\n\n```'
  return `${current.slice(0, start)}${block}${current.slice(end)}`
}

export function readVisualToolbarState(editor: HTMLElement | null): VisualToolbarState | null {
  if (!editor) return null

  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return null

  const anchorNode = selection.anchorNode
  if (!anchorNode || !editor.contains(anchorNode)) return null

  const format = safeQueryCommandValue('formatBlock').toLowerCase().replace(/[<>]/g, '')
  const h1 = format === 'h1'
  const h2 = format === 'h2'
  const h3 = format === 'h3'
  const h4 = format === 'h4'
  const container =
    anchorNode instanceof Element ? anchorNode : (anchorNode.parentElement ?? undefined)
  const listItem = container?.closest('li')

  return {
    h1,
    h2,
    h3,
    h4,
    paragraph: !h1 && !h2 && !h3 && !h4,
    bold: safeQueryCommandState('bold'),
    italic: safeQueryCommandState('italic'),
    list: safeQueryCommandState('insertUnorderedList'),
    orderedList: safeQueryCommandState('insertOrderedList'),
    taskList: Boolean(listItem?.querySelector(':scope > label > input[type="checkbox"]')),
    blockquote: Boolean(container?.closest('blockquote')),
    inlineCode: Boolean(container?.closest('code')) && !container?.closest('pre'),
    link: Boolean(container?.closest('a')),
  }
}

export function executeVisualCommand(
  editor: HTMLElement | null,
  command: string,
  value?: string
): string | null {
  if (!editor) return null
  editor.focus()
  safeExecCommand(command, value)
  return visualHtmlToMarkdown(editor)
}

export function toggleUnorderedMarkdownLine(line: string): string {
  const indent = (line.match(/^\s*/) || [''])[0]
  const body = line.trimStart()
  if (/^-\s+/.test(body)) return `${indent}${body.replace(/^-\s+/, '')}`
  if (/^\d+\.\s+/.test(body)) return `${indent}- ${body.replace(/^\d+\.\s+/, '')}`
  return `${indent}- ${body}`
}

export function toggleOrderedMarkdownLine(line: string): string {
  const indent = (line.match(/^\s*/) || [''])[0]
  const body = line.trimStart()
  if (/^\d+\.\s+/.test(body)) return `${indent}${body.replace(/^\d+\.\s+/, '')}`
  if (/^-\s+/.test(body)) return `${indent}1. ${body.replace(/^-\s+/, '')}`
  return `${indent}1. ${body}`
}

export function toggleTaskMarkdownLine(line: string): string {
  const indent = (line.match(/^\s*/) || [''])[0]
  const body = line.trimStart()
  if (/^-\s+\[( |x|X)\]\s+/.test(body)) {
    return `${indent}- ${body.replace(/^-\s+\[( |x|X)\]\s+/, '')}`
  }
  if (/^-\s+/.test(body)) return `${indent}- [ ] ${body.replace(/^-\s+/, '')}`
  return `${indent}- [ ] ${body}`
}

export function toggleBlockquoteMarkdownLine(line: string): string {
  const indent = (line.match(/^\s*/) || [''])[0]
  const body = line.trimStart()
  if (/^>\s?/.test(body)) return `${indent}${body.replace(/^>\s?/, '')}`
  return `${indent}> ${body}`
}
