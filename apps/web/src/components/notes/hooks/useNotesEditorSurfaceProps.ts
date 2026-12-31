import type {
  ComponentProps,
  KeyboardEventHandler,
  MouseEventHandler,
  RefObject,
  TouchEventHandler,
} from 'react'
import type { NoteDetail } from '@/lib/api/notes'
import { NotesEditorSurface } from '../NotesEditorSurface'
import type { VisualToolbarState } from './useNoteVisualEditor'
import { editableTitleFromLegacyNote } from '../lib/note-formatting'

type UseNotesEditorSurfacePropsOptions = {
  selectedNoteId: string | null
  selectedNote: NoteDetail | null
  loadingNote: boolean
  isMobileViewport: boolean
  titleDraft: string
  markdown: string
  pinnedDraft: boolean
  statusDraft: NoteDetail['status']
  aiBusy: boolean
  editorMode: 'text' | 'visual'
  titleInputRef: RefObject<HTMLInputElement | null>
  canUndo: boolean
  canRedo: boolean
  visualToolbarState: VisualToolbarState
  headingToolbarValue: string
  editorRef: RefObject<HTMLTextAreaElement | null>
  visualEditorRef: RefObject<HTMLDivElement | null>
  mobileEditorBottomPadding: string
  mobileVisualMoreOpen: boolean
  editorFocused: boolean
  mobilePreviewOpen: boolean
  showContext: boolean
  catalogCollapsed: boolean
  notesCount: number
  resolveStatusMessage: string
  onCreateNote: () => void
  onTouchStart: TouchEventHandler<HTMLElement>
  onTouchEnd: TouchEventHandler<HTMLElement>
  onOpenList: () => void
  onAiHelp: () => void
  onToggleMode: () => void
  onPreview: () => void
  onOpenContext: () => void
  onToggleInspector: () => void
  onToggleCatalog: () => void
  onOpenLinks: () => void
  onOpenCheckpoint: () => void
  onTogglePinned: () => void
  onToggleStatus: () => void
  onDelete: () => void
  onTitleChange: (value: string) => void
  onTitleManualChange: (value: boolean) => void
  onUndo: () => void
  onRedo: () => void
  onEditorModeChange: (mode: 'text' | 'visual') => void
  onPinnedChange: (pinned: boolean) => void
  onApplyVisualBlock: (format: 'h1' | 'h2' | 'h3' | 'h4' | 'p') => void
  onRunVisualCommand: (command: string, value?: string) => void
  onToggleUnorderedList: () => void
  onToggleOrderedList: () => void
  onToggleTaskList: () => void
  onToggleBlockquoteLines: () => void
  onToggleInlineCode: () => void
  onInsertCodeBlock: () => void
  onInsertHorizontalRule: () => void
  onEditVisualLink: () => void
  onChangeMarkdown: (value: string) => void
  onTextKeyDown: KeyboardEventHandler<HTMLTextAreaElement>
  onTextFocus: () => void
  onTextBlur: () => void
  onTextSelect: () => void
  onVisualInput: () => void
  onVisualClick: MouseEventHandler<HTMLDivElement>
  onVisualKeyDown: KeyboardEventHandler<HTMLDivElement>
  onVisualFocus: () => void
  onVisualBlur: () => void
  onToggleBold: () => void
  onToggleItalic: () => void
  onToggleHeading: () => void
  onCycleListMode: () => void
  onToggleMore: () => void
}

export function useNotesEditorSurfaceProps(
  options: UseNotesEditorSurfacePropsOptions
): ComponentProps<typeof NotesEditorSurface> {
  const {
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
    notesCount,
    resolveStatusMessage,
    onCreateNote,
    onTouchStart,
    onTouchEnd,
    onOpenList,
    onAiHelp,
    onToggleMode,
    onPreview,
    onOpenContext,
    onToggleInspector,
    onToggleCatalog,
    onOpenLinks,
    onOpenCheckpoint,
    onTogglePinned,
    onToggleStatus,
    onDelete,
    onTitleChange,
    onTitleManualChange,
    onUndo,
    onRedo,
    onEditorModeChange,
    onPinnedChange,
    onApplyVisualBlock,
    onRunVisualCommand,
    onToggleUnorderedList,
    onToggleOrderedList,
    onToggleTaskList,
    onToggleBlockquoteLines,
    onToggleInlineCode,
    onInsertCodeBlock,
    onInsertHorizontalRule,
    onEditVisualLink,
    onChangeMarkdown,
    onTextKeyDown,
    onTextFocus,
    onTextBlur,
    onTextSelect,
    onVisualInput,
    onVisualClick,
    onVisualKeyDown,
    onVisualFocus,
    onVisualBlur,
    onToggleBold,
    onToggleItalic,
    onToggleHeading,
    onCycleListMode,
    onToggleMore,
  } = options

  return {
    selectedNoteId,
    hasSelectedNote: Boolean(selectedNote),
    loadingNote,
    isMobileViewport,
    onCreateNote,
    onTouchStart,
    onTouchEnd,
    mobileHeaderProps: {
      title: titleDraft.trim() || editableTitleFromLegacyNote(selectedNote?.title),
      hasNote: Boolean(selectedNote),
      noteId: selectedNoteId,
      aiBusy,
      editorMode,
      pinned: pinnedDraft,
      status: statusDraft,
      hasMarkdown: Boolean(markdown.trim()),
      onOpenList,
      onAiHelp,
      onToggleMode,
      onPreview,
      onOpenContext,
      onOpenLinks,
      onOpenCheckpoint,
      onTogglePinned,
      onToggleStatus,
      onDelete,
    },
    contentProps: {
      editorMode,
      isMobileViewport,
      showContext,
      catalogCollapsed,
      notesCount,
      onToggleCatalog,
      onToggleInspector,
      resolveStatusMessage,
      chromeProps: {
        isMobileViewport,
            titleInputRef,
        titleDraft,
        onTitleChange,
        onTitleManualChange,
        editorMode,
        canUndo,
        onUndo,
        canRedo,
        onRedo,
        onEditorModeChange,
        pinnedDraft,
        onPinnedChange,
      },
      toolbarProps: {
        visible: !isMobileViewport,
        headingToolbarValue,
        visualToolbarState,
            onApplyVisualBlock,
        onRunVisualCommand,
        onToggleUnorderedList,
        onToggleOrderedList,
        onToggleTaskList,
        onToggleBlockquoteLines,
        onToggleInlineCode,
        onInsertCodeBlock,
        onInsertHorizontalRule,
        onEditVisualLink,
        canUndo,
        onUndo,
        canRedo,
        onRedo,
      },
      textCanvasProps: {
        editorRef,
        markdown,
        isMobileViewport,
        mobileEditorBottomPadding,
        onChange: onChangeMarkdown,
        onKeyDown: onTextKeyDown,
        onFocus: onTextFocus,
        onBlur: onTextBlur,
        onSelect: onTextSelect,
          },
      visualCanvasProps: {
        visualEditorRef,
        isMobileViewport,
        mobileEditorBottomPadding,
        onInput: onVisualInput,
        onClick: onVisualClick,
        onKeyDown: onVisualKeyDown,
            onFocus: onVisualFocus,
        onBlur: onVisualBlur,
      },
      mobileToolbarProps: {
        visible:
          isMobileViewport &&
          selectedNoteId !== null &&
          editorMode === 'visual' &&
          editorFocused &&
          !mobilePreviewOpen,
        expanded: mobileVisualMoreOpen,
        headingToolbarValue,
        visualToolbarState,
            onToggleBold,
        onToggleItalic,
        onToggleHeading,
        onCycleListMode,
        onInsertCodeBlock,
        onToggleMore,
        onToggleBlockquote: onToggleBlockquoteLines,
        onInsertHorizontalRule,
        onEditLink: onEditVisualLink,
        onToggleInlineCode,
      },
    },
  }
}
