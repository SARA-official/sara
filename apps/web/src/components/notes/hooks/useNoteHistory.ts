import { useCallback, useRef, useState, type MutableRefObject } from 'react'

const HISTORY_LIMIT = 2000
const HISTORY_COALESCE_MS = 1200
const MAX_PARKED_NOTE_HISTORIES = 50

type HistoryOptions = {
  recordHistory?: boolean
  coalesce?: boolean
}

type ParkedHistory = {
  undo: string[]
  redo: string[]
  lastPushAt: number
}

type UseNoteHistoryOptions = {
  markdownRef: MutableRefObject<string>
  setMarkdown: (value: string) => void
  onMarkdownChanged?: () => void
}

export function useNoteHistory({
  markdownRef,
  setMarkdown,
  onMarkdownChanged,
}: UseNoteHistoryOptions) {
  const [undoDepth, setUndoDepth] = useState(0)
  const [redoDepth, setRedoDepth] = useState(0)
  const undoStackRef = useRef<string[]>([])
  const redoStackRef = useRef<string[]>([])
  const lastHistoryPushAtRef = useRef(0)
  const historyByNoteRef = useRef<Map<string, ParkedHistory>>(new Map())

  const updateMarkdownValue = useCallback(
    (nextValue: string, options?: HistoryOptions) => {
      const current = markdownRef.current
      if (nextValue === current) return

      if (options?.recordHistory !== false) {
        const undo = undoStackRef.current
        const now = Date.now()
        const shouldCoalesce =
          options?.coalesce !== false && now - lastHistoryPushAtRef.current < HISTORY_COALESCE_MS

        if (!shouldCoalesce && undo[undo.length - 1] !== current) {
          undo.push(current)
          if (undo.length > HISTORY_LIMIT) undo.shift()
          lastHistoryPushAtRef.current = now
        }
        redoStackRef.current = []
        setUndoDepth(undo.length)
        setRedoDepth(0)
      }

      markdownRef.current = nextValue
      setMarkdown(nextValue)
      onMarkdownChanged?.()
    },
    [markdownRef, onMarkdownChanged, setMarkdown]
  )

  const handleUndo = useCallback(() => {
    const undo = undoStackRef.current
    if (undo.length === 0) return
    const current = markdownRef.current
    const previous = undo.pop()
    if (typeof previous !== 'string') return
    redoStackRef.current.push(current)
    if (redoStackRef.current.length > HISTORY_LIMIT) redoStackRef.current.shift()
    updateMarkdownValue(previous, { recordHistory: false })
    lastHistoryPushAtRef.current = 0
    setUndoDepth(undo.length)
    setRedoDepth(redoStackRef.current.length)
  }, [markdownRef, updateMarkdownValue])

  const handleRedo = useCallback(() => {
    const redo = redoStackRef.current
    if (redo.length === 0) return
    const current = markdownRef.current
    const next = redo.pop()
    if (typeof next !== 'string') return
    const undo = undoStackRef.current
    if (undo[undo.length - 1] !== current) {
      undo.push(current)
      if (undo.length > HISTORY_LIMIT) undo.shift()
    }
    updateMarkdownValue(next, { recordHistory: false })
    lastHistoryPushAtRef.current = 0
    setUndoDepth(undo.length)
    setRedoDepth(redo.length)
  }, [markdownRef, updateMarkdownValue])

  const parkHistory = useCallback((noteId: string) => {
    historyByNoteRef.current.set(noteId, {
      undo: undoStackRef.current,
      redo: redoStackRef.current,
      lastPushAt: lastHistoryPushAtRef.current,
    })
    if (historyByNoteRef.current.size > MAX_PARKED_NOTE_HISTORIES) {
      const oldest = historyByNoteRef.current.keys().next().value
      if (oldest !== undefined) historyByNoteRef.current.delete(oldest)
    }
  }, [])

  const restoreHistory = useCallback((noteId: string) => {
    const restored = historyByNoteRef.current.get(noteId)
    undoStackRef.current = restored?.undo ?? []
    redoStackRef.current = restored?.redo ?? []
    lastHistoryPushAtRef.current = restored?.lastPushAt ?? 0
    setUndoDepth(undoStackRef.current.length)
    setRedoDepth(redoStackRef.current.length)
  }, [])

  const resetHistory = useCallback(() => {
    undoStackRef.current = []
    redoStackRef.current = []
    lastHistoryPushAtRef.current = 0
    setUndoDepth(0)
    setRedoDepth(0)
  }, [])

  return {
    undoDepth,
    redoDepth,
    canUndo: undoDepth > 0,
    canRedo: redoDepth > 0,
    undoStackRef,
    redoStackRef,
    lastHistoryPushAtRef,
    updateMarkdownValue,
    handleUndo,
    handleRedo,
    parkHistory,
    restoreHistory,
    resetHistory,
  }
}
