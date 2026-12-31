import { useNoteEditorBlockFormatting } from './useNoteEditorBlockFormatting'
import { useNoteEditorKeybindings } from './useNoteEditorKeybindings'
import { useNoteEditorListFormatting } from './useNoteEditorListFormatting'
import { useNoteEditorSelectionFormatting } from './useNoteEditorSelectionFormatting'

type SelectionFormattingOptions = Parameters<typeof useNoteEditorSelectionFormatting>[0]
type ListFormattingOptions = Parameters<typeof useNoteEditorListFormatting>[0]
type KeybindingsOptions = Parameters<typeof useNoteEditorKeybindings>[0]

type UseNotesEditorInteractionsOptions = Pick<
  SelectionFormattingOptions,
  'editorMode' | 'editorRef' | 'visualEditorRef' | 'markdownRef' | 'updateMarkdownValue'
> &
  Pick<
    ListFormattingOptions,
    'runVisualCommand' | 'refreshVisualToolbarState' | 'visualToolbarState'
  > &
  Pick<KeybindingsOptions, 'handleUndo' | 'handleRedo'>

export function useNotesEditorInteractions({
  editorMode,
  editorRef,
  visualEditorRef,
  markdownRef,
  updateMarkdownValue,
  runVisualCommand,
  refreshVisualToolbarState,
  visualToolbarState,
  handleUndo,
  handleRedo,
}: UseNotesEditorInteractionsOptions) {
  const {
    getSelectionRangeInMarkdown,
    transformSelectedLines: transformLines,
    toggleSelectionStyle: toggleStyle,
  } = useNoteEditorSelectionFormatting({
    editorMode,
    editorRef,
    visualEditorRef,
    markdownRef,
    updateMarkdownValue,
  })

  const listFormatting = useNoteEditorListFormatting({
    editorMode,
    visualEditorRef,
    updateMarkdownValue,
    transformSelectedLines: transformLines,
    runVisualCommand,
    refreshVisualToolbarState,
    visualToolbarState,
  })

  const blockFormatting = useNoteEditorBlockFormatting({
    editorMode,
    markdownRef,
    visualEditorRef,
    getSelectionRange: getSelectionRangeInMarkdown,
    updateMarkdownValue,
    runVisualCommand,
    refreshVisualToolbarState,
    toggleSelectionStyle: toggleStyle,
  })

  const keybindings = useNoteEditorKeybindings({
    editorMode,
    handleUndo,
    handleRedo,
    toggleSelectionStyle: toggleStyle,
    transformSelectedLines: transformLines,
    runVisualCommand,
  })

  return {
    ...listFormatting,
    ...blockFormatting,
    ...keybindings,
  }
}
