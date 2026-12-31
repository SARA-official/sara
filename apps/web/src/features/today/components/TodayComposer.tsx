'use client'

import { useCallback, useEffect, useState } from 'react'

import { Composer } from '@/features/chat/panes/composer/Composer'
import { requestComposerPalette } from '@/features/chat/panes/composer/composer-palette-request'

/**
 * Today's phone message field is the chat's own composer (decided 15.12.2026: "Canonical Element vom
 * Chat verwenden"), not a look-alike. The conversation lives in the always-on SARA companion, so the
 * field hands over: a tap opens the companion with its field focused and whatever was already here
 * (dictation) carried over; the + door opens the companion with its palette.
 */
export function TodayComposer({
  onHandOver,
  onOpenCompanion,
  onHoldsChange,
}: {
  /** Opens the companion, its field focused, with `text` appended (empty: focus only). */
  onHandOver: (text: string) => void
  onOpenCompanion: () => void
  /** Dictated text stands in the field: the dock keeps it there. */
  onHoldsChange?: (holds: boolean) => void
}) {
  const [value, setValue] = useState('')
  const holds = value.trim() !== ''
  useEffect(() => onHoldsChange?.(holds), [holds, onHoldsChange])

  const handOver = useCallback((text: string) => {
    setValue('')
    onHandOver(text)
  }, [onHandOver])

  return (
    // A closing sheet must not hand focus back here: this field hands every focus on to the
    // companion, so focus returned to it reopened the companion at once (owner iPhone 15.12.2026).
    <div style={{ display: 'contents' }} data-sara-no-return-focus="">
      <Composer
        stage="entry"
        value={value}
        onChange={setValue}
        onInsert={(text) => setValue((current) => current + text)}
        onPasteText={(block) => setValue((current) => current.slice(0, block.start) + block.text + current.slice(block.end))}
        onSubmit={(text) => {
          handOver(text)
          return true
        }}
        onFocusChange={(focused) => {
          if (focused) handOver(value)
        }}
        onOpenPalette={() => {
          requestComposerPalette()
          onOpenCompanion()
        }}
        footerNotice={{ kind: 'empty' }}
        showVocabulary={false}
        hideEmptyFooter
        enginePresetKey={null}
        enginePresetModelCode={null}
        isOffline={false}
      />
    </div>
  )
}
