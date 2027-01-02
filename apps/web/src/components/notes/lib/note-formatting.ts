import type { UiLocale } from '@/i18n/config'
import { STAMP, formatDisplayDate, formatDisplayStamp } from '@/i18n/formats'
import type { Note, NoteDetail } from '@/lib/api/notes'

const LEGACY_UNTITLED_NOTE_SENTINEL = 'Untitled note'

/**
 * The Notes API currently persists its generated empty-title marker as display copy and exposes no
 * title provenance. Keep the compatibility comparison in one place until the API owns a stable
 * title-source signal. An explicit edit in this session wins over the legacy marker.
 */
export function editableTitleFromLegacyNote(
  title: string | null | undefined,
  explicitlyEdited = false
): string {
  if (!title) return ''
  if (!explicitlyEdited && title === LEGACY_UNTITLED_NOTE_SENTINEL) return ''
  return title
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return '-'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

export function previewLine(note: Note): string {
  const text = note.preview_text?.trim()
  return text || 'No preview'
}

/** "30.12."; the year only when it is not the current one. */
export function shortNoteDate(
  value: string,
  locale: UiLocale,
  timeZone: string | undefined,
  now: Date = new Date()
): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const year = (of: Date) => formatDisplayDate(locale, of, 'dense', timeZone).slice(-4)
  return formatDisplayDate(locale, date, year(date) === year(now) ? 'dayMonth' : 'dense', timeZone)
}

/** "Mi, 30.12.2026": the date line under the title of a note on the phone. */
export function noteDayLine(value: string, locale: UiLocale, timeZone: string | undefined): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const weekday = formatDisplayDate(locale, date, 'weekday', timeZone).split(/[,\s]/)[0]!.replace(/\.$/u, '')
  return `${weekday}, ${formatDisplayDate(locale, date, 'dense', timeZone)}`
}

export function noteMetaLine(
  note: Note,
  locale: UiLocale,
  timeZone: string | undefined,
  wordsLabel: (count: number) => string = (count) => `${count} words`
): string {
  const updated = new Date(note.updated_at)
  const day = Number.isNaN(updated.getTime())
    ? note.updated_at
    : formatDisplayDate(locale, updated, 'dayMonth', timeZone)
  return `${day} · v${note.version_count || note.current_version_number || 1} · ${wordsLabel(note.word_count || 0)}`
}

export function sortNotesList(items: Note[]): Note[] {
  return [...items].sort((a, b) => {
    if (a.pinned && !b.pinned) return -1
    if (!a.pinned && b.pinned) return 1
    const aDate = new Date(a.updated_at).getTime()
    const bDate = new Date(b.updated_at).getTime()
    return bDate - aDate
  })
}

export function extractAutoTitle(markdown: string): string {
  const normalizedMarkdown = markdown.replace(/\r\n/g, '\n')
  const lines = normalizedMarkdown.split('\n')
  const hasFirstLineBreak = normalizedMarkdown.includes('\n')

  let firstLine = ''
  for (const raw of lines) {
    const line = raw
      .trim()
      .replace(/^#{1,6}\s+/, '')
      .replace(/^\s*[-*]\s+\[(?: |x|X)\]\s+/, '')
      .replace(/^\s*[-*]\s+/, '')
      .replace(/^\s*\d+\.\s+/, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_~`]/g, '')
      .trim()

    if (!line) continue
    firstLine = line
    break
  }

  if (!firstLine) return ''

  let candidate = ''
  if (hasFirstLineBreak) {
    candidate = firstLine
  } else {
    const dotIndex = firstLine.indexOf('.')
    if (dotIndex > 0) {
      candidate = firstLine.slice(0, dotIndex)
    }
  }

  const normalized = candidate.trim().replace(/\s+/g, ' ')
  if (normalized) {
    return normalized.slice(0, 300)
  }
  return ''
}

export function toNoteSummary(detail: NoteDetail): Note {
  return {
    id: detail.id,
    tenant_id: detail.tenant_id,
    owner_id: detail.owner_id,
    title: detail.title,
    status: detail.status,
    pinned: detail.pinned,
    note_folder_id: detail.note_folder_id,
    current_asset_id: detail.current_asset_id,
    current_asset_version_id: detail.current_asset_version_id,
    current_version_number: detail.current_version_number,
    preview_text: detail.preview_text,
    word_count: detail.word_count,
    created_at: detail.created_at,
    updated_at: detail.updated_at,
    deleted_at: detail.deleted_at,
    link_count: detail.links.length,
    version_count: detail.version_total ?? detail.versions.length,
  }
}
