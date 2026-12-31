'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import './notes-calm.css'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useToast } from '@/design-system'
import { useMobileLayout } from '@/components/layout/MobileLayout'
import { useAuth } from '@/lib/supabase/auth-context'
import { NotesCatalogSurface } from './NotesCatalogSurface'
import { NotesWorkspaceDialogSurface } from './NotesWorkspaceDialogSurface'
import { useNotesEditorInteractions } from './hooks/useNotesEditorInteractions'
import { useNoteAiSelectionTarget } from './hooks/useNoteAiSelectionTarget'
import { editableTitleFromLegacyNote, extractAutoTitle, noteDayLine } from './lib/note-formatting'
import { useNoteHistory } from './hooks/useNoteHistory'
import { useNoteDraft } from './hooks/useNoteDraft'
import { useNotesData } from './hooks/useNotesData'
import { useNotesSelection, useNotesVisibleSelection } from './hooks/useNotesSelection'
import { saveContentBeforeCheckpoint, useNotesAutoSave } from './hooks/useNotesAutoSave'
import { useNoteVersions } from './hooks/useNoteVersions'
import { useNoteAiActions } from './hooks/useNoteAiActions'
import { useNoteVisualEditor, type EditorMode } from './hooks/useNoteVisualEditor'
import { NotesPhoneDrawers } from './NotesPhoneDrawers'
import { NotesMobileSurfaces } from './NotesMobileSurfaces'
import { NotesEditorSurface } from './NotesEditorSurface'
import { NotesInspectorSurface } from './NotesInspectorSurface'
import { MobileOverlayBackdrop } from './MobileOverlayBackdrop'
import { useNotesMobileUi } from './hooks/useNotesMobileUi'
import { showPhoneNote, showPhoneNoteList } from './lib/phone-note-route'
import {
  publishNotesPhoneUi,
  registerNotesPhoneActions,
  resetNotesPhoneUi,
} from './notes-phone-ui-store'
import { useNoteMobileEditorInteractions } from './hooks/useNoteMobileEditorInteractions'
import { useNotesKeyboardShortcuts } from './hooks/useNotesKeyboardShortcuts'
import { useNotesPreferences } from './hooks/useNotesPreferences'
import { useNotesSelectionLifecycle } from './hooks/useNotesSelectionLifecycle'
import { useNotesWorkspaceEffects } from './hooks/useNotesWorkspaceEffects'
import { useNotesPresentationState } from './hooks/useNotesPresentationState'
import { useNotesEditorSurfaceProps } from './hooks/useNotesEditorSurfaceProps'
import { useNotesInspectorSurfaceProps } from './hooks/useNotesInspectorSurfaceProps'
import { useNoteLinks } from './hooks/useNoteLinks'
import { Note, NoteDetail, NoteStatus } from '@/lib/api/notes'
import { ActivityDestinationBoundary } from '@/components/activity/ActivityDestinationBoundary'
import { useLocale, useTimeZone, useTranslations } from 'next-intl'
import type { UiLocale } from '@/i18n/config'

export { editableTitleFromLegacyNote } from './lib/note-formatting'

/**
 * Hooks (useNotesData, useNoteLinks, useNoteAiActions, useNotesAutoSave) report failures with an
 * English identifier string; this maps each one to its key under `navigation.notes.editor.toast`
 * so the text is translated where it is shown. An unknown string (a server message) is shown as is.
 */
const HOOK_MESSAGE_KEYS: Record<string, string> = {
  'AI action failed': 'aiFailed',
  'Nothing to process': 'nothingToProcess',
  'Write or select text before using AI assistance.': 'nothingToProcessHint',
  'Failed to request change': 'requestChangeFailed',
  'Select an entity': 'selectEntity',
  'Use the search field to pick an entity before linking.': 'selectEntityHint',
  'Failed to add link': 'addLinkFailed',
  'Failed to remove link': 'removeLinkFailed',
  'Failed to load notes': 'loadNotesFailed',
  'Failed to load note folders': 'loadFoldersFailed',
  'Failed to create note': 'createNoteFailed',
  'Failed to update note': 'updateNoteFailed',
  'Failed to create folder': 'createFolderFailed',
  'Failed to rename folder': 'renameFolderFailed',
  'Failed to delete folder': 'deleteFolderFailed',
  'Failed to save note metadata': 'saveMetadataFailed',
  'Failed to save note content': 'saveContentFailed',
}

export function NotesWorkspace({
  fixedNoteId,
  onFixedNoteTrashed,
  fixedNoteAiUnavailable,
  fixedNoteCreateUnavailable,
}: {
  fixedNoteId?: string
  onFixedNoteTrashed?: () => void
  fixedNoteAiUnavailable?: string
  fixedNoteCreateUnavailable?: string
} = {}) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const requestedNoteId = fixedNoteId || searchParams.get('note')
  const { toast } = useToast()
  const t = useTranslations('navigation.notes.editor')
  const toastText = useCallback(
    (text: string) => {
      const key = HOOK_MESSAGE_KEYS[text]
      return key ? t(`toast.${key}`) : text
    },
    [t]
  )
  const tPhone = useTranslations('navigation.notes.phone')
  const locale = useLocale() as UiLocale
  const timeZone = useTimeZone()
  const { user } = useAuth()
  const { keyboardOpen } = useMobileLayout()

  const [searchOpen, setSearchOpen] = useState(true)
  const {
    selectedNoteId,
    setSelectedNoteId,
    selectedNote,
    setSelectedNote,
    loadingNote,
    loadNote,
    activeNoteIdRef,
  } = useNotesSelection()
  useEffect(() => {
    if (requestedNoteId) setSelectedNoteId(requestedNoteId)
  }, [requestedNoteId, setSelectedNoteId])
  useEffect(() => {
    if (
      fixedNoteId &&
      selectedNote?.id === fixedNoteId &&
      (selectedNote.status === 'deleted' || selectedNote.deleted_at)
    ) {
      onFixedNoteTrashed?.()
    }
  }, [fixedNoteId, onFixedNoteTrashed, selectedNote])
  const {
    markdown,
    setMarkdown,
    titleDraft,
    setTitleDraft,
    titleManuallyEdited,
    setTitleManuallyEdited,
    statusDraft,
    setStatusDraft,
    pinnedDraft,
    setPinnedDraft,
    resetDraft,
  } = useNoteDraft()

  const handleNotesDataError = useCallback(
    (title: string, error: unknown) => {
      toast({
        variant: 'destructive',
        title: toastText(title),
        description: error instanceof Error ? error.message : t('toast.unexpected'),
      })
    },
    [t, toast, toastText]
  )
  const refreshSelectedNoteFromList = useCallback(
    (list: Note[]) => {
      setSelectedNote((previous) => {
        if (!previous) return previous
        const fresh = list.find((item) => item.id === previous.id)
        if (!fresh) return previous
        return {
          ...previous,
          title: fresh.title,
          pinned: fresh.pinned,
          status: fresh.status,
          updated_at: fresh.updated_at,
        }
      })
      setSelectedNoteId((previous) => {
        if (previous && list.some((note) => note.id === previous)) return previous
        if (requestedNoteId) return requestedNoteId
        return list[0]?.id || null
      })
    },
    [requestedNoteId]
  )
  const isPhoneRef = useRef(false)
  const handleNoteCreated = useCallback(
    (note: Note) => {
      if (fixedNoteId && note.id !== fixedNoteId) return
      setSelectedNoteId(note.id)
      if (!fixedNoteId && isPhoneRef.current) showPhoneNote(note.id)
    },
    [fixedNoteId]
  )
  const handleSelectedNotePatched = useCallback((updated: NoteDetail) => {
    setSelectedNote(updated)
    setStatusDraft(updated.status)
    setPinnedDraft(updated.pinned)
  }, [])
  const {
    notes,
    loadingNotes,
    notesFailed,
    retryingNotes,
    retryNotes,
    searchInput,
    setSearchInput,
    setSearch,
    statusFilter,
    setStatusFilter,
    sortMode,
    setSortMode,
    folderScope,
    setFolderScope,
    creatingInlineNote,
    applyNoteToList,
    createInlineNote,
    patchNote,
    folders,
    createFolder,
    renameFolder,
    deleteFolder,
    moveNoteToFolder,
    visibleNotes,
  } = useNotesData({
    userId: user?.id,
    onError: handleNotesDataError,
    onRefreshSelectedNote: refreshSelectedNoteFromList,
    onCreated: handleNoteCreated,
    onSelectedNotePatched: handleSelectedNotePatched,
  })

  const {
    isMobileViewport,
    mobileContextOpen,
    setMobileContextOpen,
    mobileLinksOpen,
    setMobileLinksOpen,
    mobilePreviewOpen,
    setMobilePreviewOpen,
    mobileCheckpointOpen,
    setMobileCheckpointOpen,
    setMobileHeaderVisible,
    mobileVisualMoreOpen,
    setMobileVisualMoreOpen,
    mobileViewportHeightPx,
    mobileWorkspaceRef,
    mobileActionNote,
    setMobileActionNote,
    editorFocused,
    setEditorFocused,
    openMobileContext,
    openMobileLinks,
    closeMobileOverlays,
    handleMobileOverlayTouchStart,
    handleMobileOverlayTouchEnd,
    handleMobileEditorTouchStart,
    handleMobileEditorTouchEnd,
    handleMobilePanelTouchStart,
    handleMobilePanelTouchEnd,
  } = useNotesMobileUi({
    keyboardOpen,
    selectedNoteId,
    onShowList: () => {
      if (!fixedNoteId) showPhoneNoteList()
    },
  })
  isPhoneRef.current = isMobileViewport
  // On a phone the list is a page of its own (`/notes`) and a note another (`/notes?note=<id>`).
  const listPage = isMobileViewport && !fixedNoteId && !searchParams.get('note')
  // Leaving a note (also with the browser's back) takes its sheets and preview along.
  useEffect(() => {
    if (!listPage) return
    closeMobileOverlays()
    setMobilePreviewOpen(false)
  }, [listPage, closeMobileOverlays, setMobilePreviewOpen])
  const { showContext, setShowContext, sections, setSections, foldersOpen, setFoldersOpen } =
    useNotesPreferences(user?.id)
  const [catalogCollapsed, setCatalogCollapsed] = useState(() => {
    if (typeof window === 'undefined') return false
    return window.localStorage.getItem('sara.notes.catalog.collapsed') === '1'
  })

  useEffect(() => {
    window.localStorage.setItem('sara.notes.catalog.collapsed', catalogCollapsed ? '1' : '0')
  }, [catalogCollapsed])

  const {
    linkDraft,
    setLinkDraft,
    advancedLinkMode,
    setAdvancedLinkMode,
    linkSearching,
    linkResults,
    showLinkResults,
    setShowLinkResults,
    addingLink,
    linkCache,
    selectLinkResult,
    addLink,
    removeLink,
  } = useNoteLinks({
    selectedNoteId,
    selectedNote,
    onUpdated: (updated) => {
      setSelectedNote(updated)
      applyNoteToList(updated)
    },
    onError: (title, error) =>
      toast({
        variant: 'destructive',
        title: toastText(title),
        description: error instanceof Error ? error.message : String(error),
      }),
    onDuplicate: () => toast({ title: t('toast.linkExists') }),
  })

  const {
    loadingMoreVersions,
    checkpointLabel,
    setCheckpointLabel,
    checkpointNote,
    setCheckpointNote,
    creatingCheckpoint,
    previewVersion,
    setPreviewVersion,
    previewMarkdown,
    setPreviewMarkdown,
    previewLoading,
    setPreviewLoading,
    loadMoreVersions,
    createCheckpoint,
    openVersionPreview,
    createCheckpointFromPreview,
    restoreVersion,
  } = useNoteVersions({
    selectedNoteId,
    selectedNote,
    onNoteUpdated: (updater) => setSelectedNote((prev) => (prev ? updater(prev) : prev)),
    onError: (error) =>
      toast({
        variant: 'destructive',
        title: t('toast.loadOlderVersions'),
        description: error instanceof Error ? error.message : t('toast.unexpected'),
      }),
    onPreviewError: (error) =>
      toast({
        variant: 'destructive',
        title: t('toast.loadVersionPreview'),
        description: error instanceof Error ? error.message : t('toast.unexpected'),
      }),
    onCheckpointError: (error) =>
      toast({
        variant: 'destructive',
        title: t('toast.createCheckpoint'),
        description: error instanceof Error ? error.message : t('toast.unexpected'),
      }),
    onCheckpointCreated: () => {
      setCheckpointLabel('')
      setCheckpointNote('')
      setMobileCheckpointOpen(false)
      toast({ title: t('toast.checkpointCreated') })
    },
    onPreviewCheckpointCreated: () => toast({ title: t('toast.checkpointCreated') }),
    onRestoreError: (error) =>
      toast({
        variant: 'destructive',
        title: t('toast.restoreVersion'),
        description: error instanceof Error ? error.message : t('toast.unexpected'),
      }),
    onUpdated: (updated) => {
      setSelectedNote(updated)
      applyNoteToList(updated)
    },
    onRestored: async (versionNumber) => {
      if (selectedNoteId) await loadNote(selectedNoteId)
      toast({ title: `Restored v${versionNumber}` })
    },
    beforeCreateCheckpoint: async () => {
      if (contentSaveTimerRef.current) {
        clearTimeout(contentSaveTimerRef.current)
        contentSaveTimerRef.current = null
      }
      await saveContentBeforeCheckpoint(
        selectedNoteId || '',
        markdownRef.current,
        lastSavedMarkdownRef
      )
    },
  })
  const titleInputRef = useRef<HTMLInputElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const editorRef = useRef<HTMLTextAreaElement | null>(null)
  const visualEditorRef = useRef<HTMLDivElement | null>(null)
  const markdownRef = useRef('')
  const suppressVisualInputRef = useRef(0)
  const saveErrorResetRef = useRef<() => void>(() => undefined)
  const clearSaveError = useCallback(() => saveErrorResetRef.current(), [])
  const {
    canUndo,
    canRedo,
    updateMarkdownValue,
    handleUndo,
    handleRedo,
    parkHistory,
    restoreHistory,
    resetHistory,
  } = useNoteHistory({
    markdownRef,
    setMarkdown,
    onMarkdownChanged: clearSaveError,
  })
  const {
    editorMode,
    setEditorMode,
    visualToolbarState,
    refreshVisualToolbarState,
    resetVisualToolbarState,
    runVisualCommand: runVisualExec,
    handleVisualInput,
    handleVisualClick,
    headingToolbarValue,
    visualLinkDialogOpen,
    visualLinkTextDraft,
    setVisualLinkTextDraft,
    visualLinkUrlDraft,
    setVisualLinkUrlDraft,
    visualLinkMode,
    editVisualLink,
    closeVisualLinkDialog,
    applyVisualLinkDialog,
  } = useNoteVisualEditor({
    storageKey: `sara.notes.editorMode.v2.${user?.id || 'anon'}`,
    isMobileViewport,
    visualEditorRef,
    markdownRef,
    suppressVisualInputRef,
    updateMarkdownValue,
    markdown,
    selectedNoteId,
  })
  const createQueryHandledRef = useRef(false)
  const lastSavedMarkdownRef = useRef('')
  const previousNoteIdRef = useRef<string | null>(null)
  const unmountedRef = useRef(false)
  const onContentUpdated = useCallback((detail: NoteDetail) => {
    setSelectedNote(detail)
  }, [])
  const onMetadataUpdated = useCallback(
    (updated: NoteDetail, patch: { title?: string; status?: NoteStatus; pinned?: boolean }) => {
      setSelectedNote(updated)
      setStatusDraft(updated.status)
      setPinnedDraft(updated.pinned)
      const nextTitle = editableTitleFromLegacyNote(updated.title, titleManuallyEdited)
      if (!titleManuallyEdited || patch.title) {
        setTitleDraft(nextTitle)
        setTitleManuallyEdited(Boolean(nextTitle.trim()))
      }
    },
    [titleManuallyEdited]
  )
  const {
    contentSaving,
    setContentSaving,
    metaSaving,
    setMetaSaving,
    saveError,
    setSaveError,
    contentSaveTimerRef,
    metadataSaveTimerRef,
    queuedContentRef,
    queuedMetadataRef,
    contentInFlightRef,
    metadataInFlightRef,
    scheduleContentSave,
    scheduleMetadataSave,
    flushBeforeSwitch,
  } = useNotesAutoSave({
    activeNoteIdRef,
    lastSavedMarkdownRef,
    unmountedRef,
    applyNoteToList,
    onContentUpdated,
    onMetadataUpdated,
  })
  saveErrorResetRef.current = () => setSaveError(null)
  const hydratingNoteRef = useRef(false)
  const loadedContentNoteIdRef = useRef<string | null>(null)
  const previousEditorModeRef = useRef<EditorMode>('text')

  useEffect(() => {
    if (fixedNoteId) return
    const shouldCreate = searchParams.get('create') === '1'
    if (!shouldCreate) {
      createQueryHandledRef.current = false
      return
    }
    if (createQueryHandledRef.current || creatingInlineNote) return

    createQueryHandledRef.current = true
    void createInlineNote()
  }, [createInlineNote, creatingInlineNote, fixedNoteId, searchParams])

  const {
    toggleUnorderedList,
    toggleOrderedList,
    toggleTaskList,
    toggleBlockquoteLines,
    cycleMobileListMode,
    insertHorizontalRule,
    insertCodeBlock,
    toggleInlineCode,
    applyVisualBlock,
    handleTextEditorKeyDown,
    handleVisualEditorKeyDown,
  } = useNotesEditorInteractions({
    editorMode,
    editorRef,
    visualEditorRef,
    markdownRef,
    updateMarkdownValue,
    runVisualCommand: runVisualExec,
    refreshVisualToolbarState,
    visualToolbarState,
    handleUndo,
    handleRedo,
  })

  const outgoingTitle = useMemo(() => {
    const typed = titleDraft.trim()
    if (typed) return typed
    const derived = extractAutoTitle(markdown).trim()
    if (derived) return derived
    return 'Untitled note'
  }, [markdown, titleDraft])

  const metadataPatch = useMemo(() => {
    if (!selectedNote) return null

    const patch: {
      title?: string
      status?: NoteStatus
      pinned?: boolean
    } = {}

    if (outgoingTitle !== selectedNote.title) {
      patch.title = outgoingTitle
    }
    if (statusDraft !== selectedNote.status) {
      patch.status = statusDraft
    }
    if (pinnedDraft !== selectedNote.pinned) {
      patch.pinned = pinnedDraft
    }

    if (Object.keys(patch).length === 0) {
      return null
    }
    return patch
  }, [outgoingTitle, pinnedDraft, selectedNote, statusDraft])

  const resolveStatusMessage = useMemo(() => {
    if (contentSaving || metaSaving) return t('saving')
    if (saveError) return toastText(saveError)
    return ''
  }, [contentSaving, metaSaving, saveError, t, toastText])

  const [failedNoteId, setFailedNoteId] = useState<string | null>(null)
  const [noteReloadKey, setNoteReloadKey] = useState(0)
  useEffect(() => setFailedNoteId(null), [selectedNoteId])
  useNotesSelectionLifecycle({
    selectedNoteId,
    selectedNote,
    loadingNote,
    markdown,
    titleManuallyEdited,
    setSelectedNote,
    setMarkdown,
    setTitleDraft,
    setTitleManuallyEdited,
    setStatusDraft,
    setPinnedDraft,
    setLinkDraft,
    setShowLinkResults,
    setSaveError,
    setContentSaving,
    setMetaSaving,
    resetDraft,
    resetHistory,
    parkHistory,
    restoreHistory,
    loadNote,
    flushBeforeSwitch,
    scheduleContentSave,
    scheduleMetadataSave,
    contentSaveTimerRef,
    metadataSaveTimerRef,
    markdownRef,
    lastSavedMarkdownRef,
    previousNoteIdRef,
    activeNoteIdRef,
    queuedContentRef,
    queuedMetadataRef,
    contentInFlightRef,
    metadataInFlightRef,
    hydratingNoteRef,
    loadedContentNoteIdRef,
    metadataPatch,
    reloadKey: noteReloadKey,
    onLoadError: (error) => {
      setFailedNoteId(activeNoteIdRef.current)
      toast({
        variant: 'destructive',
        title: t('toast.loadNote'),
        description: error instanceof Error ? error.message : t('toast.unexpected'),
      })
    },
  })

  useNotesWorkspaceEffects({
    searchInput,
    setSearch,
    searchOpen,
    searchInputRef,
    editorMode,
    previousEditorModeRef,
    selectedNoteId,
    hydratingNoteRef,
    loadedContentNoteIdRef,
    visualEditorRef,
    markdownRef,
    updateMarkdownValue,
    resetVisualToolbarState,
    refreshVisualToolbarState,
    titleInputRef,
    mobileActionNote,
    notes,
    setMobileActionNote,
    queuedContentRef,
    lastSavedMarkdownRef,
    unmountedRef,
    contentSaveTimerRef,
    metadataSaveTimerRef,
    isMobileViewport,
    editorRef,
    markdown,
    manageMainOverflow: !fixedNoteId,
    // A phone opens a note to read it: no field takes the focus by itself.
    focusTitleOnSelection: !fixedNoteId && !isMobileViewport,
  })

  const getAiSelectionTarget = useNoteAiSelectionTarget({
    editorMode,
    markdown,
    editorRef,
    visualEditorRef,
  })

  const { lockSelectionGestures, hasActiveEditorSelection, openMobilePreview, closeMobilePreview } =
    useNoteMobileEditorInteractions({
      isMobileViewport,
      editorMode,
      editorRef,
      visualEditorRef,
      getSelectionTarget: getAiSelectionTarget,
      setMobilePreviewOpen,
      setMobileVisualMoreOpen,
      setMobileHeaderVisible,
    })

  const {
    aiMenuOpen,
    setAiMenuOpen,
    aiBusy,
    aiPreviewOpen,
    setAiPreviewOpen,
    aiPreviewMarkdown,
    aiRequestInstruction,
    setAiRequestInstruction,
    aiSelectionTarget,
    setAiSelectionTarget,
    aiProgressStep,
    runNoteAiAction,
    handleAiRequestChange,
    handleAiAccept,
  } = useNoteAiActions({
    onError: (title, error) =>
      toast({
        variant: 'destructive',
        title: toastText(title),
        description: error instanceof Error ? error.message : t('toast.unexpected'),
      }),
    onNotice: (title, description) =>
      toast({
        variant: 'destructive',
        title: toastText(title),
        description: toastText(description),
      }),
    onAccepted: () => toast({ title: t('toast.aiApplied') }),
    selectedNoteId,
    markdown,
    getSelectionTarget: getAiSelectionTarget,
    updateMarkdownValue,
  })

  const notifyAiProposalRequired = useCallback(() => {
    if (!fixedNoteId) return false
    toast({ title: fixedNoteAiUnavailable || t('toast.aiRequiresProposal') })
    return true
  }, [fixedNoteAiUnavailable, fixedNoteId, t, toast])

  const createNote = useCallback(() => {
    if (fixedNoteId) {
      toast({
        title: fixedNoteCreateUnavailable || 'This note is fixed to its company master plan.',
      })
      return
    }
    void createInlineNote()
  }, [createInlineNote, fixedNoteCreateUnavailable, fixedNoteId, toast])

  const [phoneDrawer, setPhoneDrawer] = useState<'search' | 'filter' | null>(null)
  useEffect(() => {
    if (!listPage) setPhoneDrawer(null)
  }, [listPage])
  const filterCount = Number(statusFilter !== 'active') + Number(sortMode !== 'updated_desc')

  // The phone footer (shell, `NotesFooterControls`) reads this state and runs these existing actions.
  const notesPhoneActive = isMobileViewport && !fixedNoteId
  const hasOpenNote =
    selectedNoteId !== null && selectedNoteId !== undefined && selectedNoteId !== ''
  useEffect(() => {
    publishNotesPhoneUi({
      active: notesPhoneActive,
      hasNote: hasOpenNote && !listPage,
      editorMode,
      keyboardOpen,
      creating: creatingInlineNote,
      listOpen: listPage,
      drawer: phoneDrawer,
      filterCount,
    })
  }, [notesPhoneActive, hasOpenNote, editorMode, keyboardOpen, creatingInlineNote, listPage, phoneDrawer, filterCount])
  useEffect(() => {
    registerNotesPhoneActions({
      create: createNote,
      toggleMode: () => setEditorMode((value) => (value === 'visual' ? 'text' : 'visual')),
      openSearch: () => setPhoneDrawer('search'),
      openFilter: () => setPhoneDrawer('filter'),
      // Focus inside the tap, so that the phone brings up the keyboard and the formatting bar.
      edit: () => {
        const field = editorMode === 'visual' ? visualEditorRef.current : editorRef.current
        field?.focus({ preventScroll: true })
      },
    })
  }, [createNote, setEditorMode, editorMode])
  useEffect(() => resetNotesPhoneUi, [])
  useNotesKeyboardShortcuts({
    createNote,
    setEditorMode,
    isMobileViewport,
    mobileContextOpen,
    mobileLinksOpen,
    mobileCheckpointOpen,
    mobileActionNote,
    setMobileContextOpen,
    setMobileLinksOpen,
    setMobileCheckpointOpen,
    setMobileActionNote,
    setMobileVisualMoreOpen,
    searchOpen,
    setSearchOpen,
    showContext,
    setShowContext,
  })

  const {
    currentVersionDisplay,
    contentMetrics,
    createdByDisplay,
    checkpointVersions,
    autoVersions,
    mobileWorkspaceHeight,
    mobileEditorBottomPadding,
    aiProgressLabel,
  } = useNotesPresentationState({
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
    hasAiSelection: Boolean(aiSelectionTarget?.hasSelection),
  })

  useNotesVisibleSelection(
    visibleNotes,
    setSelectedNoteId,
    // A phone address names the open note: a filtered list must not swap it for another one.
    fixedNoteId ||
      (loadingNotes || isMobileViewport ? (requestedNoteId ?? undefined) : undefined)
  )

  const openAiHelpFromLinks = useCallback(() => {
    if (notifyAiProposalRequired()) return
    setAiMenuOpen(true)
    if (isMobileViewport) {
      setMobileLinksOpen(false)
      setMobileCheckpointOpen(false)
      setMobileContextOpen(true)
      setMobileHeaderVisible(true)
    }
  }, [isMobileViewport, notifyAiProposalRequired, setAiMenuOpen])

  const editorSurfaceProps = useNotesEditorSurfaceProps({
    selectedNoteId,
    selectedNote,
    loadingNote,
    isMobileViewport,
    titleDraft,
    markdown,
    pinnedDraft,
    statusDraft,
    aiBusy,
    editorMode,
    titleInputRef,
    canUndo,
    canRedo,
    visualToolbarState,
    headingToolbarValue,
    editorRef,
    visualEditorRef,
    mobileEditorBottomPadding,
    mobileVisualMoreOpen,
    editorFocused,
    mobilePreviewOpen,
    showContext,
    catalogCollapsed,
    notesCount: notes.length,
    resolveStatusMessage,
    onCreateNote: createNote,
    onTouchStart: (event) =>
      handleMobileEditorTouchStart(event, mobileContextOpen, hasActiveEditorSelection),
    onTouchEnd: (event) =>
      handleMobileEditorTouchEnd(event, mobileContextOpen, hasActiveEditorSelection),
    onOpenList: () => {
      if (!fixedNoteId) showPhoneNoteList()
    },
    onAiHelp: openAiHelpFromLinks,
    onToggleMode: () => setEditorMode((value) => (value === 'visual' ? 'text' : 'visual')),
    onPreview: openMobilePreview,
    onOpenContext: openMobileContext,
    onToggleInspector: () => setShowContext((value) => !value),
    onToggleCatalog: () => {
      if (!fixedNoteId) setCatalogCollapsed(false)
    },
    onOpenLinks: openMobileLinks,
    onOpenCheckpoint: () => {
      setMobileContextOpen(false)
      setMobileLinksOpen(false)
      setMobileCheckpointOpen(true)
    },
    onTogglePinned: () => setPinnedDraft((value) => !value),
    onToggleStatus: () =>
      setStatusDraft((previous) => (previous === 'active' ? 'archived' : 'active')),
    onDelete: () => {
      if (!selectedNoteId) return
      void patchNote(selectedNoteId, { status: 'deleted' })
      if (isMobileViewport && !fixedNoteId) showPhoneNoteList()
    },
    onTitleChange: setTitleDraft,
    onTitleManualChange: setTitleManuallyEdited,
    onUndo: handleUndo,
    onRedo: handleRedo,
    onEditorModeChange: setEditorMode,
    onPinnedChange: setPinnedDraft,
    onApplyVisualBlock: applyVisualBlock,
    onRunVisualCommand: runVisualExec,
    onToggleUnorderedList: toggleUnorderedList,
    onToggleOrderedList: toggleOrderedList,
    onToggleTaskList: toggleTaskList,
    onToggleBlockquoteLines: toggleBlockquoteLines,
    onToggleInlineCode: toggleInlineCode,
    onInsertCodeBlock: insertCodeBlock,
    onInsertHorizontalRule: insertHorizontalRule,
    onEditVisualLink: editVisualLink,
    onChangeMarkdown: updateMarkdownValue,
    onTextKeyDown: handleTextEditorKeyDown,
    onTextFocus: () => {
      setEditorFocused(true)
      setMobileVisualMoreOpen(false)
      setMobileHeaderVisible(true)
    },
    onTextBlur: () => {
      setEditorFocused(false)
      setMobileVisualMoreOpen(false)
    },
    onTextSelect: () => {
      if (hasActiveEditorSelection()) lockSelectionGestures()
    },
    onVisualInput: handleVisualInput,
    onVisualClick: handleVisualClick,
    onVisualKeyDown: handleVisualEditorKeyDown,
    onVisualFocus: () => {
      setEditorFocused(true)
      setMobileHeaderVisible(true)
      refreshVisualToolbarState()
    },
    onVisualBlur: () => {
      setEditorFocused(false)
      setMobileVisualMoreOpen(false)
      requestAnimationFrame(() => refreshVisualToolbarState())
    },
    onToggleBold: () => runVisualExec('bold'),
    onToggleItalic: () => runVisualExec('italic'),
    onToggleHeading: () => applyVisualBlock(headingToolbarValue === 'p' ? 'h2' : 'p'),
    onCycleListMode: cycleMobileListMode,
    onToggleMore: () => setMobileVisualMoreOpen((value) => !value),
  })

  const inspectorSurfaceProps = useNotesInspectorSurfaceProps({
    isMobileViewport,
    editorFocused,
    previewVisible: previewVersion !== null,
    showContext,
    onToggleContext: () => setShowContext((value) => !value),
    onTouchStart: handleMobilePanelTouchStart,
    onTouchEnd: (event) =>
      handleMobilePanelTouchEnd(event, () => setMobileContextOpen(false)),
    sections,
    onSectionsChange: setSections,
    selectedNote,
    selectedNoteId,
    aiBusy,
    aiMenuOpen: fixedNoteId ? false : aiMenuOpen,
    aiProgressLabel,
    onToggleAiMenu: () => {
      if (!notifyAiProposalRequired()) setAiMenuOpen((previous) => !previous)
    },
    onRunAiAction: (action) => {
      if (!notifyAiProposalRequired()) void runNoteAiAction(action)
    },
    linkDraft,
    onLinkDraftChange: setLinkDraft,
    advancedLinkMode,
    onAdvancedLinkModeChange: setAdvancedLinkMode,
    linkSearching,
    linkResults,
    showLinkResults,
    onShowLinkResultsChange: setShowLinkResults,
    addingLink,
    linkCache,
    onSelectLinkResult: selectLinkResult,
    onAddLink: () => void addLink(),
    onRemoveLink: (linkId) => void removeLink(linkId),
    onNavigate: (href) => router.push(href),
    status: statusDraft,
    onStatusChange: setStatusDraft,
    currentVersion: currentVersionDisplay,
    words: contentMetrics.words,
    characters: contentMetrics.totalCharacters,
    charactersExcludingSpaces: contentMetrics.charactersExcludingSpaces,
    createdBy: createdByDisplay,
    checkpointLabel,
    onCheckpointLabelChange: setCheckpointLabel,
    checkpointNote,
    onCheckpointNoteChange: setCheckpointNote,
    creatingCheckpoint,
    onCreateCheckpoint: () => void createCheckpoint(),
    checkpointVersions,
    autoVersions,
    loadingMoreVersions,
    onPreviewVersion: (version) => void openVersionPreview(version),
    onRestoreVersion: (versionNumber) => void restoreVersion(versionNumber),
    onLoadMoreVersions: () => void loadMoreVersions(),
  })

  const listFiltered =
    searchInput.trim() !== '' || statusFilter !== 'active' || folderScope !== 'all'
  const resetListFilters = () => {
    setSearchInput('')
    setStatusFilter('active')
    setFolderScope('all')
  }

  return (
    <div
      ref={mobileWorkspaceRef}
      className="notes-calm"
      style={isMobileViewport ? { height: mobileWorkspaceHeight, minHeight: 0 } : undefined}
    >
      <ActivityDestinationBoundary
        destination={
          !listPage && selectedNote && selectedNote.id === selectedNoteId
            ? {
                objectType: 'note',
                objectId: selectedNote.id,
                objectTitle: selectedNote.title,
                canonicalHref: `/notes?note=${encodeURIComponent(selectedNote.id)}`,
                surface: 'notes',
              }
            : null
        }
      />
      <MobileOverlayBackdrop
        visible={
          isMobileViewport &&
          (mobileContextOpen || mobileLinksOpen || mobileCheckpointOpen)
        }
        onClose={closeMobileOverlays}
      />
      <div
        className="nc-columns"
        data-catalog={!fixedNoteId && !isMobileViewport && !catalogCollapsed ? 'true' : undefined}
        data-inspector={isMobileViewport ? undefined : showContext ? 'open' : 'closed'}
        data-list-page={listPage || undefined}
      >
        {!fixedNoteId ? (
          <NotesCatalogSurface
            isMobileViewport={isMobileViewport}
            listPage={listPage}
            catalogCollapsed={catalogCollapsed}
            editorFocused={editorFocused}
            catalogProps={{
              isMobileViewport: isMobileViewport,
              creatingInlineNote: creatingInlineNote,
              searchInputRef: searchInputRef,
              searchInput: searchInput,
              statusFilter: statusFilter,
              sortMode: sortMode,
              folderScope: folderScope,
              foldersOpen: foldersOpen,
              notes: notes,
              visibleNotes: visibleNotes,
              folders: folders,
              onCreateFolder: createFolder,
              onRenameFolder: renameFolder,
              onDeleteFolder: deleteFolder,
              onMoveNoteToFolder: moveNoteToFolder,
              selectedNoteId: selectedNoteId,
              loadingNotes: loadingNotes,
              notesFailed,
              retryingNotes,
              onRetryNotes: retryNotes,
              filtered: listFiltered,
              onResetFilters: resetListFilters,
              onCollapseCatalog: () => {
                setFoldersOpen(false)
                setCatalogCollapsed(true)
              },
              onCreateNote: createNote,
              onSearchInputChange: setSearchInput,
              onStatusFilterChange: setStatusFilter,
              onSortModeChange: setSortMode,
              onFolderToggle: () => setFoldersOpen((prev) => !prev),
              onFolderScopeChange: setFolderScope,
              onSelectNote: (note) => {
                if (fixedNoteId) return
                setSelectedNoteId(note.id)
                if (isMobileViewport) showPhoneNote(note.id)
              },
              onContextMenu: (note, event) => {
                if (!isMobileViewport) return
                event.preventDefault()
                setMobileActionNote(note)
              },
              onLongPress: setMobileActionNote,
            }}
          />
        ) : null}

        <NotesEditorSurface
          {...editorSurfaceProps}
          headerPlacement={listPage ? 'none' : fixedNoteId ? 'inline' : 'app-bar'}
          contentProps={{
            ...editorSurfaceProps.contentProps,
            chromeProps: {
              ...editorSurfaceProps.contentProps.chromeProps,
              meta: selectedNote
                ? `${noteDayLine(selectedNote.updated_at, locale, timeZone)} · ${tPhone('words', { count: contentMetrics.words })}`
                : undefined,
            },
          }}
          listState={
            loadingNotes || retryingNotes
              ? 'loading'
              : notesFailed
                ? 'failed'
                : listFiltered
                  ? 'filtered'
                  : 'ready'
          }
          onResetFilters={resetListFilters}
          onRetryList={retryNotes}
          noteFailed={failedNoteId !== null && failedNoteId === selectedNoteId}
          onRetryNote={() => {
            setFailedNoteId(null)
            setNoteReloadKey((key) => key + 1)
          }}
        />

        <NotesInspectorSurface {...inspectorSurfaceProps} />
      </div>

      {listPage ? (
        <NotesPhoneDrawers
          drawer={phoneDrawer}
          onClose={() => setPhoneDrawer(null)}
          userId={user?.id}
          statusFilter={statusFilter}
          onStatusFilterChange={setStatusFilter}
          sortMode={sortMode}
          onSortModeChange={setSortMode}
          folderScope={folderScope}
          folders={folders}
          onSelectNote={(note) => {
            setPhoneDrawer(null)
            setSelectedNoteId(note.id)
            showPhoneNote(note.id)
          }}
          onLongPress={(note) => {
            setPhoneDrawer(null)
            setMobileActionNote(note)
          }}
        />
      ) : null}

      <NotesMobileSurfaces
        isMobileViewport={isMobileViewport}
        mobileActionNote={mobileActionNote}
        mobileContextOpen={mobileContextOpen}
        mobileLinksOpen={mobileLinksOpen}
        mobileCheckpointOpen={mobileCheckpointOpen}
        mobilePreviewOpen={mobilePreviewOpen}
        selectedNote={selectedNote}
        selectedNoteId={selectedNoteId}
        statusDraft={statusDraft}
        words={contentMetrics.words}
        characters={contentMetrics.totalCharacters}
        createdBy={createdByDisplay}
        sections={sections}
        linkDraft={linkDraft}
        linkResults={linkResults}
        linkCache={linkCache}
        linkSearching={linkSearching}
        addingLink={addingLink}
        aiBusy={aiBusy}
        checkpointLabel={checkpointLabel}
        checkpointNote={checkpointNote}
        creatingCheckpoint={creatingCheckpoint}
        loadingMoreVersions={loadingMoreVersions}
        markdown={markdown}
        onStatusChange={setStatusDraft}
        onSectionsChange={setSections}
        onTouchStart={handleMobileOverlayTouchStart}
        onTouchEnd={handleMobileOverlayTouchEnd}
        onCloseActionNote={() => setMobileActionNote(null)}
        onPatchNote={(noteId, patch) => void patchNote(noteId, patch)}
        onCloseContext={() => setMobileContextOpen(false)}
        onCreateCheckpointFromContext={() => {
          setMobileContextOpen(false)
          setMobileCheckpointOpen(true)
        }}
        onPreviewVersion={(version) => void openVersionPreview(version)}
        onRestoreVersion={(versionNumber) => void restoreVersion(versionNumber)}
        onLoadMoreVersions={() => void loadMoreVersions()}
        onCloseLinks={() => setMobileLinksOpen(false)}
        onAiHelpFromLinks={openAiHelpFromLinks}
        onLinkDraftChange={(patch) => setLinkDraft((prev) => ({ ...prev, ...patch }))}
        onSelectLinkResult={selectLinkResult}
        onAddLink={() => void addLink()}
        onRemoveLink={(linkId) => void removeLink(linkId)}
        onCloseCheckpoint={() => setMobileCheckpointOpen(false)}
        onCheckpointLabelChange={setCheckpointLabel}
        onCheckpointNoteChange={setCheckpointNote}
        onCreateCheckpoint={() => void createCheckpoint()}
        onClosePreview={closeMobilePreview}
      />

      <NotesWorkspaceDialogSurface
        visualLinkDialogOpen={visualLinkDialogOpen}
        visualLinkMode={visualLinkMode}
        visualLinkTextDraft={visualLinkTextDraft}
        visualLinkUrlDraft={visualLinkUrlDraft}
        previewVersion={previewVersion}
        previewMarkdown={previewMarkdown}
        previewLoading={previewLoading}
        aiPreviewOpen={fixedNoteId ? false : aiPreviewOpen}
        aiPreviewMarkdown={aiPreviewMarkdown}
        aiRequestInstruction={aiRequestInstruction}
        aiBusy={aiBusy}
        setVisualLinkTextDraft={setVisualLinkTextDraft}
        setVisualLinkUrlDraft={setVisualLinkUrlDraft}
        closeVisualLinkDialog={closeVisualLinkDialog}
        applyVisualLinkDialog={applyVisualLinkDialog}
        setPreviewVersion={setPreviewVersion}
        setPreviewMarkdown={setPreviewMarkdown}
        setPreviewLoading={setPreviewLoading}
        createCheckpointFromPreview={() => void createCheckpointFromPreview()}
        setAiPreviewOpen={setAiPreviewOpen}
        setAiRequestInstruction={setAiRequestInstruction}
        setAiSelectionTarget={setAiSelectionTarget}
        handleAiRequestChange={() => {
          if (!notifyAiProposalRequired()) void handleAiRequestChange()
        }}
        handleAiAccept={() => {
          if (!notifyAiProposalRequired()) handleAiAccept()
        }}
      />
    </div>
  )
}
