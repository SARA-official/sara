import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type MutableRefObject,
  type RefObject,
} from 'react'
import { executeVisualCommand, readVisualToolbarState } from '../lib/editor/formatting'
import { markdownToSafeVisualHtml, visualHtmlToMarkdown } from '../lib/editor/markdown'

export type EditorMode = 'text' | 'visual'
export type VisualToolbarState = {
  h1: boolean
  h2: boolean
  h3: boolean
  h4: boolean
  paragraph: boolean
  bold: boolean
  italic: boolean
  list: boolean
  orderedList: boolean
  taskList: boolean
  blockquote: boolean
  inlineCode: boolean
  link: boolean
}

export const DEFAULT_VISUAL_TOOLBAR_STATE: VisualToolbarState = {
  h1: false,
  h2: false,
  h3: false,
  h4: false,
  paragraph: true,
  bold: false,
  italic: false,
  list: false,
  orderedList: false,
  taskList: false,
  blockquote: false,
  inlineCode: false,
  link: false,
}

export function useNoteVisualEditor({
  storageKey,
  isMobileViewport,
  visualEditorRef,
  markdownRef,
  suppressVisualInputRef,
  updateMarkdownValue,
  markdown,
  selectedNoteId,
}: {
  storageKey: string
  isMobileViewport: boolean
  visualEditorRef?: RefObject<HTMLDivElement | null>
  markdownRef?: MutableRefObject<string>
  suppressVisualInputRef?: MutableRefObject<number>
  updateMarkdownValue?: (value: string, options?: { coalesce?: boolean }) => void
  markdown?: string
  selectedNoteId?: string | null
}) {
  // Notes opens in the rendered editor by default; an explicit local markdown
  // preference is still respected below.
  const [editorMode, setEditorMode] = useState<EditorMode>('visual')
  const [visualToolbarState, setVisualToolbarState] = useState<VisualToolbarState>(
    DEFAULT_VISUAL_TOOLBAR_STATE
  )
  const editorModeLoadedRef = useRef(false)
  const localSuppressInputRef = useRef(0)
  const inputSuppressionRef = suppressVisualInputRef ?? localSuppressInputRef
  const visualLinkSelectionRef = useRef<Range | null>(null)
  const visualLinkTargetRef = useRef<HTMLAnchorElement | null>(null)
  const [visualLinkDialogOpen, setVisualLinkDialogOpen] = useState(false)
  const [visualLinkTextDraft, setVisualLinkTextDraft] = useState('')
  const [visualLinkUrlDraft, setVisualLinkUrlDraft] = useState('')
  const [visualLinkMode, setVisualLinkMode] = useState<'insert' | 'edit'>('insert')

  useEffect(() => {
    if (editorModeLoadedRef.current) return
    editorModeLoadedRef.current = true
    const raw = localStorage.getItem(storageKey)
    if (raw === 'visual' || raw === 'text') {
      setEditorMode(raw)
    }
  }, [isMobileViewport, storageKey])

  useEffect(() => {
    if (!editorModeLoadedRef.current) return
    localStorage.setItem(storageKey, editorMode)
  }, [editorMode, storageKey])

  useEffect(() => {
    if (!isMobileViewport) return
    const raw = localStorage.getItem(storageKey)
    if ((raw === null || raw === '') && editorMode === 'text') setEditorMode('visual')
  }, [editorMode, isMobileViewport, storageKey])

  const refreshVisualToolbarState = useCallback(() => {
    const editor = visualEditorRef?.current
    if (!editor || editorMode !== 'visual') return
    setVisualToolbarState(readVisualToolbarState(editor) ?? DEFAULT_VISUAL_TOOLBAR_STATE)
  }, [editorMode, visualEditorRef])

  const resetVisualToolbarState = useCallback(() => {
    setVisualToolbarState(DEFAULT_VISUAL_TOOLBAR_STATE)
  }, [])

  const runVisualCommand = useCallback(
    (command: string, value?: string) => {
      const next = executeVisualCommand(visualEditorRef?.current ?? null, command, value)
      if (next === null || !updateMarkdownValue) return
      updateMarkdownValue(next, { coalesce: false })
      requestAnimationFrame(() => refreshVisualToolbarState())
    },
    [refreshVisualToolbarState, updateMarkdownValue, visualEditorRef]
  )

  const handleVisualInput = useCallback(() => {
    const editor = visualEditorRef?.current
    if (!editor || !updateMarkdownValue) return
    if (Date.now() - inputSuppressionRef.current < 150) {
      refreshVisualToolbarState()
      return
    }
    const next = visualHtmlToMarkdown(editor)
    if (next !== markdownRef?.current) updateMarkdownValue(next)
    refreshVisualToolbarState()
  }, [
    inputSuppressionRef,
    markdownRef,
    refreshVisualToolbarState,
    updateMarkdownValue,
    visualEditorRef,
  ])

  const handleVisualClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      const target = event.target
      if (!(target instanceof HTMLInputElement)) return
      if (target.type !== 'checkbox' || target.dataset.taskToggle !== '1') return
      event.preventDefault()
      target.checked = !target.checked
      if (target.checked) target.setAttribute('checked', '')
      else target.removeAttribute('checked')
      const editor = visualEditorRef?.current
      if (!editor || !updateMarkdownValue) return
      updateMarkdownValue(visualHtmlToMarkdown(editor), { coalesce: false })
      requestAnimationFrame(() => refreshVisualToolbarState())
    },
    [refreshVisualToolbarState, updateMarkdownValue, visualEditorRef]
  )

  const editVisualLink = useCallback(() => {
    if (editorMode !== 'visual') return
    const editor = visualEditorRef?.current
    const selection = window.getSelection()
    if (!editor || !selection || selection.rangeCount === 0) return

    const range = selection.getRangeAt(0).cloneRange()
    const anchorNode =
      selection.anchorNode instanceof Element
        ? selection.anchorNode
        : (selection.anchorNode?.parentElement ?? undefined)
    const existingLink = anchorNode?.closest('a')

    if (existingLink) {
      visualLinkTargetRef.current = existingLink
      visualLinkSelectionRef.current = null
      setVisualLinkMode('edit')
      setVisualLinkTextDraft(existingLink.textContent || '')
      setVisualLinkUrlDraft(existingLink.getAttribute('href') || '')
    } else {
      visualLinkTargetRef.current = null
      visualLinkSelectionRef.current = range
      setVisualLinkMode('insert')
      setVisualLinkTextDraft(selection.toString().trim() || 'Link')
      setVisualLinkUrlDraft('https://')
    }
    setVisualLinkDialogOpen(true)
  }, [editorMode, visualEditorRef])

  const closeVisualLinkDialog = useCallback(() => {
    setVisualLinkDialogOpen(false)
    visualLinkSelectionRef.current = null
    visualLinkTargetRef.current = null
  }, [])

  const applyVisualLinkDialog = useCallback(() => {
    if (editorMode !== 'visual') return
    const editor = visualEditorRef?.current
    if (!editor) return

    const nextHref = visualLinkUrlDraft.trim()
    const nextText = visualLinkTextDraft.trim() || nextHref || 'Link'
    if (
      visualLinkMode === 'edit' &&
      visualLinkTargetRef.current &&
      editor.contains(visualLinkTargetRef.current)
    ) {
      const target = visualLinkTargetRef.current
      if (!nextHref) target.replaceWith(document.createTextNode(nextText))
      else {
        target.setAttribute('href', nextHref)
        target.textContent = nextText
      }
    } else {
      const selection = window.getSelection()
      editor.focus()
      selection?.removeAllRanges()
      if (visualLinkSelectionRef.current) selection?.addRange(visualLinkSelectionRef.current)
      const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
      if (!range) {
        closeVisualLinkDialog()
        return
      }
      if (!nextHref) {
        range.deleteContents()
        range.insertNode(document.createTextNode(nextText))
      } else {
        const link = document.createElement('a')
        link.setAttribute('href', nextHref)
        link.textContent = nextText
        range.deleteContents()
        range.insertNode(link)
        const nextRange = document.createRange()
        nextRange.setStartAfter(link)
        nextRange.collapse(true)
        selection?.removeAllRanges()
        selection?.addRange(nextRange)
      }
    }
    updateMarkdownValue?.(visualHtmlToMarkdown(editor), { coalesce: false })
    requestAnimationFrame(() => refreshVisualToolbarState())
    closeVisualLinkDialog()
  }, [
    closeVisualLinkDialog,
    editorMode,
    refreshVisualToolbarState,
    updateMarkdownValue,
    visualEditorRef,
    visualLinkMode,
    visualLinkTextDraft,
    visualLinkUrlDraft,
  ])

  const headingToolbarValue = useMemo(() => {
    if (visualToolbarState.h1) return 'h1'
    if (visualToolbarState.h2) return 'h2'
    if (visualToolbarState.h3) return 'h3'
    if (visualToolbarState.h4) return 'h4'
    return 'p'
  }, [visualToolbarState.h1, visualToolbarState.h2, visualToolbarState.h3, visualToolbarState.h4])

  useEffect(() => {
    if (editorMode !== 'visual') return
    const editor = visualEditorRef?.current
    if (!editor || document.activeElement === editor) return
    const nextHtml = markdownToSafeVisualHtml(markdown || '')
    if (editor.innerHTML === nextHtml) return
    inputSuppressionRef.current = Date.now()
    editor.innerHTML = nextHtml
    requestAnimationFrame(() => refreshVisualToolbarState())
  }, [editorMode, markdown, refreshVisualToolbarState, selectedNoteId, visualEditorRef])

  return {
    editorMode,
    setEditorMode,
    visualToolbarState,
    setVisualToolbarState,
    refreshVisualToolbarState,
    resetVisualToolbarState,
    runVisualCommand,
    handleVisualInput,
    handleVisualClick,
    visualLinkDialogOpen,
    visualLinkTextDraft,
    setVisualLinkTextDraft,
    visualLinkUrlDraft,
    setVisualLinkUrlDraft,
    visualLinkMode,
    editVisualLink,
    closeVisualLinkDialog,
    applyVisualLinkDialog,
    headingToolbarValue,
  }
}
