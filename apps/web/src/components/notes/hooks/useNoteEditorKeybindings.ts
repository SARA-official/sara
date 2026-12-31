import { useCallback, type KeyboardEvent as ReactKeyboardEvent } from 'react'

import { safeExecCommand } from '../lib/editor/markdown'
import type { EditorMode } from './useNoteVisualEditor'

export function useNoteEditorKeybindings({
  editorMode,
  handleUndo,
  handleRedo,
  toggleSelectionStyle,
  transformSelectedLines,
  runVisualCommand,
}: {
  editorMode: EditorMode
  handleUndo: () => void
  handleRedo: () => void
  toggleSelectionStyle: (prefix: string, suffix: string) => void
  transformSelectedLines: (transform: (line: string) => string) => void
  runVisualCommand: (command: string, value?: string) => void
}) {
  const handleTextEditorKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      const meta = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()
      if (meta && key === 'z') {
        event.preventDefault()
        if (event.shiftKey) handleRedo()
        else handleUndo()
      } else if (meta && key === 'b') {
        event.preventDefault()
        toggleSelectionStyle('**', '**')
      } else if (meta && key === 'i') {
        event.preventDefault()
        toggleSelectionStyle('_', '_')
      } else if (event.key === 'Tab' && !meta) {
        event.preventDefault()
        transformSelectedLines((line) =>
          event.shiftKey ? line.replace(/^( {2}| {4})/, '') : `  ${line}`
        )
      }
    },
    [handleRedo, handleUndo, toggleSelectionStyle, transformSelectedLines]
  )

  const handleVisualEditorKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Tab') {
        event.preventDefault()
        runVisualCommand(event.shiftKey ? 'outdent' : 'indent')
        return
      }
      if (event.key === 'Enter') {
        const selection = window.getSelection()
        const anchor = selection?.anchorNode
        const container = anchor instanceof Element ? anchor : (anchor?.parentElement ?? undefined)
        if (container?.closest('blockquote')) {
          event.preventDefault()
          safeExecCommand('insertParagraph')
          runVisualCommand('formatBlock', 'blockquote')
          return
        }
      }
      if (event.key === 'Backspace') {
        const selection = window.getSelection()
        const anchor = selection?.anchorNode
        const container = anchor instanceof Element ? anchor : (anchor?.parentElement ?? undefined)
        if (container?.closest('blockquote') && !(container.textContent || '').trim()) {
          event.preventDefault()
          runVisualCommand('formatBlock', 'p')
          return
        }
      }
      const meta = event.metaKey || event.ctrlKey
      if (!meta) return
      const key = event.key.toLowerCase()
      if (key === 'z') {
        event.preventDefault()
        if (event.shiftKey) handleRedo()
        else handleUndo()
      } else if (key === 'b') {
        event.preventDefault()
        runVisualCommand('bold')
      } else if (key === 'i') {
        event.preventDefault()
        runVisualCommand('italic')
      }
    },
    [handleRedo, handleUndo, runVisualCommand]
  )

  return { handleTextEditorKeyDown, handleVisualEditorKeyDown, editorMode }
}
