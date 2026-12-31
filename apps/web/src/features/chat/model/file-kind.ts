/**
 * What kind of file a row shows: the glyph and its colour, and the word in the meta line. Read from the MIME type
 * first, from the name's extension when the type says nothing. Product names are the same in every language.
 */
import { isAudioUploadMime } from '@sara/contracts'
import type { IconName } from '@/design-system'

export type ChatFileLook = 'pdf' | 'document' | 'spreadsheet' | 'archive' | 'audio'

export interface ChatFileKind {
  look: ChatFileLook
  icon: IconName
  /** A name that needs no translation, or null when `labelKey` carries the word. */
  label: string | null
  labelKey: 'kindAudio' | 'kindImage' | 'kindText' | 'kindFile' | null
}

const named = (look: ChatFileLook, icon: IconName, label: string): ChatFileKind => ({ look, icon, label, labelKey: null })
const worded = (look: ChatFileLook, icon: IconName, labelKey: NonNullable<ChatFileKind['labelKey']>): ChatFileKind => ({
  look, icon, label: null, labelKey,
})

const KINDS: readonly [mime: RegExp, extension: RegExp, kind: ChatFileKind][] = [
  [/^application\/pdf$/, /^pdf$/, named('pdf', 'entity.pdf', 'PDF')],
  [/wordprocessingml|msword/, /^docx?$/, named('document', 'entity.file', 'Word')],
  [/spreadsheetml|ms-excel/, /^xls[xm]?$/, named('spreadsheet', 'entity.table', 'Excel')],
  [/^text\/csv$/, /^csv$/, named('spreadsheet', 'entity.table', 'CSV')],
  [/presentationml|ms-powerpoint/, /^(ppt|pps|pot)x?$/, named('archive', 'navigation.proposals', 'PowerPoint')],
  [/zip/, /^zip$/, named('archive', 'entity.archiveFile', 'ZIP')],
  [/^text\/(x-)?markdown$/, /^md$/, named('archive', 'entity.file', 'Markdown')],
  [/^application\/json$/, /^json$/, named('archive', 'entity.codeFile', 'JSON')],
  [/^image\//, /^(png|jpe?g|webp|gif|heic|heif|avif|tiff?|svg)$/, worded('archive', 'entity.image', 'kindImage')],
  [/^text\/plain$/, /^txt$/, worded('archive', 'entity.file', 'kindText')],
]

export function chatFileKind(file: { mime: string | null; filename: string }): ChatFileKind {
  const mime = file.mime?.toLowerCase().split(';')[0]?.trim() ?? ''
  const extension = /\.([a-z0-9]{1,8})$/i.exec(file.filename)?.[1]?.toLowerCase() ?? ''
  if (isAudioUploadMime(mime)) return worded('audio', 'entity.recording', 'kindAudio')
  // An exact extension wins over plain text: many tools upload CSV and Markdown as `text/plain`.
  const typed = mime && mime !== 'text/plain' ? KINDS.find(([type]) => type.test(mime)) : undefined
  const match = typed ?? KINDS.find(([, ending]) => ending.test(extension)) ?? KINDS.find(([type]) => type.test(mime))
  if (match) return match[2]
  return extension ? named('archive', 'entity.fileOther', extension.toUpperCase()) : worded('archive', 'entity.fileOther', 'kindFile')
}
