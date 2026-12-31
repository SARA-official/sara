import { useEffect, useRef, type MouseEvent, type TouchEvent } from 'react'
import { useLocale, useTimeZone, useTranslations } from 'next-intl'

import { PreviewList, PreviewRow, PreviewRowMark, SaraIcon } from '@/design-system'
import type { UiLocale } from '@/i18n/config'
import type { Note } from '@/lib/api/notes'
import { shortNoteDate } from './lib/note-formatting'

/** A resting finger trembles: only a move beyond this is a scroll or a swipe (iOS Safari reports every pixel). */
const LONG_PRESS_SLOP_PX = 10

/** Press and hold a row (420 ms) for its actions; a real move cancels it, and the tap that ends it opens nothing. */
export function useLongPress(onLongPress: (note: Note) => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fired = useRef(false)
  const origin = useRef({ x: 0, y: 0 })
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current)
  }
  useEffect(() => cancel, [])
  return {
    start: (note: Note, event: TouchEvent<HTMLElement>) => {
      fired.current = false
      cancel()
      const touch = event.touches[0]
      origin.current = { x: touch?.clientX ?? 0, y: touch?.clientY ?? 0 }
      const row = event.currentTarget
      timer.current = setTimeout(() => {
        fired.current = true
        // Lifting the finger now is no tap: its click would close the sheet that opens. A native
        // listener, because the row can be gone by then (long press in the search drawer).
        const swallow = (end: Event) => end.preventDefault()
        row.addEventListener('touchend', swallow, { once: true })
        row.addEventListener('touchcancel', () => row.removeEventListener('touchend', swallow), { once: true })
        onLongPress(note)
      }, 420)
    },
    move: (event: TouchEvent) => {
      const touch = event.touches[0]
      if (!touch) return
      if (Math.hypot(touch.clientX - origin.current.x, touch.clientY - origin.current.y) > LONG_PRESS_SLOP_PX) cancel()
    },
    cancel,
    /** True once for the click that follows a long press. */
    consumed: () => {
      const was = fired.current
      fired.current = false
      return was
    },
  }
}

type NotesPhoneListProps = {
  notes: Note[]
  onSelect: (note: Note) => void
  onContextMenu: (note: Note, event: MouseEvent<HTMLButtonElement>) => void
  longPress: ReturnType<typeof useLongPress>
}

/** The phone rows of the notes, drawn like the rows of the mail list. No selection mark on a phone. */
export function NotesPhoneList({ notes, onSelect, onContextMenu, longPress }: NotesPhoneListProps) {
  const t = useTranslations('navigation.notes.phone')
  const tEditor = useTranslations('navigation.notes.editor')
  const locale = useLocale() as UiLocale
  const timeZone = useTimeZone()
  return (
    <div className="nc-phone-list">
      <PreviewList unreadGutter={false}>
        {notes.map((note, index) => (
          <PreviewRow
            key={note.id}
            pressable
            strong
            last={index === notes.length - 1}
            onClick={() => onSelect(note)}
            onContextMenu={(event) => onContextMenu(note, event as unknown as MouseEvent<HTMLButtonElement>)}
            onTouchStart={(event) => longPress.start(note, event)}
            onTouchMove={longPress.move}
            onTouchEnd={longPress.cancel}
            onTouchCancel={longPress.cancel}
            heading={note.title || tEditor('untitled')}
            meta={
              note.pinned ? (
                <PreviewRowMark tone="attention" label={t('pinned')}>
                  <SaraIcon name="action.pin" size="sm" decorative filled />
                </PreviewRowMark>
              ) : null
            }
            date={shortNoteDate(note.updated_at, locale, timeZone)}
            preview={note.preview_text?.trim() || t('noText')}
          />
        ))}
      </PreviewList>
    </div>
  )
}
