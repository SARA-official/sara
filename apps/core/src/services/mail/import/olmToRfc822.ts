import { createHash } from 'node:crypto'
import type { Readable } from 'node:stream'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { buildRfc822, type Address, type BuildRfc822Input } from '../mime/buildRfc822'

// yauzl is kept lazy so non-import Core paths need no ZIP reader initialization.
interface ZipEntry { fileName: string; uncompressedSize: number; crc32: number }
interface ZipFile {
  on(event: string, listener: (...args: any[]) => void): this
  once(event: string, listener: (...args: any[]) => void): this
  removeListener(event: string, listener: (...args: any[]) => void): this
  readEntry(): void
  close(): void
  openReadStream(entry: ZipEntry, callback: (error: Error | null, stream?: Readable) => void): void
}
interface OlmMessageIdentity {
  /** Stable next checkpoint, one-based in the sorted archive message list. */
  cursor: number
  sourcePath: string
  accountAddress: string
  folder: string
  flags: string[]
  /** True only when MIME was rebuilt using preview in place of absent full text. */
  previewOnly: boolean
  /** Export XML body fields are absent; a preserved original MIME can still contain full text. */
  xmlBodyAbsent: boolean
  sourcePreserved: boolean
  attachmentsAbsentInExport: number
  messageId?: string
}
export type OlmArchiveMessage = OlmMessageIdentity & (
  { rfc822: Buffer; error?: never } | { error: string; rfc822?: never }
)
export interface OlmArchive {
  expectedTotal: number
  /** Every repeated file occurrence retained by equal size and CRC32; absent for PST. */
  identicalDuplicateEntries?: { sourcePath: string; size: number; crc32: number }[]
  accountAddresses: string[]
  messages(startCursor?: number): AsyncGenerator<OlmArchiveMessage>
  close(): void
}

const parser = new XMLParser({
  ignoreAttributes: false, attributeNamePrefix: '', removeNSPrefix: true,
  parseTagValue: false, parseAttributeValue: false, trimValues: false,
})
const MAIL_PATH = /(?:^|\/)message_[^/]+\.xml$/i
const ACCOUNT_PATH = /^Accounts\/([^/]+)\/com\.microsoft\.__Messages\/(.*)$/

function list<T>(value: T | T[] | undefined): T[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value]
}
function text(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  if (value && typeof value === 'object') return text((value as Record<string, unknown>)['#text'])
  return ''
}
function field(record: Record<string, unknown>, key: string): string { return text(record[key]) }
function number(value: unknown): number { return Number(text(value).trim().replace(',', '.')) }
function messageId(value: string): string | undefined {
  const id = value.trim().replace(/^<|>$/g, '')
  return id && !/[\s<>]/.test(id) ? `<${id}>` : undefined
}
function addresses(value: unknown): Address[] {
  if (!value || typeof value !== 'object') return []
  const group = value as Record<string, unknown>
  return list(group.emailAddress as Record<string, unknown> | Record<string, unknown>[] | undefined)
    .flatMap(item => {
      const email = field(item, 'OPFContactEmailAddressAddress').trim()
      if (!email || /[\s<>\r\n]/.test(email)) return []
      return [{ email, name: field(item, 'OPFContactEmailAddressName') || null }]
    })
}
function date(value: string): Date | null {
  if (!value.trim()) return null
  // OLM stores UTC timestamps without a zone suffix.
  const normalized = /(?:Z|[+-]\d\d:\d\d)$/i.test(value.trim()) ? value.trim() : `${value.trim()}Z`
  const parsed = new Date(normalized)
  return Number.isFinite(parsed.getTime()) ? parsed : null
}

/** Index only ZIP metadata; message XML and attachment bytes are read one message at a time. */
export async function openOlmArchive(filePath: string): Promise<OlmArchive> {
  const yauzl = require('yauzl') as {
    open(path: string, options: { lazyEntries: boolean; autoClose: boolean },
      callback: (error: Error | null, zip?: ZipFile) => void): void
  }
  const zip = await new Promise<ZipFile>((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: true, autoClose: false }, (error, opened) => {
      if (error || !opened) reject(error || new Error('olm_archive_unavailable'))
      else resolve(opened)
    })
  })
  const entries = new Map<string, ZipEntry>()
  const identicalDuplicateEntries: NonNullable<OlmArchive['identicalDuplicateEntries']> = []
  let zipFailure: Error | null = null
  const onError = (error: Error) => { zipFailure = error }
  zip.on('error', onError)
  try {
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => { cleanup(); reject(error) }
      const ended = () => { cleanup(); resolve() }
      const entry = (item: ZipEntry) => {
        // Directories carry no mail or attachment content and may recur in Outlook exports.
        if (item.fileName.endsWith('/')) { zip.readEntry(); return }
        const first = entries.get(item.fileName)
        if (first) {
          if (first.uncompressedSize !== item.uncompressedSize || first.crc32 !== item.crc32) {
            failed(new Error('olm_duplicate_zip_path_conflict')); return
          }
          identicalDuplicateEntries.push({ sourcePath: item.fileName, size: item.uncompressedSize, crc32: item.crc32 })
          zip.readEntry(); return
        }
        entries.set(item.fileName, item)
        zip.readEntry()
      }
      const cleanup = () => {
        zip.removeListener('entry', entry); zip.removeListener('end', ended); zip.removeListener('error', failed)
      }
      zip.on('entry', entry); zip.once('end', ended); zip.once('error', failed)
      zip.readEntry()
    })
  } catch (error) { zip.close(); throw error }
  const mailEntries = [...entries.values()].filter(entry => MAIL_PATH.test(entry.fileName))
    .sort((left, right) => left.fileName < right.fileName ? -1 : left.fileName > right.fileName ? 1 : 0)
  const accountAddresses = [...new Set(mailEntries.flatMap(entry => {
    const match = ACCOUNT_PATH.exec(entry.fileName)
    return match ? [match[1]!.trim().toLowerCase()] : []
  }))].sort()
  const bytes = async (entry: ZipEntry): Promise<Buffer> => {
    if (zipFailure) throw zipFailure
    const stream = await new Promise<Readable>((resolve, reject) => {
      zip.openReadStream(entry, (error, opened) => {
        if (error || !opened) reject(error || new Error('olm_entry_unavailable'))
        else resolve(opened)
      })
    })
    // yauzl's fd-slicer marks its stream destroyed at EOF without emitting close.
    // Node's async iterator can then wait forever; consume yauzl's data/end API.
    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []
      const cleanup = () => {
        stream.removeListener('data', data)
        stream.removeListener('end', end)
        stream.removeListener('error', error)
        stream.removeListener('close', close)
      }
      const data = (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const end = () => { cleanup(); resolve(Buffer.concat(chunks)) }
      const error = (cause: Error) => { cleanup(); reject(cause) }
      const close = () => { cleanup(); reject(new Error('olm_entry_closed_before_end')) }
      stream.once('error', error)
      stream.once('close', close)
      stream.once('end', end)
      stream.on('data', data)
    })
  }
  return {
    expectedTotal: mailEntries.length,
    identicalDuplicateEntries,
    accountAddresses,
    close: () => zip.close(),
    async *messages(startCursor = 0) {
      if (!Number.isInteger(startCursor) || startCursor < 0 || startCursor > mailEntries.length) {
        throw new Error('olm_cursor_invalid')
      }
      for (let index = startCursor; index < mailEntries.length; index += 1) {
        const entry = mailEntries[index]!
        const match = ACCOUNT_PATH.exec(entry.fileName)
        const identity: OlmMessageIdentity = {
          cursor: index + 1, sourcePath: entry.fileName,
          accountAddress: match?.[1]?.trim().toLowerCase() || '',
          folder: match?.[2]?.split('/').slice(0, -1).join('/') || '',
          flags: [], previewOnly: false, xmlBodyAbsent: false, sourcePreserved: false, attachmentsAbsentInExport: 0,
        }
        try {
          if (!match || !identity.accountAddress || /[\s<>\r\n]/.test(identity.accountAddress)) {
            throw new Error('olm_account_path_invalid')
          }
          const xml = await bytes(entry)
          if (XMLValidator.validate(xml.toString('utf8')) !== true) throw new Error('olm_message_xml_invalid')
          const document = parser.parse(xml.toString('utf8')) as Record<string, any>
          const mail = document.emails?.email as Record<string, unknown> | undefined
          if (!mail || Array.isArray(mail)) throw new Error('olm_message_record_invalid')
          if (number(mail.OPFMessageGetIsRead) > 0) identity.flags.push('\\Seen')
          if (number(mail.OPFMessageCopyGetFlagStatus) > 0) identity.flags.push('\\Flagged')
          const html = field(mail, 'OPFMessageCopyHTMLBody')
          const body = field(mail, 'OPFMessageCopyBody')
          identity.xmlBodyAbsent = !html.trim() && !body.trim()
          const source = field(mail, 'OPFMessageCopySource')
          if (source) {
            identity.sourcePreserved = true
            // No newline, body, encoding or MIME rewrite is permitted for an existing source.
            identity.messageId = messageId(/^Message-ID:\s*([^\r\n]+)/im.exec(source)?.[1] || '')
            yield { ...identity, rfc822: Buffer.from(source, 'utf8') }
            continue
          }
          identity.previewOnly = identity.xmlBodyAbsent
          identity.messageId = messageId(field(mail, 'OPFMessageCopyMessageID')) ||
            `<${createHash('sha256').update(xml).digest('hex')}@archive.sara>`
          const attachments: BuildRfc822Input['attachments'] = []
          const attachmentList = mail.OPFMessageCopyAttachmentList as Record<string, unknown> | undefined
          const sourceAttachments = list(attachmentList?.messageAttachment as Record<string, unknown> | Record<string, unknown>[] | undefined)
          const readAttachment = async (attachment: Record<string, unknown>) => {
            const url = field(attachment, 'OPFAttachmentURL')
            // Declared sizes use locale decimal/exponent notation; ZIP bytes remain the authority.
            const declaredSize = number(attachment.OPFAttachmentContentFileSize)
            if (!Number.isFinite(declaredSize) || declaredSize < 0) throw new Error('olm_attachment_size_invalid')
            const attachmentEntry = entries.get(url) || entries.get(`Accounts/${match[1]}/${url}`)
            if (!url || !attachmentEntry) { identity.attachmentsAbsentInExport += 1; return }
            const contentId = field(attachment, 'OPFAttachmentContentID').trim()
            return {
              filename: field(attachment, 'OPFAttachmentName'),
              mime: field(attachment, 'OPFAttachmentContentType').replace(/[\r\n]/g, '') || 'application/octet-stream',
              bytes: await bytes(attachmentEntry), ...(contentId ? { contentId } : {}),
            }
          }
          for (let offset = 0; offset < sourceAttachments.length; offset += 3) {
            // Preserve MIME part order and wait for all started reads even when one fails.
            const batch = await Promise.allSettled(
              sourceAttachments.slice(offset, offset + 3).map(readAttachment),
            )
            for (const outcome of batch) {
              if (outcome.status === 'rejected') throw outcome.reason
              if (outcome.value) attachments.push(outcome.value)
            }
          }
          const from = addresses(mail.OPFMessageCopyFromAddresses)[0] ||
            addresses(mail.OPFMessageCopySenderAddress)[0] || { email: identity.accountAddress }
          const sentFolder = /^(?:Sent Items|Gesendete Elemente)$/i.test(identity.folder)
          const sent = date(field(mail, 'OPFMessageCopySentTime'))
          const received = date(field(mail, 'OPFMessageCopyReceivedTime'))
          const rfc822 = buildRfc822({
            from, to: addresses(mail.OPFMessageCopyToAddresses), cc: addresses(mail.OPFMessageCopyCCAddresses),
            bcc: addresses(mail.OPFMessageCopyBCCAddresses), replyTo: addresses(mail.OPFMessageCopyReplyToAddresses),
            subject: field(mail, 'OPFMessageCopySubject'),
            bodyHtml: html || null,
            bodyText: identity.previewOnly ? field(mail, 'OPFMessageCopyPreview') : body || null,
            attachments, messageId: identity.messageId,
            inReplyTo: messageId(field(mail, 'OPFMessageCopyInReplyTo')),
            references: field(mail, 'OPFMessageCopyReferences').split(/\s+/).flatMap(value => messageId(value) || []),
            normalizeBody: false, date: sentFolder ? sent || received : received || sent,
            extraHeaders: identity.previewOnly ? { 'X-Sara-Archive-Body': 'preview-only' } : {},
          })
          yield { ...identity, rfc822: Buffer.from(rfc822, 'utf8') }
        } catch (error) {
          // Count every XML mail, including conversion failures; never silently omit a ZIP entry.
          const reason = error instanceof Error && /^olm_[a-z_]+$/.test(error.message)
            ? error.message : 'olm_message_conversion_failed'
          yield { ...identity, error: reason }
        }
      }
    },
  }
}
