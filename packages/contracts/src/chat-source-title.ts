/** Presentation only: references remain intact in entity/evidence fields, never as label fallbacks. */
const UUID_TEXT = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const RAW_REFERENCE = new RegExp(`(?:^|[^a-z0-9_])(?:[a-z][a-z0-9_.-]*):${UUID_TEXT}`, 'i')
const BARE_UUID = new RegExp(`^${UUID_TEXT}$`, 'i')
const TYPE_NAMES: Record<string, readonly [string, string]> = {
  asset: ['Dokument', 'Document'], asset_version: ['Dokument', 'Document'],
  document: ['Dokument', 'Document'], file: ['Dokument', 'Document'], pdf: ['PDF', 'PDF'],
  email_attachment: ['Anhang', 'Attachment'], person: ['Person', 'Person'], contact: ['Person', 'Person'],
  email: ['Mail', 'Mail'], email_message: ['Mail', 'Mail'], email_thread: ['Mail-Verlauf', 'Mail thread'],
  task: ['Aufgabe', 'Task'], note: ['Notiz', 'Note'], project: ['Projekt', 'Project'],
  initiative: ['Initiative', 'Initiative'], company: ['Firma', 'Company'], organization: ['Organisation', 'Organization'],
  calendar_event: ['Kalendereintrag', 'Calendar event'], event: ['Kalendereintrag', 'Calendar event'],
  chat: ['Chat', 'Chat'], chat_thread: ['Chat', 'Chat'], chat_message: ['Chat-Nachricht', 'Chat message'],
  knowledge_record: ['Wissen', 'Knowledge'], stored_unit: ['Wissen', 'Knowledge'],
  web: ['Webseite', 'Web page'], workspace_record: ['Quelle', 'Source'],
}

export function isRawSourceTitle(value: unknown): boolean {
  return typeof value === 'string' && (RAW_REFERENCE.test(value) || BARE_UUID.test(value.trim()))
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() && !isRawSourceTitle(value) ? value.trim() : null
}
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function first(...values: unknown[]): string | null {
  return values.map(text).find(Boolean) ?? null
}

export function sourceReferenceKind(record: Record<string, unknown>): string {
  const explicit = first(record.entity_type, record.object_type, record.kind)?.toLowerCase()
  if (explicit && explicit !== 'workspace_record' && TYPE_NAMES[explicit]) return explicit
  const ref = [record.ref, record.entity_id, record.title].find(value => typeof value === 'string' && value.includes(':'))
  return typeof ref === 'string' ? ref.slice(0, ref.indexOf(':')).toLowerCase() : explicit ?? 'workspace_record'
}

export function readableSourceTitle(value: unknown, kind: string, language: 'de' | 'en' = 'de'): string {
  return text(value) ?? (TYPE_NAMES[kind]?.[language === 'de' ? 0 : 1] ?? (language === 'de' ? 'Quelle' : 'Source'))
}

function sourceDate(value: unknown, language: 'de' | 'en', timeZone: string): string | null {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null
  return date && Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(language === 'de' ? 'de-AT' : 'en-GB', {
    timeZone, day: '2-digit', month: '2-digit', year: 'numeric',
  }).format(date) : null
}

/** Use only metadata already returned by the authorized reader, including byte-fragment context. */
export function workspaceRecordSourceTitle(
  record: Record<string, unknown>, language: 'de' | 'en' = 'de', timeZone = 'Europe/Vienna'
): string {
  const context = object(record.source_context)
  const contexts = Array.isArray(context.records) ? context.records.map(object) : []
  // A multi-record fragment must never borrow the neighbouring record's filename/person name.
  const matching = contexts.find(item => typeof record.ref === 'string' && item.ref === record.ref)
  const fields = matching ? { ...matching, ...record } : record
  const kind = sourceReferenceKind(fields)
  const filename = first(fields.original_filename, fields.filename, fields.file_name)
  const fullName = [text(fields.first_name), text(fields.last_name)].filter(Boolean).join(' ')
  const name = first(fields.display_name, fields.full_name, fields.name, fullName)
  const title = kind === 'person' || kind === 'contact'
    ? first(name, fields.title)
    : ['asset', 'asset_version', 'document', 'file', 'email_attachment'].includes(kind)
      ? first(filename, fields.title, name)
      : first(fields.subject, fields.title, name, fields.label)
  if (['email', 'email_message', 'email_thread'].includes(kind)) {
    const sender = object(fields.sender ?? fields.from)
    const by = first(sender.name, sender.email, sender.address, fields.from_name, fields.from_email_norm, fields.from_email, fields.from_addr)
    const dateLabel = sourceDate(fields.timestamp ?? fields.sent_at ?? fields.received_at ?? fields.effective_at, language, timeZone)
    const details = [by, dateLabel].filter(Boolean).join(', ')
    return details ? `${title ?? readableSourceTitle(null, kind, language)} (${details})` : readableSourceTitle(title, kind, language)
  }
  if (kind === 'chat_message') {
    const thread = first(fields.thread_title, title)
    const role = fields.role === 'assistant' ? 'SARA' : fields.role === 'user' ? (language === 'de' ? 'Du' : 'You') : null
    const date = sourceDate(fields.created_at ?? fields.timestamp, language, timeZone)
    const details = [role, date].filter(Boolean).join(', ')
    const label = thread ?? readableSourceTitle(null, kind, language)
    return details ? `${label} (${details})` : label
  }
  return readableSourceTitle(title, kind, language)
}

/** Historical message read projection. Keep attachment/run markers and machine identity untouched. */
export function withReadableChatSourceTitle(source: unknown): unknown {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return source
  const record = source as Record<string, unknown>
  if (![record.title, record.url, record.entity_id, record.description, record.excerpt]
    .some(value => typeof value === 'string' && value.trim())) return source
  return { ...record, title: workspaceRecordSourceTitle(record) }
}

export interface ReadableSourceReference {
  ref: string
  kind: string
  title: string
  /** Set only after a current authorized read. Absence means historical projection. */
  availability?: 'available' | 'unavailable' | 'untitled'
}

/** Display-only projection of the exact refs admitted by an authorized saved read. */
export function workspaceSourceReferenceTitles(
  result: unknown, language: 'de' | 'en' = 'de', timeZone = 'Europe/Vienna'
): ReadableSourceReference[] {
  const payload = object(result)
  const refs = object(payload.provenance).source_refs
  if (!Array.isArray(refs)) return []
  const records = Array.isArray(payload.records) ? payload.records.map(object) : []
  const contextRecords = records.flatMap(record => {
    const contexts = object(record.source_context).records
    const parents = Array.isArray(record.parent_mails) ? record.parent_mails.map(object) : []
    return [...parents, ...(Array.isArray(contexts) ? contexts.map(object) : [])]
  })
  // Context may name an admitted parent (e.g. an attachment's mail). It cannot add a ref.
  const byRef = new Map([...contextRecords, ...records].filter(record => typeof record.ref === 'string').map(record => [record.ref, record]))
  const seen = new Set<string>()
  return refs.flatMap(ref => {
    if (typeof ref !== 'string' || !ref.trim() || seen.has(ref)) return []
    seen.add(ref)
    const record = byRef.get(ref) ?? { ref }
    return [{ ref, kind: sourceReferenceKind({ ref }), title: workspaceRecordSourceTitle(record, language, timeZone) }]
  })
}
