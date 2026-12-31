import type { RefObject } from 'react'

import { Button, Input, SaraIcon, SegmentedControl, Textarea } from '@/design-system'
import { useTranslations } from 'next-intl'

type EditorMode = 'text' | 'visual'

interface NoteEditorChromeProps {
  isMobileViewport: boolean
  titleInputRef: RefObject<HTMLInputElement | null>
  titleDraft: string
  onTitleChange: (value: string) => void
  onTitleManualChange: (value: boolean) => void
  editorMode: EditorMode
  canUndo: boolean
  onUndo: () => void
  canRedo: boolean
  onRedo: () => void
  onEditorModeChange: (mode: EditorMode) => void
  pinnedDraft: boolean
  onPinnedChange: (pinned: boolean) => void
  showModeControls?: boolean
  /** Phone: the quiet line under the title (date and word count). */
  meta?: string
}

type NoteEditorModeControlsProps = Pick<
  NoteEditorChromeProps,
  'editorMode' | 'onEditorModeChange' | 'pinnedDraft' | 'onPinnedChange'
> & {
  showPin?: boolean
}

export function NoteEditorModeControls({
  editorMode,
  onEditorModeChange,
  pinnedDraft,
  onPinnedChange,
  showPin = true,
}: NoteEditorModeControlsProps) {
  const t = useTranslations('navigation.notes.editor')
  return (
    <div className="nc-editor-mode-controls">
      <SegmentedControl
        size="compact"
        semantics="group"
        label={t('viewMode')}
        value={editorMode}
        onValueChange={(value) => onEditorModeChange(value as EditorMode)}
        options={[
          {
            value: 'visual',
            label: '',
            icon: 'editor.preview',
            ariaLabel: t('previewMode'),
            title: t('previewMode'),
          },
          {
            value: 'text',
            label: '',
            icon: 'editor.source',
            ariaLabel: t('markdownMode'),
            title: t('markdownMode'),
          },
        ]}
      />
      {showPin && <NoteEditorPinButton pinned={pinnedDraft} onPinnedChange={onPinnedChange} />}
    </div>
  )
}

export function NoteEditorPinButton({
  pinned,
  onPinnedChange,
}: {
  pinned: boolean
  onPinnedChange: (pinned: boolean) => void
}) {
  const t = useTranslations('navigation.notes.editor')
  return (
    <Button
      variant="ghost"
      appearance="quiet"
      size="xs"
      iconOnly
      icon="action.pin"
      onClick={() => onPinnedChange(!pinned)}
      aria-label={pinned ? t('unpin') : t('pin')}
      title={pinned ? t('unpin') : t('pin')}
      aria-pressed={pinned}
    />
  )
}

export function NoteEditorChrome({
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
  showModeControls = true,
  meta,
}: NoteEditorChromeProps) {
  const t = useTranslations('navigation.notes.editor')
  void canUndo
  void onUndo
  void canRedo
  void onRedo
  const changeTitle = (value: string) => {
    onTitleChange(value)
    onTitleManualChange(value.trim() !== '')
  }
  if (isMobileViewport) {
    // The title stands here once and in full: it wraps instead of being cut at the edge.
    return (
      <div className="nc-document-chrome" data-phone>
        <label className="nc-document-title">
          <Textarea
            appearance="bare"
            size="xs"
            autoGrow
            rows={1}
            value={titleDraft}
            onChange={(event) => changeTitle(event.target.value.replace(/[\r\n]+/g, ' '))}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              event.currentTarget.blur()
            }}
            placeholder={t('untitled')}
            aria-label={t('untitled')}
          />
        </label>
        {meta ? <p className="nc-document-meta">{meta}</p> : null}
      </div>
    )
  }
  return (
    <div className="nc-document-chrome">
      <span className="nc-document-title-icon">
        <SaraIcon name="entity.file" size="lg" decorative />
      </span>
      {/* The field is bare: this row owns the type of the title, and as a label its full height is the target. */}
      <label className="nc-document-title">
        <Input
          ref={titleInputRef}
          appearance="bare"
          value={titleDraft}
          onChange={(event) => changeTitle(event.target.value)}
          placeholder={t('untitled')}
          aria-label={t('untitled')}
        />
      </label>

      {showModeControls && (
        <NoteEditorModeControls
          editorMode={editorMode}
          onEditorModeChange={onEditorModeChange}
          pinnedDraft={pinnedDraft}
          onPinnedChange={onPinnedChange}
        />
      )}
    </div>
  )
}
