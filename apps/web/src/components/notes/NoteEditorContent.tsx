import type { ComponentProps } from 'react'
import { Button } from '@/design-system'

import { NoteEditorChrome, NoteEditorModeControls, NoteEditorPinButton } from './NoteEditorChrome'
import { NoteFormattingToolbar } from './NoteFormattingToolbar'
import { NoteTextCanvas } from './NoteTextCanvas'
import { NoteVisualCanvas } from './NoteVisualCanvas'
import { MobileFormattingToolbar } from './MobileFormattingToolbar'
import { useTranslations } from 'next-intl'

type NoteEditorContentProps = {
  editorMode: 'text' | 'visual'
  isMobileViewport: boolean
  resolveStatusMessage: string | null
  chromeProps: ComponentProps<typeof NoteEditorChrome>
  toolbarProps: ComponentProps<typeof NoteFormattingToolbar>
  textCanvasProps: ComponentProps<typeof NoteTextCanvas>
  visualCanvasProps: ComponentProps<typeof NoteVisualCanvas>
  mobileToolbarProps: ComponentProps<typeof MobileFormattingToolbar>
  showContext: boolean
  onToggleInspector: () => void
  catalogCollapsed: boolean
  notesCount: number
  onToggleCatalog: () => void
}

export function NoteEditorContent({
  editorMode,
  isMobileViewport,
  resolveStatusMessage,
  chromeProps,
  toolbarProps,
  textCanvasProps,
  visualCanvasProps,
  mobileToolbarProps,
  showContext,
  onToggleInspector,
  catalogCollapsed,
  notesCount,
  onToggleCatalog,
}: NoteEditorContentProps) {
  const t = useTranslations('navigation.notes.editor')
  return (
    <div className="nc-editor-frame" data-phone={isMobileViewport || undefined}>
      {!isMobileViewport && (
        <div className="nc-editor-header">
          <div className="nc-editor-header-left">
            {catalogCollapsed && (
              <Button
                variant="neutral"
                appearance="toolbar"
                leadingIcon="action.openLeftPanel"
                onClick={onToggleCatalog}
                aria-label={t('openNotes')}
                title={t('openNotes')}
              >
                {t('notesCount', { count: notesCount })}
              </Button>
            )}
            <NoteEditorPinButton
              pinned={chromeProps.pinnedDraft}
              onPinnedChange={chromeProps.onPinnedChange}
            />
          </div>
          <div className="nc-editor-toolbar-slot">
            <NoteFormattingToolbar {...toolbarProps} />
          </div>
          <div className="nc-editor-mode-controls-position">
            <NoteEditorModeControls
              editorMode={chromeProps.editorMode}
              onEditorModeChange={chromeProps.onEditorModeChange}
              pinnedDraft={chromeProps.pinnedDraft}
              onPinnedChange={chromeProps.onPinnedChange}
              showPin={false}
            />
            {!showContext && (
              <Button
                variant="ghost"
                appearance="toolbar"
                iconOnly
                icon="action.peek"
                onClick={onToggleInspector}
                aria-label={t('showSidebar')}
                title={t('showSidebar')}
              />
            )}
          </div>
        </div>
      )}
      <div className="nc-document">
        <NoteEditorChrome {...chromeProps} showModeControls={false} />
        {editorMode === 'text' ? (
          <NoteTextCanvas {...textCanvasProps} />
        ) : (
          <NoteVisualCanvas {...visualCanvasProps} />
        )}
      </div>
      {resolveStatusMessage && <div className="nc-save-status">{resolveStatusMessage}</div>}
      <MobileFormattingToolbar {...mobileToolbarProps} />
    </div>
  )
}
