import { useCallback } from 'react'

import { insertMarkdownCodeBlock, insertMarkdownHorizontalRule } from '../lib/editor/formatting'
import { visualHtmlToMarkdown } from '../lib/editor/markdown'
import type { EditorMode } from './useNoteVisualEditor'

export function useNoteEditorBlockFormatting({
  editorMode,
  markdownRef,
  visualEditorRef,
  getSelectionRange,
  updateMarkdownValue,
  runVisualCommand,
  refreshVisualToolbarState,
  toggleSelectionStyle,
}: {
  editorMode: EditorMode
  markdownRef: { current: string }
  visualEditorRef: { current: HTMLDivElement | null }
  getSelectionRange: () => { start: number; end: number }
  updateMarkdownValue: (value: string, options?: { coalesce?: boolean }) => void
  runVisualCommand: (command: string, value?: string) => void
  refreshVisualToolbarState: () => void
  toggleSelectionStyle: (prefix: string, suffix: string) => void
}) {
  const insertHorizontalRule = useCallback(() => {
    if (editorMode === 'visual') return runVisualCommand('insertHTML', '<hr><p><br></p>')
    const { start } = getSelectionRange()
    updateMarkdownValue(insertMarkdownHorizontalRule(markdownRef.current, start), {
      coalesce: false,
    })
  }, [editorMode, getSelectionRange, markdownRef, runVisualCommand, updateMarkdownValue])

  const insertCodeBlock = useCallback(() => {
    if (editorMode === 'visual') {
      const editor = visualEditorRef.current
      const selection = window.getSelection()
      if (!editor || !selection || selection.rangeCount === 0) return
      const range = selection.getRangeAt(0)
      const codeText = selection.toString()
      const pre = document.createElement('pre')
      const code = document.createElement('code')
      code.textContent = codeText
      pre.appendChild(code)
      const trailingParagraph = document.createElement('p')
      trailingParagraph.appendChild(document.createElement('br'))
      range.deleteContents()
      range.insertNode(pre)
      if (pre.parentNode) pre.parentNode.insertBefore(trailingParagraph, pre.nextSibling)
      const nextRange = document.createRange()
      if (codeText.length > 0) nextRange.setStart(code.firstChild ?? code, codeText.length)
      else nextRange.selectNodeContents(code)
      nextRange.collapse(true)
      selection.removeAllRanges()
      selection.addRange(nextRange)
      updateMarkdownValue(visualHtmlToMarkdown(editor), { coalesce: false })
      requestAnimationFrame(() => refreshVisualToolbarState())
      return
    }
    const { start, end } = getSelectionRange()
    updateMarkdownValue(insertMarkdownCodeBlock(markdownRef.current, start, end), {
      coalesce: false,
    })
  }, [
    editorMode,
    getSelectionRange,
    markdownRef,
    refreshVisualToolbarState,
    updateMarkdownValue,
    visualEditorRef,
  ])

  const toggleInlineCode = useCallback(() => {
    if (editorMode === 'text') return toggleSelectionStyle('`', '`')
    const editor = visualEditorRef.current
    const selection = window.getSelection()
    if (!editor || !selection || selection.rangeCount === 0) return
    const range = selection.getRangeAt(0)
    const anchor =
      selection.anchorNode instanceof Element
        ? selection.anchorNode
        : (selection.anchorNode?.parentElement ?? undefined)
    const existingCode = anchor?.closest('code')
    if (existingCode && !existingCode.closest('pre')) {
      existingCode.replaceWith(document.createTextNode(existingCode.textContent || ''))
      updateMarkdownValue(visualHtmlToMarkdown(editor), { coalesce: false })
      return
    }
    const code = document.createElement('code')
    if (selection.isCollapsed) {
      code.textContent = 'code'
      range.insertNode(code)
      range.selectNodeContents(code)
      selection.removeAllRanges()
      selection.addRange(range)
    } else {
      code.appendChild(range.extractContents())
      range.insertNode(code)
      range.selectNodeContents(code)
      selection.removeAllRanges()
      selection.addRange(range)
    }
    updateMarkdownValue(visualHtmlToMarkdown(editor), { coalesce: false })
    requestAnimationFrame(() => refreshVisualToolbarState())
  }, [
    editorMode,
    refreshVisualToolbarState,
    toggleSelectionStyle,
    updateMarkdownValue,
    visualEditorRef,
  ])

  const applyVisualBlock = useCallback(
    (tag: 'h1' | 'h2' | 'h3' | 'h4' | 'p') => runVisualCommand('formatBlock', tag),
    [runVisualCommand]
  )

  return { insertHorizontalRule, insertCodeBlock, toggleInlineCode, applyVisualBlock }
}
