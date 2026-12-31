'use client'

import { SaraIcon } from '../../icons'
import { PreviewList, PreviewRow, PreviewRowMark } from './PreviewRow'

const COPY = {
  en: { unread: 'Unread', pinned: 'Pinned', heading: 'Sample sender', subject: 'Sample subject', text: 'Sample text that shows how a long preview wraps into two lines and is then cut.', note: 'Sample note', empty: 'No text yet' },
  de: { unread: 'Ungelesen', pinned: 'Angeheftet', heading: 'Beispielabsender', subject: 'Beispielbetreff', text: 'Beispieltext, der zeigt, wie eine lange Vorschau auf zwei Zeilen umbricht und dann gekürzt wird.', note: 'Beispielnotiz', empty: 'Noch kein Text' },
} as const

export function PreviewRowPreview({ locale }: { locale: 'en' | 'de' }) {
  const copy = COPY[locale]
  return (
    <>
    <PreviewList>
      <PreviewRow pressable unread unreadLabel={copy.unread} heading={copy.heading} weekday="Do" date="31.12.2026" subject={copy.subject} preview={copy.text} />
    </PreviewList>
    <PreviewList unreadGutter={false}>
      <PreviewRow pressable strong heading={copy.note} date="30.12." preview={copy.text} meta={<PreviewRowMark tone="attention" label={copy.pinned}><SaraIcon name="action.pin" size="xs" decorative filled /></PreviewRowMark>} />
      <PreviewRow pressable strong last heading={copy.note} date="29.12." preview={copy.empty} />
    </PreviewList>
    </>
  )
}
