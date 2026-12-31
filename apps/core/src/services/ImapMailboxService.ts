import { ImapFlow } from 'imapflow'
import type {
  FetchMessageObject,
  ListResponse,
  MailboxObject,
  MessageAddressObject,
  MessageStructureObject,
  SearchObject,
} from 'imapflow'
import { simpleParser } from 'mailparser'
import { planMailServerConnection } from './mailServerConnectGuard'
import { IMAP_FETCH_BATCH_SIZE, planImapFetchBatches } from './imapFetchBatches'
import type { EmailAddress, ParsedMail } from 'mailparser'
import type { IntegrationAccountRecord } from './IntegrationAccountService'
import type { ImapSyncPhaseTimings } from './ImapSyncPhaseTimings'

export type ImapFolderRole = 'inbox' | 'sent' | 'trash' | 'junk' | 'drafts' | 'archive' | 'other'
export type ImapFolderMode = 'default' | 'selected' | 'all'

export interface ImapConnectionConfig {
  host: string
  port: number
  secure: boolean
  username: string
  password: string
}

export interface ImapFolderDescriptor {
  source_id: string
  path: string
  name: string
  delimiter: string | null
  selectable: boolean
  special_use: string | null
  role: ImapFolderRole
  role_source: 'provider' | 'name' | null
  messages: number | null
  uid_next: number | null
  uid_validity: string | null
  flags: string[]
}

export interface ImapFolderSelection {
  folderMode: ImapFolderMode
  selectedFolderSourceIds: string[]
  includeSent: boolean
  /** Mirror provider drafts independently of correspondence folder selection. */
  mirrorDrafts?: boolean
  includeExcludedFolderRoles?: Array<'trash' | 'junk' | 'drafts'>
}

export interface ImapNormalizedMessage {
  /** Transient source bytes, removed by the sync caller before JSON persistence. */
  rfc822?: Buffer
  folder: string
  uid: number
  uidvalidity: string
  modseq: string | null
  subject: string
  from: { name: string | null; email: string | null } | null
  to: Array<{ name: string | null; email: string | null }>
  cc: Array<{ name: string | null; email: string | null }>
  bcc: Array<{ name: string | null; email: string | null }>
  reply_to: Array<{ name: string | null; email: string | null }>
  sent_at: string | null
  received_at: string | null
  message_id_header: string | null
  in_reply_to: string | null
  references: string[]
  thread_key: string | null
  snippet: string | null
  body_text: string | null
  body_html: string | null
  flags: Record<string, unknown>
  headers: Record<string, string | string[]>
  attachments: Array<{
    filename: string | null
    mime_type: string | null
    size_bytes: number | null
    is_inline: boolean
    content_id: string | null
    part_id: string | null
    provider_attachment_id: string | null
  }>
  raw: Record<string, unknown>
}

export interface ImapPreviewFolderCount {
  folder: ImapFolderDescriptor
  count: number
  attachment_count?: number
  downloadable_attachment_count?: number
  oversized_attachment_count?: number
  unknown_size_attachment_count?: number
  downloadable_size_bytes?: number
}

export interface ImapPreviewResult {
  success: boolean
  dry_run: true
  folders: ImapPreviewFolderCount[]
  total: number
  attachments?: {
    total: number
    downloadable: number
    oversized: number
    unknown_size: number
    downloadable_size_bytes: number
  }
}

export interface ImapFolderCursor {
  uidvalidity: string | null
  lastUid: number | null
  lastModseq?: string
  resetSince?: Date
}

export type ImapInvitationLocator = {
  source: string; folder: string; uid: number; validity: string; messageId: string | null; previousState?: string | null
}
export type ImapInvitationInventory = {
  uidvalidity: string; highWaterUid: number; modseq: string | null
  changes: { locator: ImapInvitationLocator; state: 'present'|'missing'|'deleted'|'generation_changed' }[]
}

function generation(mailbox: MailboxObject | false) {
  const value = mailbox && mailbox.uidValidity
  if (!value || !/^[1-9]\d*$/.test(String(value))) throw new Error('IMAP UIDVALIDITY unavailable')
  return String(value)
}

export interface ImapFolderSnapshot {
  folder: ImapFolderDescriptor
  uidvalidity: string
  uidNext: number
  lastUid: number
}

function toFlagArray(flags: Set<string> | string[] | undefined | null): string[] {
  if (!flags) return []
  return Array.from(flags).map((flag) => String(flag))
}

function lowerName(value: string): string {
  return value.trim().toLowerCase()
}

function normalizeMessageId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().replace(/^<|>$/g, '').toLowerCase()
  return trimmed || null
}

function roleForSpecialUse(value: string): ImapFolderRole | null {
  const special = lowerName(value).replace(/^\\/, '')
  if (special === 'sent') return 'sent'
  if (special === 'trash') return 'trash'
  if (special === 'junk') return 'junk'
  if (special === 'drafts') return 'drafts'
  if (special === 'archive' || special === 'all') return 'archive'
  if (special === 'inbox') return 'inbox'
  return null
}

function roleForName(name: string): ImapFolderRole {
  const value = lowerName(name)
  if (value === 'inbox') return 'inbox'
  if (['sent', 'sent items', 'sent messages', 'gesendet', 'gesendete elemente', 'gesendete objekte'].includes(value)) return 'sent'
  if (['trash', 'deleted items', 'deleted messages', 'papierkorb', 'gelöschte elemente', 'gelöschte objekte'].includes(value)) return 'trash'
  if (['junk', 'junk-e-mail', 'junk e-mail', 'spam'].includes(value)) return 'junk'
  if (['drafts', 'entwürfe', 'entwurfe'].includes(value)) return 'drafts'
  return 'other'
}

/** Resolve the whole LIST, including non-selectable ancestors; cached roles are never authority. */
export function resolveFolderRoles(folders: ImapFolderDescriptor[]): ImapFolderDescriptor[] {
  const byPath = new Map(folders.map(folder => [folder.path, folder]))
  const providerRole = (folder: ImapFolderDescriptor) =>
    roleForSpecialUse(folder.special_use || '') || folder.flags.map(roleForSpecialUse).find(Boolean)
  return folders.map<ImapFolderDescriptor>(folder => {
    const advertised = providerRole(folder)
    if (advertised) return { ...folder, role: advertised, role_source: 'provider' }
    const parts = folder.delimiter ? folder.path.split(folder.delimiter) : [folder.path]
    const blocked = parts.slice(0, -1).some((part, index) => {
      if (index === 0 && lowerName(part) === 'inbox') return false
      const ancestor = byPath.get(parts.slice(0, index + 1).join(folder.delimiter || ''))
      const role = (ancestor && providerRole(ancestor)) || roleForName(part)
      return role === 'trash' || role === 'junk'
    })
    const role = blocked ? 'other' : roleForName(parts[parts.length - 1])
    return { ...folder, role, role_source: role === 'other' ? null : 'name' }
  })
}

function mapAddress(address?: MessageAddressObject | null) {
  if (!address) return null
  return {
    name: address.name || null,
    email: address.address || null,
  }
}

function mapAddressList(addresses?: MessageAddressObject[] | null) {
  return (addresses || []).map(mapAddress).filter(Boolean) as Array<{
    name: string | null
    email: string | null
  }>
}

function headersToRecord(headers: ParsedMail['headers']): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  headers.forEach((value, key) => {
    if (Array.isArray(value)) {
      out[key] = value.map((item) => String(item))
      return
    }
    out[key] = String(value)
  })
  return out
}

function collectAttachmentParts(
  node: MessageStructureObject | undefined,
  out: Array<{
    part_id: string | null
    filename: string | null
    mime_type: string | null
    size_bytes: number | null
    is_inline: boolean
    content_id: string | null
  }> = []
) {
  if (!node) return out
  const disposition = lowerName(node.disposition || '')
  const filename = node.dispositionParameters?.filename || node.parameters?.name || null
  const isAttachment = Boolean(filename) || disposition === 'attachment' || disposition === 'inline' ||
    ['text/calendar', 'application/ics'].includes(lowerName(node.type || ''))
  if (isAttachment) {
    out.push({
      part_id: node.part || null,
      filename,
      mime_type: node.type || null,
      size_bytes: typeof node.size === 'number' ? node.size : null,
      is_inline: disposition === 'inline',
      content_id: node.id || null,
    })
  }
  for (const child of node.childNodes || []) collectAttachmentParts(child, out)
  return out
}

function dateToIso(value: unknown): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/** Pure parsed-mail mapping shared by live IMAP and archive ingestion. */
export function normalizeParsedRfc822Message(
  folder: ImapFolderDescriptor,
  mailbox: Pick<MailboxObject, 'uidValidity'>,
  message: FetchMessageObject,
  parsed: ParsedMail | null,
  attachmentParts?: ImapNormalizedMessage['attachments'],
): ImapNormalizedMessage {
  const envelope = message.envelope || {}
  const from = mapAddressList(envelope.from || [])[0] || null
  const parsedFrom = parsed?.from?.value?.[0]
  const messageId =
    normalizeMessageId(parsed?.messageId) || normalizeMessageId(envelope.messageId) || null
  const references = Array.isArray(parsed?.references)
    ? parsed.references.map(String)
    : typeof parsed?.references === 'string'
      ? [parsed.references]
      : []
  const attachments = attachmentParts ?? collectAttachmentParts(message.bodyStructure).map((attachment, index) => ({
    ...attachment,
    provider_attachment_id: attachment.part_id || `${message.uid}-${index + 1}`,
  }))

  return {
    rfc822: message.source,
    folder: folder.path,
    uid: message.uid,
    uidvalidity: generation(mailbox as MailboxObject),
    modseq: message.modseq == null ? null : String(message.modseq),
    subject: parsed?.subject || envelope.subject || '(no subject)',
    from:
      from ||
      (parsedFrom ? { name: parsedFrom.name || null, email: parsedFrom.address || null } : null),
    to: mapAddressList(envelope.to).length
      ? mapAddressList(envelope.to)
      : (parsed?.to?.value || []).map((item: EmailAddress) => ({
          name: item.name || null,
          email: item.address || null,
        })),
    cc: mapAddressList(envelope.cc),
    bcc: mapAddressList(envelope.bcc),
    reply_to: mapAddressList(envelope.replyTo),
    sent_at: dateToIso(parsed?.date || envelope.date || null),
    received_at: dateToIso(message.internalDate),
    message_id_header: messageId ? `<${messageId}>` : null,
    in_reply_to: parsed?.inReplyTo || envelope.inReplyTo || null,
    references,
    thread_key: message.threadId || messageId,
    snippet: parsed?.text ? parsed.text.replace(/\s+/g, ' ').trim().slice(0, 500) : null,
    body_text: parsed?.text || null,
    body_html: typeof parsed?.html === 'string' ? parsed.html : null,
    flags: {
      seen: Boolean(message.flags?.has('\\Seen')),
      flagged: Boolean(message.flags?.has('\\Flagged')),
      answered: Boolean(message.flags?.has('\\Answered')),
      forwarded: Boolean(message.flags?.has('$Forwarded')),
      deleted: Boolean(message.flags?.has('\\Deleted')),
      draft: Boolean(message.flags?.has('\\Draft')),
      raw: toFlagArray(message.flags),
    },
    headers: parsed ? headersToRecord(parsed.headers) : {},
    attachments,
    raw: {
      seq: message.seq,
      uid: message.uid,
      folder: folder.path,
      flags: toFlagArray(message.flags),
      envelope,
      internal_date: dateToIso(message.internalDate),
      thread_id: message.threadId || null,
      size: message.size || null,
    },
  }
}

export class ImapMailboxService {
  async createClient(config: ImapConnectionConfig): Promise<ImapFlow> {
    const plan = await planMailServerConnection({ protocol: 'imap', ...config })
    const client = new ImapFlow({
      host: plan.host,
      port: plan.port,
      servername: plan.servername,
      secure: plan.secure,
      doSTARTTLS: plan.requireStartTls ? true : undefined,
      tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
      auth: {
        user: config.username,
        pass: config.password,
      },
      clientInfo: { name: 'SARA' },
      qresync: true,
      logger: false,
      connectionTimeout: 30_000,
      greetingTimeout: 20_000,
      socketTimeout: 120_000,
    })
    client.on('error', (error) => {
      console.warn('[ImapMailboxService] IMAP connection error', {
        authenticationFailed: (error as any)?.authenticationFailed === true,
      })
    })
    return client
  }

  async validateAndDiscover(config: ImapConnectionConfig): Promise<ImapFolderDescriptor[]> {
    const client = await this.createClient(config)
    try {
      await client.connect()
      return await this.listFolders(client)
    } finally {
      await this.safeLogout(client)
    }
  }

  async discoverAccountFolders(input: {
    account: IntegrationAccountRecord
    password: string
    metadata: Record<string, any>
  }): Promise<ImapFolderDescriptor[]> {
    return this.validateAndDiscover({
      host: String(input.metadata.host || ''),
      port: Number(input.metadata.port || 993),
      secure: input.metadata.secure !== false,
      username: String(input.metadata.username || input.account.account_email || ''),
      password: input.password,
    })
  }

  async listFolders(client: ImapFlow): Promise<ImapFolderDescriptor[]> {
    const folders = await client.list({
      statusQuery: { messages: true, uidNext: true, uidValidity: true },
    })
    return resolveFolderRoles(folders.map((folder) => this.mapFolder(folder)))
  }

  selectFolders(
    folders: ImapFolderDescriptor[],
    selection: ImapFolderSelection
  ): ImapFolderDescriptor[] {
    const selectable = resolveFolderRoles(folders).filter((folder) => folder.selectable)
    if (selection.folderMode === 'selected') {
      const selected = new Set(selection.selectedFolderSourceIds)
      return selectable.filter((folder) => selected.has(folder.source_id)
        || (selection.mirrorDrafts && folder.role === 'drafts'))
        .sort((a,b) => (a.role === 'sent' ? 0 : a.role === 'drafts' ? 1 : 2)
          - (b.role === 'sent' ? 0 : b.role === 'drafts' ? 1 : 2))
    }
    if (selection.folderMode === 'all') {
      const includedExcludedRoles = new Set(selection.includeExcludedFolderRoles || [])
      if (selection.mirrorDrafts) includedExcludedRoles.add('drafts')
      return selectable.filter(
        (folder) =>
          !['trash', 'drafts'].includes(folder.role) ||
          includedExcludedRoles.has(folder.role as 'trash' | 'junk' | 'drafts')
      ).sort((a,b) => (a.role === 'sent' ? 0 : a.role === 'drafts' ? 1 : a.role === 'junk' ? 3 : 2)
          - (b.role === 'sent' ? 0 : b.role === 'drafts' ? 1 : b.role === 'junk' ? 3 : 2))
    }

    const inbox = selectable.filter((folder) => folder.role === 'inbox')
    const sent = selection.includeSent
      ? selectable.filter((folder) => folder.role === 'sent')
      : []
    const drafts = selection.mirrorDrafts ? selectable.filter((folder) => folder.role === 'drafts') : []
    const junk = selectable.filter((folder) => folder.role === 'junk')
    // A Sent item read in this run is stronger evidence than a Draft copy sharing its RFC ID.
    const selected = [...sent, ...drafts, ...inbox]
    const fallback = selectable.filter(
      (folder) =>
        !['trash', 'junk', 'drafts'].includes(folder.role) &&
        (selection.includeSent || folder.role !== 'sent')
    )
    return [...(selected.length > 0 ? selected : fallback.slice(0, 1)), ...junk]
  }

  async previewCounts(input: {
    account: IntegrationAccountRecord
    password: string
    metadata: Record<string, any>
    folders: ImapFolderDescriptor[]
    since: Date | null
    rangeMode?: 'months' | 'all' | 'future'
    resumeMode?: 'continue' | 'restart'
    cursorByFolder?: Map<string, ImapFolderCursor>
    includeAttachmentSummary?: boolean
    maxAttachmentBytes?: number | null
    maxResults?: number
  }): Promise<ImapPreviewResult> {
    if (input.rangeMode === 'future') {
      return {
        success: true,
        dry_run: true,
        folders: input.folders.map((folder) => ({ folder, count: 0 })),
        total: 0,
        ...(input.includeAttachmentSummary
          ? {
              attachments: {
                total: 0,
                downloadable: 0,
                oversized: 0,
                unknown_size: 0,
                downloadable_size_bytes: 0,
              },
            }
          : {}),
      }
    }

    const client = await this.createClient({
      host: String(input.metadata.host || ''),
      port: Number(input.metadata.port || 993),
      secure: input.metadata.secure !== false,
      username: String(input.metadata.username || input.account.account_email || ''),
      password: input.password,
    })
    const folders: ImapPreviewFolderCount[] = []
    let emitted = 0
    try {
      await client.connect()
      for (const folder of input.folders) {
        const lock = await client.getMailboxLock(folder.path, { readOnly: true })
        try {
          const mailbox = client.mailbox
          const actualUidValidity = generation(mailbox)
          const cursor = input.cursorByFolder?.get(folder.path)
          const canResume =
            folder.role !== 'drafts' && input.resumeMode === 'continue' &&
            cursor?.lastUid != null &&
            cursor.uidvalidity === actualUidValidity
          const search: SearchObject = folder.role === 'drafts' ? { all: true } : canResume
            ? { uid: `${Number(cursor.lastUid) + 1}:*` }
            : input.since
              ? { since: input.since }
              : { all: true }
          const matchedUids = await client.search(search, { uid: true })
          if (!Array.isArray(matchedUids)) throw new Error('IMAP UID search incomplete')
          const uidList = canResume ? matchedUids.filter((uid) => uid > Number(cursor!.lastUid)) : matchedUids
          const remaining =
            input.maxResults && input.maxResults > 0
              ? Math.max(0, input.maxResults - emitted)
              : uidList.length
          const countedUids = uidList.slice(0, remaining || 0)
          emitted += countedUids.length
          const folderCount: ImapPreviewFolderCount = { folder, count: uidList.length }
          if (input.includeAttachmentSummary && countedUids.length > 0) {
            let attachmentCount = 0
            let downloadable = 0
            let oversized = 0
            let unknownSize = 0
            let downloadableSizeBytes = 0
            for (const batch of planImapFetchBatches(countedUids, { batchSize: IMAP_FETCH_BATCH_SIZE })) {
              for await (const message of client.fetch(
                batch.set,
                { uid: true, bodyStructure: true },
                { uid: true }
              )) {
                for (const attachment of collectAttachmentParts(message.bodyStructure)) {
                  attachmentCount += 1
                  if (attachment.size_bytes == null) {
                    unknownSize += 1
                    downloadable += 1
                    continue
                  }
                  if (input.maxAttachmentBytes && attachment.size_bytes > input.maxAttachmentBytes) {
                    oversized += 1
                    continue
                  }
                  downloadable += 1
                  downloadableSizeBytes += attachment.size_bytes
                }
              }
            }
            folderCount.attachment_count = attachmentCount
            folderCount.downloadable_attachment_count = downloadable
            folderCount.oversized_attachment_count = oversized
            folderCount.unknown_size_attachment_count = unknownSize
            folderCount.downloadable_size_bytes = downloadableSizeBytes
          }
          folders.push(folderCount)
        } finally {
          lock.release()
        }
        if (input.maxResults && input.maxResults > 0 && emitted >= input.maxResults) {
          continue
        }
      }
    } finally {
      await this.safeLogout(client)
    }

    const attachmentTotals = input.includeAttachmentSummary
      ? folders.reduce(
          (sum, item) => ({
            total: sum.total + Number(item.attachment_count || 0),
            downloadable: sum.downloadable + Number(item.downloadable_attachment_count || 0),
            oversized: sum.oversized + Number(item.oversized_attachment_count || 0),
            unknown_size: sum.unknown_size + Number(item.unknown_size_attachment_count || 0),
            downloadable_size_bytes:
              sum.downloadable_size_bytes + Number(item.downloadable_size_bytes || 0),
          }),
          {
            total: 0,
            downloadable: 0,
            oversized: 0,
            unknown_size: 0,
            downloadable_size_bytes: 0,
          }
        )
      : undefined

    return {
      success: true,
      dry_run: true,
      folders,
      total: folders.reduce((sum, item) => sum + item.count, 0),
      ...(attachmentTotals ? { attachments: attachmentTotals } : {}),
    }
  }

  async downloadMessageSource(input: {
    account: IntegrationAccountRecord
    password: string
    metadata: Record<string, any>
    folderPath: string
    uid: number
    uidvalidity: string
  }): Promise<Buffer | null> {
    const client = await this.createClient({
      host: String(input.metadata.host || ''),
      port: Number(input.metadata.port || 993),
      secure: input.metadata.secure !== false,
      username: String(input.metadata.username || input.account.account_email || ''),
      password: input.password,
    })
    try {
      await client.connect()
      let lock
      try {
        lock = await client.getMailboxLock(input.folderPath, { readOnly: true })
      } catch (error) {
        if ((error as { mailboxMissing?: boolean }).mailboxMissing === true) return null
        throw error
      }
      try {
        const mailbox = client.mailbox
        if (!mailbox || mailbox.uidValidity == null) throw new Error('IMAP UIDVALIDITY unavailable')
        // A UID belongs to this mailbox generation only; never scan a replacement message.
        if (String(mailbox.uidValidity) !== input.uidvalidity) return null

        const message = await client.fetchOne(String(input.uid), { uid: true, source: true, flags:true }, { uid: true })
        if (!message || message.uid !== input.uid || message.flags?.has('\\Deleted')) return null
        if (!message.source?.length) throw new Error('IMAP message source payload missing')
        return message.source
      } finally {
        lock.release()
      }
    } finally {
      await this.safeLogout(client)
    }
  }

  async downloadAttachmentPart(input: {
    account: IntegrationAccountRecord
    password: string
    metadata: Record<string, any>
    folderPath: string
    uid: number
    uidvalidity?: string | null
    partId: string
    maxBytes?: number | null
  }): Promise<{ bytes: Buffer; mime: string | null; filename: string | null }> {
    const client = await this.createClient({
      host: String(input.metadata.host || ''),
      port: Number(input.metadata.port || 993),
      secure: input.metadata.secure !== false,
      username: String(input.metadata.username || input.account.account_email || ''),
      password: input.password,
    })
    try {
      await client.connect()
      const mailbox = await client.mailboxOpen(input.folderPath, { readOnly: true })
      const actualUidValidity = mailbox.uidValidity == null ? null : String(mailbox.uidValidity)
      if (
        input.uidvalidity && String(input.uidvalidity) !== actualUidValidity
      ) {
        throw new Error(
          `IMAP UIDVALIDITY changed for ${input.folderPath}; attachment must be reimported`
        )
      }

      const download = await client.download(String(input.uid), input.partId, { uid: true })
      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of download.content) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buffer.length
        if (input.maxBytes && total > input.maxBytes) {
          download.content.destroy()
          throw new Error(`IMAP attachment exceeds configured limit of ${input.maxBytes} bytes`)
        }
        chunks.push(buffer)
      }

      return {
        bytes: Buffer.concat(chunks),
        mime: download.meta.contentType || null,
        filename: download.meta.filename || null,
      }
    } finally {
      await this.safeLogout(client)
    }
  }

  async snapshotFolderCursors(input: {
    account: IntegrationAccountRecord
    password: string
    metadata: Record<string, any>
    folders: ImapFolderDescriptor[]
  }): Promise<ImapFolderSnapshot[]> {
    const client = await this.createClient({
      host: String(input.metadata.host || ''),
      port: Number(input.metadata.port || 993),
      secure: input.metadata.secure !== false,
      username: String(input.metadata.username || input.account.account_email || ''),
      password: input.password,
    })
    const snapshots: ImapFolderSnapshot[] = []
    try {
      await client.connect()
      for (const folder of input.folders) {
        const mailbox = await client.mailboxOpen(folder.path, { readOnly: true })
        const uidNext = Number(mailbox.uidNext)
        if (!Number.isSafeInteger(uidNext) || uidNext < 1) throw new Error('IMAP UIDNEXT unavailable')
        snapshots.push({
          folder,
          uidvalidity: generation(mailbox as MailboxObject),
          uidNext,
          lastUid: Math.max(0, uidNext - 1),
        })
      }
    } finally {
      await this.safeLogout(client)
    }
    return snapshots
  }

  async *fetchMessages(input: {
    account: IntegrationAccountRecord
    password: string
    metadata: Record<string, any>
    folders: ImapFolderDescriptor[]
    since: Date | null
    rangeMode?: 'months' | 'all' | 'future'
    maxResults?: number
    cursorByFolder?: Map<string, ImapFolderCursor>
    resumeMode?: 'continue' | 'restart'
    timings?: ImapSyncPhaseTimings
    onFolderStart?: (folder: ImapFolderDescriptor) => void
    onFolderOpen?: (evidence: { move: boolean; permanentKeywords?: boolean }) => void
    invitationSources?: () => Promise<ImapInvitationLocator[]>
    onFolderComplete?: (folder: ImapFolderDescriptor, fetched: number, inventory: ImapInvitationInventory) => void
    onFetchPageEnd?: () => Promise<void>
  }): AsyncGenerator<ImapNormalizedMessage> {
    const wait = <T>(work: () => T | PromiseLike<T>) => input.timings ? input.timings.measure('waits', work) : work()
    const client = await wait(() => this.createClient({
      host: String(input.metadata.host || ''),
      port: Number(input.metadata.port || 993),
      secure: input.metadata.secure !== false,
      username: String(input.metadata.username || input.account.account_email || ''),
      password: input.password,
    }))
    let emitted = 0
    try {
      await wait(() => client.connect())
      const invitations = await input.invitationSources?.() ?? []
      for (const folder of input.folders) {
        if (input.maxResults && emitted >= input.maxResults) break
        input.onFolderStart?.(folder)
        let folderEmitted = 0
        const cursor = input.cursorByFolder?.get(folder.path)
        const prior = invitations.filter(row => row.folder === folder.path)
        const vanished = new Set<number>()
        const expunged = (event: {path:string;uid?:number;vanished:boolean}) => {
          if (event.path === folder.path && event.vanished && event.uid) vanished.add(event.uid)
        }
        const resync = prior.length && cursor?.lastModseq && cursor.uidvalidity && client.enabled?.has('QRESYNC')
          ? { changedSince: BigInt(cursor.lastModseq), uidValidity: BigInt(cursor.uidvalidity) } : {}
        if ('changedSince' in resync) client.on('expunge',expunged)
        const mailbox = await wait(() => client.mailboxOpen(folder.path, { readOnly:true, ...resync }))
        const validity = generation(mailbox)
        const upper = Number(mailbox.uidNext)
        if (!Number.isSafeInteger(upper) || upper < 1) throw new Error('IMAP UIDNEXT unavailable')
        const sequence = !mailbox.noModseq && client.enabled?.has('CONDSTORE') && mailbox.highestModseq
          ? mailbox.highestModseq : null
        const previous = cursor?.lastModseq && cursor.uidvalidity === validity ? BigInt(cursor.lastModseq) : null
        const changedSince = previous && sequence && previous <= sequence ? previous : null
        const inventory: ImapInvitationInventory = {
          uidvalidity:validity, highWaterUid:upper-1, modseq:sequence ? String(sequence) : null, changes:[],
        }
        input.onFolderOpen?.({
          move: client.capabilities.has('MOVE') && client.capabilities.has('UIDPLUS'),
          permanentKeywords: mailbox.permanentFlags?.has('\\*'),
        })
        const searchUids = async (search: SearchObject) => {
          const values = await wait(() => client.search(search,{uid:true}))
          if (!Array.isArray(values) || values.some(uid => !Number.isSafeInteger(uid) || uid < 1))
            throw new Error('IMAP UID search incomplete')
          return values
        }
        const existing = prior.filter(row => row.validity === validity)
        const qresync = !!changedSince && (mailbox as MailboxObject & { qresync?:boolean }).qresync === true
        const flags = new Map<number,boolean>()
        for (const batch of planImapFetchBatches([...new Set(existing.map(r=>r.uid))].sort((a,b)=>a-b))) {
          // CONDSTORE reports changed flags. Without QRESYNC an empty delta does
          // not establish presence, so inventory the exact candidate UIDs too.
          const present = qresync ? null : new Set(await searchUids({uid:batch.set}))
          for await (const item of client.fetch(batch.set,{uid:true,flags:true},
            {uid:true,...(changedSince ? {changedSince} : {})})) {
            if (!batch.uids.includes(item.uid) || !item.flags) throw new Error('IMAP flag inventory incomplete')
            flags.set(item.uid,item.flags.has('\\Deleted'))
          }
          if (present) for (const uid of batch.uids) {
            if (!present.has(uid)) vanished.add(uid)
            else if (!changedSince && !flags.has(uid)) throw new Error('IMAP UID flags missing')
          }
        }
        if ('changedSince' in resync) client.off('expunge',expunged)
        for (const locator of prior) {
          if (locator.validity !== validity) inventory.changes.push({locator,state:'generation_changed'})
          else if (vanished.has(locator.uid)) inventory.changes.push({locator,state:'missing'})
          else if (flags.has(locator.uid)) inventory.changes.push({locator,state:flags.get(locator.uid) ? 'deleted':'present'})
        }
        const complete = () => input.onFolderComplete?.({...folder,uid_validity:validity},folderEmitted,inventory)
        let resumeAfterUid: number | null = null
        let search: SearchObject
        if (folder.role === 'drafts') search = { all:true }
        else if (input.rangeMode === 'future') {
          if (!cursor) { complete(); continue }
          if (cursor.uidvalidity !== validity) throw new Error('IMAP generation changed during sync')
          if (cursor.resetSince) search = {since:cursor.resetSince}
          else {
            if (cursor.lastUid == null) throw new Error('Missing IMAP future bookmark')
            if (upper <= cursor.lastUid+1 && !prior.some(r=>r.validity !== validity && r.previousState !== 'generation_changed')) { complete(); continue }
            resumeAfterUid = cursor.lastUid
            search = { uid:`${cursor.lastUid+1}:*` }
          }
        } else {
          if (input.resumeMode === 'continue' && cursor?.lastUid != null && cursor.uidvalidity === validity)
            resumeAfterUid = Number(cursor.lastUid)
          search = resumeAfterUid == null ? input.since ? { since:input.since } : { all:true } : { uid:`${resumeAfterUid+1}:*` }
        }
        const matches = (await searchUids(search)).filter(uid => resumeAfterUid === null || uid > resumeAfterUid)
        // A UIDVALIDITY change invalidates every old UID. Recover previously
        // imported invitations by exact Message-ID even outside the rolling window.
        const recover = new Set(prior.filter(r => r.validity !== validity && r.previousState !== 'generation_changed')
          .map(r => normalizeMessageId(r.messageId)).filter((id): id is string => !!id && !/[\r\n]/.test(id)))
        for (const id of recover) {
          const candidates = await searchUids({header:{'message-id':id}})
          for (const batch of planImapFetchBatches(candidates)) {
            const remaining = new Set(batch.uids)
            for await (const item of client.fetch(batch.set,{uid:true,envelope:true,bodyStructure:true},{uid:true})) {
              if (!remaining.delete(item.uid)) throw new Error('Unexpected IMAP recovery UID')
              if (normalizeMessageId(item.envelope?.messageId) === id && collectAttachmentParts(item.bodyStructure)
                  .some(part => ['text/calendar','application/ics'].includes(lowerName(part.mime_type || '')) ||
                    /\.ics$/i.test(part.filename || ''))) matches.push(item.uid)
            }
            if (remaining.size) throw new Error('Incomplete IMAP generation recovery')
          }
        }
        const uidList = [...new Set(matches)].sort((a,b)=>a-b)
        if (!uidList.length) { complete(); continue }

        // Fetch only what may still be emitted (max_results counts across folders) and in bounded
        // UID FETCH commands. `uidList` stays the full list: the folder is complete only when every
        // one of its UIDs was emitted, so a capped chunk ends as partial exactly as before.
        const fetchBatches = planImapFetchBatches(uidList, {
          maxResults: input.maxResults && input.maxResults > 0 ? Math.max(1, input.maxResults - emitted) : null,
          batchSize: IMAP_FETCH_BATCH_SIZE,
        })
        for (const batch of fetchBatches) {
          if (input.maxResults && emitted >= input.maxResults) break
          const remaining = new Set(batch.uids)
          let endFetch = input.timings?.begin('fetch')
          try {
            for await (const message of client.fetch(
              batch.set,
              {
                uid: true,
                flags: true,
                envelope: true,
                internalDate: true,
                bodyStructure: true,
                source: true,
                headers: true,
                threadId: true,
              },
              { uid: true }
            )) {
              endFetch?.()
              endFetch = undefined
              if (input.maxResults && emitted >= input.maxResults) break
              if (!remaining.delete(message.uid) || !message.source?.length)
                throw new Error('IMAP UID FETCH returned an unexpected or incomplete message')
              input.timings?.markMessage('fetch', `${folder.path}:${message.uid}`)
              // ImapFlow waits for our next() before it reads another FETCH response.
              // Parsing and persisting this message are local work, not a network wait.
              const socket = (client as ImapFlow & { socket?: import('node:net').Socket }).socket
              const readTimeout = socket?.timeout
              if (socket && readTimeout) socket.setTimeout(0)
              try {
                yield await this.normalizeMessage(folder, mailbox, message, input.timings)
              } finally {
                if (socket && readTimeout && !socket.destroyed) socket.setTimeout(readTimeout)
              }
              emitted += 1
              folderEmitted += 1
              endFetch = input.timings?.begin('fetch')
            }
          } finally {
            endFetch?.()
          }
          if (remaining.size) throw new Error('IMAP UID FETCH omitted requested messages')
          await input.onFetchPageEnd?.()
        }
        if (folderEmitted === uidList.length) complete()
      }
    } finally {
      await wait(() => this.safeLogout(client))
    }
  }

  private mapFolder(folder: ListResponse): ImapFolderDescriptor {
    const flags = toFlagArray(folder.flags)
    return {
      source_id: folder.path,
      path: folder.path,
      name: folder.name || folder.path,
      delimiter: folder.delimiter || null,
      selectable: !flags.map(lowerName).includes('\\noselect'),
      special_use: folder.specialUse || null,
      role: 'other',
      role_source: null,
      messages: typeof folder.status?.messages === 'number' ? folder.status.messages : null,
      uid_next: typeof folder.status?.uidNext === 'number' ? folder.status.uidNext : null,
      uid_validity: folder.status?.uidValidity == null ? null : String(folder.status.uidValidity),
      flags,
    }
  }

  private async normalizeMessage(
    folder: ImapFolderDescriptor,
    mailbox: MailboxObject,
    message: FetchMessageObject,
    timings?: ImapSyncPhaseTimings
  ): Promise<ImapNormalizedMessage> {
    const messageKey = `${folder.path}:${message.uid}`
    const parsed = message.source
      ? await (timings ? timings.measure('parse', () => simpleParser(message.source!), messageKey) : simpleParser(message.source))
      : null
    const endNormalise = timings?.begin('normalise_attachments', messageKey)
    try {
      return normalizeParsedRfc822Message(folder, mailbox, message, parsed)
    } finally { endNormalise?.() }
  }

  private async safeLogout(client: ImapFlow): Promise<void> {
    try {
      if (client.usable) await client.logout()
      else client.close()
    } catch {
      client.close()
    }
  }
}

export const imapMailboxService = new ImapMailboxService()
