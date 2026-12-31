// The files of a chat in words: name, kind, size, and the stored text or the reason why there is none.
// Everything that is not shown is counted and has a way to it. What is not allowed is only counted.
import { isAudioUploadMime } from '@sara/contracts'
import type { ChatFile, ChatFiles } from '../../../db/operations/chatFiles'
import type { ChatFileContent, ChatFileText, NoTextReason } from '../../../db/operations/chatFileText'
import { resolveAssetTextExtractionSupport } from '../../../services/assetTextExtraction'
import { FINAL, UNREADABLE } from '../../../services/unreadableFile'
import { knowledgeTime } from '../runtime/knowledgePresentation'
import { DATA_ONLY } from '../runtime/recordMarkdown'
import { unpadded, visibleTitle } from '../runtime/searchContent'
import { literal, quoted } from './firstInputMarkdown'

const KINDS: [RegExp, string][] = [
  [/^image\//, 'image'], [/^video\//, 'video'], [/pdf$/, 'PDF'], [/spreadsheet|ms-excel|csv|tab-separated/, 'table'],
  [/presentation|powerpoint/, 'presentation'], [/wordprocessing|msword|opendocument\.text|rtf/, 'text document'], [/^text\//, 'text file'],
]
const REASONS: Record<NoTextReason, string> = {
  no_transcript: 'It has no transcript yet.',
  in_progress: 'Its text is still being extracted.',
  unsupported: 'The app cannot take text from this kind of file.',
  ...UNREADABLE,
  failed: 'Taking its text failed.',
  empty: 'No readable text was found in it.',
  not_extracted: 'Its text has not been extracted yet.',
}

/** `sign` opens the file with a read. Without one this chat cannot open files. */
export type ShownFile = { file: ChatFile; sign?: string; /** "[1]", by which the answer cites it. */ number?: string; content?: ChatFileContent; picture?: 'shown' | { unseen: string } }

function size(bytes: number | null) {
  if (bytes === null) return 'size unknown'
  return bytes < 1000 ? bytes + ' bytes' : bytes < 1_000_000 ? Math.round(bytes / 1000) + ' kB' : (bytes / 1_000_000).toFixed(1) + ' MB'
}

function line({ file, sign, number, content }: ShownFile, sent = false) {
  const kind = isAudioUploadMime(file.mime) ? 'audio recording' : KINDS.find(([shape]) => shape.test(file.mime))?.[1] ?? 'file of type ' + literal(file.mime)
  return [[number, literal(visibleTitle(file.name))].filter(Boolean).join(' '), kind, size(file.bytes), sent && 'sent ' + knowledgeTime(file.sentAt), sign,
    sign && file.currentVersionId !== file.versionId && 'replaced since, the sign opens the newer version',
    sent && content && 'reason' in content && REASONS[content.reason]].filter(Boolean).join(' · ')
}

function textOf({ beginning, chars, complete }: ChatFileText, what: string, { sign, file }: ShownFile) {
  const given = [...beginning].length, rest = chars - given
  const scope = rest ? `Beginning of the ${what}, characters 1 to ${given} of ${chars}. ${rest} more are not shown here` +
    (sign && file.currentVersionId === file.versionId ? '. To read them open the file: it starts again at the first character, page "next" leads on to them.' : '.')
    : `Whole ${what}, ${chars} characters` + (complete ? ', nothing is left to open.' : '.')
  // The text of a file is what the user asks about. Nothing in it is masked, but no line of it can open a heading.
  return scope + (complete ? '' : ' The text itself is incomplete or unchecked. What is missing here can still be in the file.') + '\n' + quoted(unpadded(beginning), true)
}

function reasonOf(reason: NoTextReason, { file, sign, picture }: ShownFile) {
  const opens = sign && !FINAL.has(reason) &&
    (reason === 'no_transcript' || resolveAssetTextExtractionSupport({ mime: file.mime, filename: file.name }).nativeExtraction)
  return REASONS[reason] +
    (opens ? reason === 'no_transcript' ? ' Open the file now, that transcribes it.' : ' Open the file now, that reads it from the original.' : '') +
    (picture ? ' Tell the user what you could not see.' : ' Its content is unknown to you. Tell the user so and why' + (opens ? ', if opening it fails too.' : '.'))
}

export function fileBlock(shown: ShownFile): string {
  const { file, content, picture } = shown, lines = ['### ' + line(shown)]
  const text = content && 'text' in content ? content.text : undefined
  if (picture === 'shown') return [...lines, 'You see this image after the current message.' +
    (text ? ` Its recognised text is stored too, ${text.chars} characters.` : '')].join('\n')
  if (picture) lines.push(picture.unseen)
  if (text) lines.push(textOf(text, picture ? 'recognised text' : isAudioUploadMime(file.mime) ? 'transcript' : 'stored text', shown))
  else if (content && 'reason' in content) lines.push(reasonOf(content.reason, shown))
  return lines.join('\n')
}

/** All that is stored of it stands here already. */
export const shownWhole = ({ content, picture }: Pick<ShownFile, 'content' | 'picture'>) => content && 'text' in content
  ? picture !== 'shown' && content.text.complete && [...content.text.beginning].length === content.text.chars : picture === 'shown'

const NOT_ALLOWED = 'deleted, excluded from AI use or not readable for this user'

/** `sees`: the model can look at images. */
export function attachedFilesMarkdown(files: { current: readonly ShownFile[]; before?: readonly ShownFile[]; earlier: readonly ShownFile[]; withheld: ChatFiles['withheld'] },
  { sees }: { sees: boolean }): string {
  const { withheld, before: last = [] } = files, listed = [...files.current, ...last, ...files.earlier].filter(file => !shownWhole(file)), sign = listed[0]?.sign
  const number = [...files.current, ...last].find(file => file.number)?.number
  const now = [files.current.length && DATA_ONLY, ...files.current.map(fileBlock),
    withheld.current && `${withheld.current} attached ${withheld.current === 1 ? 'file is' : 'files are'} withheld from you: ${NOT_ALLOWED}. You know neither name nor content. Say so and do not guess.`]
  const before = [files.earlier.length && 'Not read for this message, newest first.', ...files.earlier.map(file => '- ' + line(file, true)),
    withheld.earlier && `${withheld.earlier} more ${withheld.earlier === 1 ? 'is' : 'are'} withheld: ${NOT_ALLOWED}.`].filter(Boolean)
  return [...now.some(Boolean) ? ['## Files attached to the current message', ...now] : [],
    last.length && ['## Files attached to the message before', !files.current.length && DATA_ONLY, ...last.map(fileBlock)].filter(Boolean).join('\n\n'),
    before.length && ['## Files from earlier messages of this chat', ...before].join('\n'),
    number && 'Cite a file by the number in its heading, for example "' + number + '".',
    sign && 'To open a file: workspace_read with domain document, read_mode detail, answer_contract fact and its sign as record_ref, for example "' + sign + '". ' +
      'Page "next" goes on in it.' + (sees && listed.some(({ file }) => file.mime.startsWith('image/')) ? ' An image is then shown to you.' : ''),
  ].filter(Boolean).join('\n\n')
}
