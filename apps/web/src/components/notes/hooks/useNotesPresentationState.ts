import { useMemo } from 'react'
import type { NoteDetail } from '@/lib/api/notes'
import { AI_PROGRESS_STEPS } from './useNoteAiActions'
import { useTranslations } from 'next-intl'

type PresentationUser = {
  id?: string
  email?: string | null
}

type UseNotesPresentationStateOptions = {
  selectedNote: NoteDetail | null
  markdown: string
  user: PresentationUser | null | undefined
  isMobileViewport: boolean
  mobileViewportHeightPx: number | null
  keyboardOpen: boolean
  editorMode: 'text' | 'visual'
  editorFocused: boolean
  mobilePreviewOpen: boolean
  mobileVisualMoreOpen: boolean
  aiProgressStep: number
  hasAiSelection: boolean
}

export function useNotesPresentationState({
  selectedNote,
  markdown,
  user,
  isMobileViewport,
  mobileViewportHeightPx,
  keyboardOpen,
  editorMode,
  editorFocused,
  mobilePreviewOpen,
  mobileVisualMoreOpen,
  aiProgressStep,
  hasAiSelection,
}: UseNotesPresentationStateOptions) {
  const t = useTranslations('navigation.notes.editor')
  const currentVersionDisplay = useMemo(() => {
    if (!selectedNote) return '-'
    if (
      typeof selectedNote.current_version_number === 'number' &&
      selectedNote.current_version_number > 0
    ) {
      return String(selectedNote.current_version_number)
    }
    if (!selectedNote.versions.length) return '-'
    const maxVersion = selectedNote.versions.reduce(
      (max, version) => (version.version_number > max ? version.version_number : max),
      selectedNote.versions[0]?.version_number || 0
    )
    return maxVersion > 0 ? String(maxVersion) : '-'
  }, [selectedNote])

  const contentMetrics = useMemo(() => {
    const totalCharacters = markdown.length
    const charactersExcludingSpaces = markdown.replace(/\s/g, '').length
    const words = markdown.trim().length ? markdown.trim().split(/\s+/).filter(Boolean).length : 0
    return { words, totalCharacters, charactersExcludingSpaces }
  }, [markdown])

  const createdByDisplay = useMemo(() => {
    if (!selectedNote) return '-'
    if (selectedNote.owner_id === user?.id) return user.email || 'You'
    return `AI-Employee/User ${selectedNote.owner_id}`
  }, [selectedNote, user?.email, user?.id])

  const checkpointVersions = useMemo(
    () => (selectedNote?.versions || []).filter((version) => Boolean(version.is_checkpoint)),
    [selectedNote]
  )
  const autoVersions = useMemo(
    () => (selectedNote?.versions || []).filter((version) => !version.is_checkpoint),
    [selectedNote]
  )
  const mobileWorkspaceHeight = useMemo(() => {
    if (!isMobileViewport) return '100%'
    // Keyboard closed: fill the shell's grid row exactly (header above, footer below are outside it).
    if (keyboardOpen && mobileViewportHeightPx && mobileViewportHeightPx > 0) {
      return `${mobileViewportHeightPx}px`
    }
    // Behind a floating footer the note runs on to the bottom of the screen (0px under the classic one).
    return 'calc(100% + var(--sara-footer-underlap, 0px))'
  }, [isMobileViewport, keyboardOpen, mobileViewportHeightPx])
  const mobileEditorBottomPadding = useMemo(() => {
    if (!isMobileViewport) return '0px'
    // The scroll area already ends above the phone footer (it is a grid row of the shell), so the
    // closed state only needs a small tail; the old 8rem double-counted the footer.
    if (!keyboardOpen) return '1.5rem'
    if (editorMode === 'visual' && editorFocused && !mobilePreviewOpen) {
      return mobileVisualMoreOpen ? '8.5rem' : '5.5rem'
    }
    return '2.5rem'
  }, [
    editorFocused,
    editorMode,
    isMobileViewport,
    keyboardOpen,
    mobilePreviewOpen,
    mobileVisualMoreOpen,
  ])
  const aiProgressLabel = useMemo(() => {
    const step = AI_PROGRESS_STEPS[aiProgressStep % AI_PROGRESS_STEPS.length]
    return `${t(`aiProgress.${step}`)} (${hasAiSelection ? t('aiProgress.selection') : t('aiProgress.fullNote')})`
  }, [aiProgressStep, hasAiSelection, t])

  return {
    currentVersionDisplay,
    contentMetrics,
    createdByDisplay,
    checkpointVersions,
    autoVersions,
    mobileWorkspaceHeight,
    mobileEditorBottomPadding,
    aiProgressLabel,
  }
}
