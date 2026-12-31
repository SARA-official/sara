import { useCallback } from 'react'

import {
  toggleBlockquoteMarkdownLine,
  toggleOrderedMarkdownLine,
  toggleTaskMarkdownLine,
  toggleUnorderedMarkdownLine,
} from '../lib/editor/formatting'
import { safeExecCommand, visualHtmlToMarkdown } from '../lib/editor/markdown'
import type { EditorMode, VisualToolbarState } from './useNoteVisualEditor'

export function useNoteEditorListFormatting({
  editorMode,
  visualEditorRef,
  updateMarkdownValue,
  transformSelectedLines,
  runVisualCommand,
  refreshVisualToolbarState,
  visualToolbarState,
}: {
  editorMode: EditorMode
  visualEditorRef: { current: HTMLDivElement | null }
  updateMarkdownValue: (value: string, options?: { coalesce?: boolean }) => void
  transformSelectedLines: (transform: (line: string) => string) => void
  runVisualCommand: (command: string, value?: string) => void
  refreshVisualToolbarState: () => void
  visualToolbarState: VisualToolbarState
}) {
  const toggleUnorderedList = useCallback(() => {
    if (editorMode === 'visual') return runVisualCommand('insertUnorderedList')
    transformSelectedLines(toggleUnorderedMarkdownLine)
  }, [editorMode, runVisualCommand, transformSelectedLines])

  const toggleOrderedList = useCallback(() => {
    if (editorMode === 'visual') return runVisualCommand('insertOrderedList')
    transformSelectedLines(toggleOrderedMarkdownLine)
  }, [editorMode, runVisualCommand, transformSelectedLines])

  const toggleTaskList = useCallback(() => {
    if (editorMode !== 'visual') return transformSelectedLines(toggleTaskMarkdownLine)
    const editor = visualEditorRef.current
    if (!editor) return
    const selection = window.getSelection()
    const anchor =
      selection?.anchorNode instanceof Element
        ? selection.anchorNode
        : (selection?.anchorNode?.parentElement ?? undefined)
    let list = anchor?.closest('ul, ol') as HTMLElement | null
    if (!list) {
      safeExecCommand('insertUnorderedList')
      const postAnchor =
        selection?.anchorNode instanceof Element
          ? selection.anchorNode
          : (selection?.anchorNode?.parentElement ?? undefined)
      list = (postAnchor?.closest('ul, ol') as HTMLElement | null) || null
    }
    if (!list) return
    const items = Array.from(list.children).filter(
      (child): child is HTMLElement => child.tagName.toLowerCase() === 'li'
    )
    if (items.length === 0) return
    const allTasks = items.every((li) =>
      li.querySelector(':scope > label > input[type="checkbox"]')
    )
    for (const li of items) {
      if (allTasks) {
        const span = li.querySelector(':scope > label > span')
        li.removeAttribute('data-task-item')
        li.textContent = span?.textContent || li.textContent || ''
        continue
      }
      if (li.querySelector(':scope > label > input[type="checkbox"]')) continue
      const text = li.textContent || ''
      li.setAttribute('data-task-item', 'unchecked')
      li.innerHTML =
        '<label class="inline-flex items-start gap-2"><input type="checkbox" data-task-toggle="1" /><span></span></label>'
      const span = li.querySelector(':scope > label > span')
      if (span) span.textContent = text
    }
    updateMarkdownValue(visualHtmlToMarkdown(editor), { coalesce: false })
    requestAnimationFrame(refreshVisualToolbarState)
  }, [
    editorMode,
    refreshVisualToolbarState,
    transformSelectedLines,
    updateMarkdownValue,
    visualEditorRef,
  ])

  const toggleBlockquoteLines = useCallback(() => {
    if (editorMode === 'visual') return runVisualCommand('formatBlock', 'blockquote')
    transformSelectedLines(toggleBlockquoteMarkdownLine)
  }, [editorMode, runVisualCommand, transformSelectedLines])

  const cycleMobileListMode = useCallback(() => {
    if (visualToolbarState.taskList) return toggleUnorderedList()
    if (visualToolbarState.orderedList) return toggleTaskList()
    if (visualToolbarState.list) return toggleOrderedList()
    toggleUnorderedList()
  }, [toggleOrderedList, toggleTaskList, toggleUnorderedList, visualToolbarState])

  return {
    toggleUnorderedList,
    toggleOrderedList,
    toggleTaskList,
    toggleBlockquoteLines,
    cycleMobileListMode,
  }
}
