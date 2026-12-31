import { NoteToolButton } from './NoteToolButton'
import type { VisualToolbarState } from './hooks/useNoteVisualEditor'
import { useTranslations } from 'next-intl'

type MobileFormattingToolbarProps = {
  visible: boolean
  expanded: boolean
  headingToolbarValue: string
  visualToolbarState: VisualToolbarState
  onToggleBold: () => void
  onToggleItalic: () => void
  onToggleHeading: () => void
  onCycleListMode: () => void
  onInsertCodeBlock: () => void
  onToggleMore: () => void
  onToggleBlockquote: () => void
  onInsertHorizontalRule: () => void
  onEditLink: () => void
  onToggleInlineCode: () => void
}

export function MobileFormattingToolbar({
  visible,
  expanded,
  headingToolbarValue,
  visualToolbarState,
  onToggleBold,
  onToggleItalic,
  onToggleHeading,
  onCycleListMode,
  onInsertCodeBlock,
  onToggleMore,
  onToggleBlockquote,
  onInsertHorizontalRule,
  onEditLink,
  onToggleInlineCode,
}: MobileFormattingToolbarProps) {
  const t = useTranslations('navigation.notes.editor.format')
  if (!visible) return null

  const listActive =
    visualToolbarState.list || visualToolbarState.orderedList || visualToolbarState.taskList

  return (
    <div className="nc-phone-tools">
      <div className="nc-phone-tool-row">
        <NoteToolButton
          size="md"
          icon="editor.bold"
          label={t('bold')}
          active={visualToolbarState.bold}
          onClick={onToggleBold}
        />
        <NoteToolButton
          size="md"
          icon="editor.italic"
          label={t('italic')}
          active={visualToolbarState.italic}
          onClick={onToggleItalic}
        />
        <NoteToolButton
          size="md"
          icon="editor.heading"
          label={t('heading')}
          active={headingToolbarValue !== 'p'}
          onClick={onToggleHeading}
        />
        <NoteToolButton
          size="md"
          icon="editor.bulletList"
          label={t('listMode')}
          active={listActive}
          onClick={onCycleListMode}
        />
        <NoteToolButton
          size="md"
          icon="editor.codeBlock"
          label={t('codeBlock')}
          onClick={onInsertCodeBlock}
        />
        <NoteToolButton
          size="md"
          icon="action.more"
          label={t('moreFormatting')}
          active={expanded}
          onClick={onToggleMore}
        />
      </div>
      {expanded && (
        <div className="nc-phone-tool-row">
          <NoteToolButton
            size="md"
            icon="editor.blockquote"
            label={t('quote')}
            active={visualToolbarState.blockquote}
            onClick={onToggleBlockquote}
          />
          <NoteToolButton
            size="md"
            icon="editor.horizontalRule"
            label={t('divider')}
            onClick={onInsertHorizontalRule}
          />
          <NoteToolButton
            size="md"
            icon="editor.link"
            label={t('link')}
            active={visualToolbarState.link}
            onClick={onEditLink}
          />
          <NoteToolButton
            size="md"
            icon="editor.source"
            label={t('inlineCode')}
            active={visualToolbarState.inlineCode}
            onClick={onToggleInlineCode}
          />
        </div>
      )}
    </div>
  )
}
