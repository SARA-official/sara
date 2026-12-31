import { createHash } from 'node:crypto'
import { DEFAULT_TIME_ZONE } from '@sara/contracts'
import { withLocalTimeFields } from '../../ai-employees/canonical/tools/executor/localTimeFields'
import { isTestMarker } from '../lagebild/semantics'
import type { PreparedObjectMailboxAccess } from '../prepared-metadata/PreparedObjectReadService'

import {
  buildReadAdapterResult,
  publishReadAdapterPartial,
  openReadCursor,
  sealReadCursor,
  readCursorBinding,
  readCursorStaleError,
  type ReadAdapter,
  type ReadAdapterAuthority,
  type ReadAdapterMeta,
  type ReadAdapterResult,
  type ReadAdapterStageTimings,
  ReadAdapterRequestError,
  type WorkspaceReadInputBase,
} from './ReadAdapter'

export const DOCUMENT_READ_DOMAIN = 'document'

/** List reads apply explicit selectors before pagination; detail reopens one exact asset. */
export type DocumentReadMode = 'recency' | 'enumeration' | 'detail'

/**
 * The classes the mime column is folded into. The mapping is disclosed on every filtered read,
 * because a class is an interpretation of a mime string and an undisclosed interpretation is how
 * "my PDFs" comes to silently mean something else.
 */
export type DocumentMimeClass = 'document' | 'image' | 'spreadsheet' | 'web' | 'presentation' | 'pdf'

export type DocumentStatusFilter =
  | 'ready'
  | 'ingesting'
  | 'processing'
  | 'failed'
  | 'uploading'
  | 'uploaded'
  | 'all'

export interface DocumentReadFilters {
  /** Default: none. Filters by the disclosed mime-class mapping, not by raw mime. */
  mime_class?: DocumentMimeClass
  /** Default `ready`. `all` means every status except deleted. */
  status?: DocumentStatusFilter
  /** Only documents owned by the calling user. Rides `idx_assets_tenant_owner`. */
  mine_only?: boolean
}

/** The existing document_find relationship and filename selector shapes. */
export type DocumentReadSelector =
  | { selector_type: 'email_message'; message_id: string }
  | { selector_type: 'email_thread'; thread_id: string }
  | { selector_type: 'contact'; contact_id?: string; email_address?: string; name?: string }
  | { selector_type: 'company'; company_id?: string; name?: string }
  | { selector_type: 'filename_or_title'; text: string }
  | { selector_type: 'text_contains'; text: string }

/** Server-translated data.query predicates; not another workspace_read parameter form. */
export interface DocumentDataQuery {
  mimeTypes?: string[]
  createdAt?: Array<{ comparison: 'eq' | 'ne' | 'gte' | 'gt' | 'lte' | 'lt'; value: string }>
  text?: string
  title?: string
  direction: 'asc' | 'desc'
}

export interface DocumentWorkspaceReadInput extends WorkspaceReadInputBase {
  domain: typeof DOCUMENT_READ_DOMAIN
  /** Defaults to `recency` when the model does not choose. */
  readMode?: DocumentReadMode
  /** Required for readMode=detail: `asset:<uuid>`. */
  recordRef?: string
  /** All list modes and detail: the opaque continuation token from a previous page. */
  cursor?: string
  filters?: DocumentReadFilters
  selectors?: DocumentReadSelector[]
  dateRange?: { from?: string; to?: string }
  projection?: 'filename_inventory'
  inventoryPageSize?: number
  /** Server-only formatting context; never a model-supplied read selector. */
  resultTimeZone?: string
  /** Server-issued file handle pins its version, never supplied by the model. */
  expectedAssetVersionId?: string
  /** Server-resolved Chat visibility; never accepted from the model's workspace payload. */
  mailboxAccess?: PreparedObjectMailboxAccess
  dataQuery?: DocumentDataQuery
}

export interface DocumentReadResult {
  records: Array<Record<string, unknown>>
  source_refs: string[]
  examined_count: number
  returned_count: number
  has_more: boolean
  /**
   * Whether this result contains the whole addressed population. Defaults to `!has_more` for the
   * existing one-page and enumeration shapes. A terminal detail continuation overrides it to
   * false: that page reached the end, but it does not contain the earlier description pages.
   */
  predicate_exhausted?: boolean
  /**
   * Whether an empty result may be stated as "there is none". Defaults to `!has_more`.
   *
   * Set explicitly only where that default would lie: a lookup that found nothing has `has_more`
   * false and still cannot license a negative claim, because "no such document" and "a document
   * this read may not return" are deliberately the same empty result from outside.
   */
  negative_claims_allowed?: boolean
  limitations: string[]
  /** Readable source scope alongside the complete durable technical limitations. */
  document_scope?: { warnings: string[] }
  continuation: ReadAdapterMeta['continuation']
  stage_timings: ReadAdapterStageTimings
  /** The same page with fewer entries, cut from the rows already read. */
  shorter?: (count: number) => DocumentReadResult
}

export interface DocumentReadGateway {
  recency(input: DocumentWorkspaceReadInput): Promise<DocumentReadResult>
  enumeration(input: DocumentWorkspaceReadInput): Promise<DocumentReadResult>
  detail(input: DocumentWorkspaceReadInput): Promise<DocumentReadResult>
}

function authority(): ReadAdapterAuthority {
  return {
    entity: 'document',
    source_of_truth: 'workspace-assets-table',
    tenant_scoped: true,
    read_path: 'canonical_domain_service',
  }
}

/**
 * Document-specific validation and shape selection over the one workspace document reader.
 *
 * As with every domain here, the adapter reports what it ran and what it covered; the shared rule
 * decides what the result can carry.
 */
export class DocumentReadAdapter implements ReadAdapter<
  DocumentWorkspaceReadInput,
  Record<string, unknown>
> {
  readonly entity = DOCUMENT_READ_DOMAIN

  constructor(private readonly gateway: DocumentReadGateway) {}

  /** The first entries of a list page that was just read, without a second read. */
  private readonly shorter = new WeakMap<object, (count: number) => ReadAdapterResult<Record<string, unknown>>>()

  async read(
    input: DocumentWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    // Keep the native page's start until every byte of that page has been delivered. Native
    // description/text ranges and list cursors remain the only source readers.
    const { cursor: _cursor, signal: _signal, resultTimeZone: _resultTimeZone, ...selectors } = input
    const claims = {
      scope: { tenantId: input.tenantId, actorId: input.userId },
      adapter: 'document' as const,
      shape: 'document.byte_page',
      binding: readCursorBinding(selectors),
    }
    type Position = {
      origin: string | null
      revision: string
      character: number
      retainedNext: string | null
      retainedTimings?: ReadAdapterStageTimings
      effectiveCount?: number
    }
    let position: Position | null = null
    let byteCursor = false
    if (input.cursor) {
      try {
        byteCursor = JSON.parse(Buffer.from(input.cursor.split('.')[1] ?? '', 'base64url').toString('utf8')).s === claims.shape
      } catch { /* The native reader rejects malformed native tokens. */ }
      if (byteCursor) {
        const value = openReadCursor({ ...claims, token: input.cursor, field: 'document_cursor' }) as Position | null
        if (!value || typeof value !== 'object' ||
          !(value.origin === null || typeof value.origin === 'string') ||
          (value.effectiveCount !== undefined && (!Number.isSafeInteger(value.effectiveCount) || value.effectiveCount < 1 || value.effectiveCount > input.count)) ||
          typeof value.revision !== 'string' || !/^[a-f0-9]{64}$/.test(value.revision) ||
          !Number.isSafeInteger(value.character) || value.character < 0 ||
          !(value.retainedNext === null || typeof value.retainedNext === 'string') ||
          (value.retainedTimings !== undefined && (!value.retainedTimings || typeof value.retainedTimings !== 'object' ||
            Array.isArray(value.retainedTimings) || Object.values(value.retainedTimings).some(timing => typeof timing !== 'number' || !Number.isFinite(timing))))) {
          throw readCursorStaleError('document_cursor', 'malformed')
        }
        position = value
      }
    }
    const origin = position?.origin ?? (byteCursor ? null : input.cursor ?? null)
    const binding = (count: number) => {
      const base = readCursorBinding({
        tenant_id: input.tenantId, user_id: input.userId,
        status: input.filters?.status === 'all' ? 'all' : input.filters?.status ?? 'ready',
        mime_class: input.filters?.mime_class ?? null, mine_only: input.filters?.mine_only ?? false,
        selectors: input.selectors ?? [], date_range: input.dateRange ?? null,
        ...(input.dataQuery ? { data_query: input.dataQuery, count } : {}),
        ...(input.projection ? { projection: input.projection, inventory_page_size: count } : {}),
      })
      return input.dataQuery?.text !== undefined
        ? readCursorBinding({ base, order: 'text_hits_then_gaps_v1' }) : base
    }
    const translate = (token: string | null | undefined, from: number, to: number) => {
      if (!token || (!input.dataQuery && !input.projection) || from === to) return token
      const nativeClaims = { scope: claims.scope, adapter: 'document' as const,
        shape: (input.readMode ?? 'recency') === 'recency' ? 'document.recency' : 'document.enumeration' }
      const nativePosition = openReadCursor({ ...nativeClaims, binding: binding(from), token, field: 'document_cursor' })
      return sealReadCursor({ ...nativeClaims, binding: binding(to), position: nativePosition })
    }

    let source: ReadAdapterResult<Record<string, unknown>>
    try {
      const effectiveCount = position?.effectiveCount ?? input.count
      source = await this.readCanonical({ ...input, count: effectiveCount,
        ...(input.inventoryPageSize !== undefined ? { inventoryPageSize: effectiveCount } : {}),
        cursor: translate(origin, input.count, effectiveCount) ?? undefined })
      source.meta.continuation.token = translate(source.meta.continuation.token, effectiveCount, input.count) ?? null
    } catch (error) {
      if (position && error instanceof ReadAdapterRequestError && error.code === 'not_found') {
        throw readCursorStaleError('document_cursor', 'source_unavailable')
      }
      throw error
    }
    input.signal?.throwIfAborted()
    const fits = (result: ReadAdapterResult<Record<string, unknown>>) => {
      const warnings = result.meta.limitations.map(message => ({ code: 'READ_ADAPTER_LIMITATION', message }))
      if (result.meta.coverage.has_more) warnings.unshift({ code: 'RESULT_COUNT_INCOMPLETE',
        message: `Returned ${result.meta.coverage.returned_count} workspace records; additional matching records exist.` })
      const output = { result: { records: result.records, read_adapter_meta: result.meta,
        warnings, provenance: { source_refs: result.meta.source_refs } } }
      const serialized = JSON.stringify(input.projection === 'filename_inventory'
        ? withLocalTimeFields(output, input.resultTimeZone ?? DEFAULT_TIME_ZONE) : output, null, 2)
      return Buffer.byteLength(serialized, 'utf8') + 4096 <= 65536 &&
        (input.projection !== 'filename_inventory' ||
          Buffer.byteLength(JSON.stringify(serialized), 'utf8') + 4096 <= 65536)
    }
    if (!position && fits(source)) return source
    let effectiveCount = position?.effectiveCount ?? input.count

    // Retry native list pages at smaller sizes, preserving the caller's cursor binding. The
    // gateway binds data.query and inventory cursors to count, so translate only those signed
    // cursors between the requested and effective page sizes; their native positions stay intact.
    if (!position && !input.recordRef && (input.readMode ?? 'recency') !== 'detail' &&
        input.answerContract === 'list' && source.records.length > 1) {
      let count = Math.min(input.count, source.records.length)
      const shorter = this.shorter.get(source)
      while (count > 1) {
        input.signal?.throwIfAborted()
        // Cutting costs nothing, so the page keeps as many entries as fit. A new read halves it.
        count = shorter ? count - 1 : Math.max(1, Math.floor(count / 2))
        // A smaller page starts with the same records. When those alone are too large the page cannot fit,
        // so it is not read: every read resolves, authorizes and counts the complete selection again.
        if (count > 1 && Buffer.byteLength(JSON.stringify(source.records.slice(0, count), null, 2), 'utf8') + 4096 > 65536) continue
        const candidate = shorter ? shorter(count) : await this.readCanonical({ ...input, count,
          ...(input.inventoryPageSize !== undefined ? { inventoryPageSize: count } : {}),
          cursor: translate(origin, input.count, count) ?? undefined })
        candidate.meta.continuation.token = translate(candidate.meta.continuation.token, count, input.count) ?? null
        if (fits(candidate)) return candidate
        source = candidate
        effectiveCount = count
      }
    }

    let nativePosition: unknown = source.meta.continuation.token
    if (source.meta.continuation.token?.startsWith('v1.')) {
      // Shared native cursors renew their expiry even on an unchanged source page. Compare the
      // authenticated source-generated position, including its revision, without that expiry.
      const { e: _expiry, ...body } = JSON.parse(Buffer.from(source.meta.continuation.token.split('.')[1]!, 'base64url').toString('utf8'))
      nativePosition = body
    }
    const revision = createHash('sha256').update(JSON.stringify({ records: source.records,
      meta: { ...source.meta, stage_timings: undefined,
        continuation: { supported: source.meta.continuation.supported, native_position: nativePosition } },
    }), 'utf8').digest('hex')
    if (position && position.revision !== revision) throw readCursorStaleError('document_cursor', 'revision_changed')

    // Carry every native field, including original mail headers, copies, provenance and caveats.
    // Group reads also expose all native-page file headers first, without advancing this
    // lossless content stream or letting the outer tool truncate its JSON.
    const retainedMeta = { ...source.meta,
      stage_timings: position ? position.retainedTimings : source.meta.stage_timings,
      continuation: { ...source.meta.continuation, token: position ? position.retainedNext : source.meta.continuation.token },
    }
    const text = Array.from(JSON.stringify({ records: source.records, read_adapter_meta: retainedMeta }))
    let recordStart = Array.from('{"records":[').length
    const recordRanges = source.records.map(record => {
      const start = recordStart
      const end = start + Array.from(JSON.stringify(record)).length
      recordStart = end + 1
      return { start, end, record }
    })
    // Each related preview occupies its own exact position in the existing JSON stream.
    // Compute structural offsets, rather than searching for a title/ref that can repeat.
    const modelRecordRanges = recordRanges.flatMap(range => {
      const related: Array<typeof range & { relatedToRef: unknown; relatedIndex: number; relatedTotal: number }> = []
      let at = range.start + 1
      Object.entries(JSON.parse(JSON.stringify(range.record)) as Record<string, unknown>).forEach(([key, value], propertyIndex) => {
        if (propertyIndex) at++
        at += Array.from(JSON.stringify(key)).length + 1
        if (key === 'related_files' && Array.isArray(value)) {
          let itemAt = at + 1
          value.forEach((item, index) => {
            const length = Array.from(JSON.stringify(item) ?? 'null').length
            if (item && typeof item === 'object' && !Array.isArray(item)) {
              related.push({ start: itemAt, end: itemAt + length, record: item as Record<string, unknown>,
                relatedToRef: range.record.ref, relatedIndex: index + 1, relatedTotal: value.length })
            }
            itemAt += length + 1
          })
        }
        at += Array.from(JSON.stringify(value) ?? 'null').length
      })
      return [{ ...range, relatedToRef: undefined, relatedIndex: undefined, relatedTotal: undefined }, ...related]
    })
    // Keep the canonical JSON stream for durable replay. Alongside it, map business string
    // characters to that SAME window so the model never has to read partial JSON/identifiers.
    // Assign an escaped character to the window containing its first encoded character; this
    // preserves literal Unicode and escapes across boundaries without a second cursor.
    const bindingContext = (binding: Record<string, unknown>) => ({
      revision_ref: binding.revision_ref, revision_number: binding.revision_number, title: binding.title,
      type: binding.type, format: binding.format, created_at: binding.created_at,
      source_slide_count: binding.source_slide_count,
      creation_requests: Array.isArray(binding.creation_requests) ? binding.creation_requests.flatMap(value => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return []
        const request = value as Record<string, unknown>
        return [{ recording_name: request.recording_name, origin_chat_title: request.origin_chat_title,
          created_at: request.created_at, shortened_before_split: request.shortened_before_split,
          requested_content_slide_count: request.requested_content_slide_count }]
      }) : [],
    })
    // Exact, thin metadata shared by the first group inventory and each byte-window label.
    // Full focus/source text stays at its original location in the unchanged JSON stream.
    const modelDocumentMetadata = (row: Record<string, unknown>) => {
      const artifact = row.artifact && typeof row.artifact === 'object' && !Array.isArray(row.artifact)
        ? row.artifact as Record<string, unknown> : null
      const title = artifact?.title ?? row.title ?? row.original_filename
      const bindings = Array.isArray(row.artifact_bindings) ? row.artifact_bindings.flatMap(value =>
        value && typeof value === 'object' && !Array.isArray(value) ? [bindingContext(value as Record<string, unknown>)] : []) : []
      return { ref: row.ref, title, mime: row.mime, created_at: row.created_at,
        extracted_page_counts: row.extracted_page_counts,
        parent_mails: Array.isArray(row.parent_mails) ? row.parent_mails.flatMap(value => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) return []
          const mail = value as Record<string, unknown>
          return [{ subject: mail.subject, from_name: mail.from_name, from_email: mail.from_email,
            received_at: mail.received_at, sent_at: mail.sent_at }]
        }) : [],
        ...(artifact ? { artifact: bindingContext(artifact) } : {}),
        ...(bindings.length ? { artifact_bindings: bindings } : {}),
        model_test: row.is_test === true || isTestMarker(title),
        ...(typeof row.test_marker_reason==='string'?{test_marker_reason:row.test_marker_reason}:{}), model_test_selected: input.readMode === 'detail' ||
          input.selectors?.some(selector => selector.selector_type === 'filename_or_title' && selector.text === title) === true }
    }
    const modelFragments = (start: number, end: number) => modelRecordRanges.flatMap(range => {
      if (start >= range.end || end <= range.start) return []
      const row = JSON.parse(JSON.stringify(range.record)) as Record<string, unknown>
      let at = range.start
      const fragments: Array<{ field: string; text: string; start: number; end: number; total: number }> = []
      const business = (path: string[]) => {
        if (path[0] === 'related_files') return false // Render each sibling only in its own exact window.
        if (path[0] === 'original_filename' && row.title) return false
        if (['title', 'original_filename', 'description', 'content', 'extracted_text', 'content_unavailable_reason',
          'content_limitations', 'content_warnings'].includes(path[0] ?? '')) return true
        if (path[0] === 'parent_mails') return ['subject', 'from_name', 'from_email', 'received_at', 'sent_at'].includes(path.at(-1) ?? '')
        return ['artifact', 'artifact_bindings'].includes(path[0] ?? '') &&
          ['title', 'type', 'format', 'origin_chat_title', 'created_at', 'recording_name', 'focus'].includes(path.at(-1) ?? '')
      }
      const visit = (value: unknown, path: string[]) => {
        if (typeof value === 'string') {
          const encoded = JSON.stringify(value)
          const length = Array.from(encoded).length
          if (business(path) && at < end && at + length > start) {
            const characters = Array.from(value)
            let raw = at + 1
            let first = -1
            let last = -1
            let content = ''
            for (let index = 0; index < characters.length && raw < end; index++) {
              const character = characters[index]!
              if (raw >= start) { if (first < 0) first = index; last = index + 1; content += character }
              raw += Array.from(JSON.stringify(character)).length - 2
            }
            if (first >= 0) fragments.push({ field: path.join('.'), text: content,
              start: first, end: last, total: characters.length })
          }
          at += length
        } else if (Array.isArray(value)) {
          at++
          value.forEach((item, index) => { if (index) at++; visit(item, [...path, String(index)]) })
          at++
        } else if (value !== null && typeof value === 'object') {
          at++
          Object.entries(value).forEach(([key, item], index) => {
            if (index) at++
            at += Array.from(JSON.stringify(key)).length + 1
            visit(item, [...path, key])
          })
          at++
        } else at += Array.from(JSON.stringify(value) ?? 'null').length
      }
      visit(row, [])
      return [{ ...modelDocumentMetadata(row), fragments,
        ...(range.relatedToRef !== undefined ? { related_to_ref: range.relatedToRef,
          related_index: range.relatedIndex, related_total: range.relatedTotal,
          relation_basis: 'same_recording_asset' } : {}) }]
    })
    // These are supplemental labels, not source payload. Exact unbounded labels remain in the
    // continued JSON; disclose every character omitted from the alongside-content preview.
    const contextText = (value: unknown) => {
      const characters = typeof value === 'string' ? Array.from(value) : []
      return { value: typeof value === 'string' ? characters.slice(0, 256).join('') : value,
        characters_not_shown: Math.max(0, characters.length - 256) }
    }
    const sourceContext = (record: Record<string, unknown>) => {
      const mails = Array.isArray(record.parent_mails) ? record.parent_mails : []
      const mail = mails[0] && typeof mails[0] === 'object' ? mails[0] as Record<string, unknown> : null
      const filename = contextText(record.original_filename)
      const subject = contextText(mail?.subject)
      return {
        ref: record.ref,
        original_filename: filename.value,
        original_filename_characters_not_shown: filename.characters_not_shown,
        created_at: record.created_at,
        updated_at: record.updated_at,
        asset_version_id: record.asset_version_id ?? record.extracted_text_version_id,
        extracted_text_version: record.extracted_text_version,
        ...(mail ? { parent_mail: { ref: mail.ref, subject: subject.value,
          subject_characters_not_shown: subject.characters_not_shown,
          received_at: mail.received_at, sent_at: mail.sent_at,
          read: { domain: 'email', read_mode: 'detail', record_ref: mail.ref } } } : {}),
        additional_parent_mail_count: Math.max(0, mails.length - (mail ? 1 : 0)),
      }
    }
    const character = position?.character ?? 0
    const firstGroupWindow = character === 0 && input.readMode === 'enumeration' &&
      input.answerContract === 'relationship' && Boolean(input.recordRef)
    const groupHeaders = firstGroupWindow ? source.records.map(row => ({ ...modelDocumentMetadata(row),
      metadata_only: true, fragments: [] })) : []
    if (character >= text.length) throw readCursorStaleError('document_cursor', 'malformed')
    const build = (take: number) => {
      const end = character + take
      const unfinished = end < text.length
      const token = unfinished ? sealReadCursor({ ...claims, position: { origin, revision, character: end,
        retainedNext: retainedMeta.continuation.token, retainedTimings: retainedMeta.stage_timings, effectiveCount } }) : source.meta.continuation.token
      if (token && token.length > 4096) throw new ReadAdapterRequestError('invalid_request',
        'Document byte continuation exceeds the cursor transport contract; no partial content was returned.')
      const overlapping = modelRecordRanges.filter(range => character < range.end && end > range.start)
      // Ordinary metadata windows need only one representative context. A first group window
      // binds its complete header inventory; the same fits check refuses an oversized inventory.
      // All native contexts remain in the continued JSON.
      const contextRecords = firstGroupWindow
        ? [...source.records, ...overlapping.map(range => range.record).filter(row => !source.records.includes(row))]
        : overlapping.length ? overlapping.map(range => range.record) : source.records.slice(0, 1)
      const ref = overlapping[0]?.record.ref
      const result = buildReadAdapterResult({
        records: [{ ...(typeof ref === 'string' ? { ref } : {}),
          source_context: { applies_to: firstGroupWindow ? 'group_metadata_inventory_and_fragment_records' : overlapping.length ? 'fragment_records' : 'native_page_metadata',
            records: contextRecords.map(sourceContext),
            additional_record_context_count: overlapping.length ? 0 : Math.max(0, source.records.length - contextRecords.length) },
          model_documents: [...groupHeaders, ...modelFragments(character, end)],
          content_fragment: { encoding: 'json',
          offset_unit: 'unicode_code_point', offset: character, end, total: text.length,
          text: text.slice(character, end).join('') } }],
        sourceRefs: contextRecords.flatMap(record => typeof record.ref === 'string' ? [record.ref] : []),
        examinedCount: source.meta.coverage.examined_count,
        hasMore: unfinished || source.meta.coverage.has_more,
        predicateExhausted: false,
        negativeClaimsAllowed: false,
        authority: source.meta.authority,
        queryShape: source.meta.query_shape,
        answerContract: input.answerContract,
        continuation: { supported: unfinished || source.meta.continuation.supported, token },
        stageTimings: source.meta.stage_timings,
        limitations: [
          ...(firstGroupWindow ? ['The first byte window also carries an exact metadata-only header for every native group-page record, and exact current-version context for all those headers. This is not a read of their full body text. All body text and remaining metadata stay in the unchanged JSON stream and its continuation. No group header inventory was truncated.'] : []),
          `This is a lossless JSON fragment; ${source.records.length} native-page document records still require complete JSON reassembly, including their metadata. ${text.length - end} JSON characters remain unread after this fragment; this is not a count of remaining documents. No source content, original parent-mail date/subject, source references or caveats were discarded.`,
          'source_context identifies the records intersected by this content window, all native-group-page records for the first group metadata inventory, or one representative record for native-page metadata-only windows; additional_record_context_count counts other records whose context is retained in the JSON. It includes available stored versions/dates and the first original parent-mail header. Supplemental filename/subject labels show at most 256 Unicode characters; *_characters_not_shown explicitly counts their omitted characters, whose exact values remain in the JSON; additional_parent_mail_count counts other readable parent headers retained in the JSON. Join content_fragment.text in Unicode code point offset order and parse JSON before interpreting the complete records and read_adapter_meta. Follow document_cursor with identical selectors until all fragments and native document pages are read. Earlier fragments and native pages are not repeated. A fragment is not a complete document read; disclose unread content and do not claim completeness. Native extraction and coverage gaps remain as stated in the continued metadata.',
        ],
      })
      if ('document_scope' in source.meta) Object.assign(result.meta, { document_scope: source.meta.document_scope })
      if (firstGroupWindow) {
        const scope = (source.meta as ReadAdapterMeta & { document_scope?: { warnings: string[] } }).document_scope
        Object.assign(result.meta, { document_scope: { ...scope, warnings: [
          ...(scope?.warnings ?? []),
          `Die erste Übersicht enthält alle ${source.records.length} Dateien dieser nativen Gruppenseite mit ihren Metadaten; das ist noch keine vollständige Inhaltslektüre. Alle Inhalte bleiben über dieselbe Fortsetzung vollständig lesbar.${source.meta.coverage.has_more ? ' Weitere Dateien der Gruppe folgen auf weiteren nativen Seiten.' : ''}`,
        ] } })
      }
      // Contract-relative temporal verdicts can treat any returned row as authoritative. A JSON
      // fragment is not a source row, even on the terminal byte window of a native page.
      result.meta.coverage.status = 'partial'
      result.meta.coverage.complete_for_request = false
      if (source.meta.answerability.answerability === 'INSUFFICIENT') {
        result.meta.answerability = { ...source.meta.answerability, resolution: null }
      } else {
        const directive = 'Reassemble this native document page from its JSON fragments before interpreting it. Read any remaining native pages and disclose unread content; this fragment alone does not establish complete document coverage.'
        result.meta.answerability = { ...result.meta.answerability, answerability: 'USEFUL_PARTIAL',
          reason_code: 'document_content_fragment', directive }
        result.meta.limitations.unshift(directive)
      }
      return result
    }
    let low = 1, high = text.length - character
    let best: ReadAdapterResult<Record<string, unknown>> | null = null
    while (low <= high) {
      input.signal?.throwIfAborted()
      const take = Math.floor((low + high) / 2)
      const candidate = build(take)
      if (fits(candidate)) {
        best = candidate
        // This exact fragment has passed current source access, revision and transport checks.
        // It can be returned if the remaining byte-fit search reaches the local read deadline.
        publishReadAdapterPartial(input.signal, candidate)
        input.signal?.throwIfAborted()
        low = take + 1
      } else high = take - 1
    }
    if (!best) throw new ReadAdapterRequestError('invalid_request', firstGroupWindow
      ? 'The complete metadata inventory for this native group page exceeds the tool byte contract; no headers or content were returned. Request the same group with a smaller native count and follow every continuation; no file titles were silently dropped.'
      : 'Document continuation metadata exceeds the tool byte contract; no content was returned.')
    return best
  }

  private async readCanonical(
    input: DocumentWorkspaceReadInput
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    const readMode = input.readMode ?? 'recency'
    if (input.dataQuery && (readMode !== 'enumeration' || input.selectors?.length || input.dateRange || input.recordRef || input.projection)) {
      throw new ReadAdapterRequestError('invalid_request',
        'data.query document selection requires enumeration with its translated predicates only; no alternative workspace selectors were applied.')
    }
    if (input.projection && (readMode !== 'enumeration' || input.answerContract !== 'list')) {
      throw new ReadAdapterRequestError('invalid_request',
        'filename_inventory requires document read_mode=enumeration and answer_contract=list; omit the projection for detail or full metadata.')
    }
    if (input.inventoryPageSize !== undefined &&
        (!input.projection || input.inventoryPageSize !== input.count)) {
      throw new ReadAdapterRequestError('invalid_request',
        'inventory_page_size requires filename_inventory and must equal count when both are supplied.')
    }
    if (readMode === 'detail' && (input.selectors?.length || input.dateRange)) {
      throw new ReadAdapterRequestError('invalid_request',
        'Document detail reads use record_ref; selectors and date_range apply to recency/enumeration only.')
    }
    let queryShape: string
    let result: DocumentReadResult

    switch (readMode) {
      case 'recency':
        queryShape = 'document.recency'
        result = await this.gateway.recency(input)
        break
      case 'enumeration':
        queryShape = 'document.enumeration'
        result = await this.gateway.enumeration(input)
        break
      case 'detail':
        if (!input.recordRef) {
          throw new ReadAdapterRequestError(
            'invalid_request',
            'workspace_read document read_mode=detail requires record_ref (asset:<uuid>).'
          )
        }
        queryShape = 'document.direct_lookup'
        result = await this.gateway.detail(input)
        break
      default:
        throw new ReadAdapterRequestError(
          'invalid_request',
          "workspace_read document read_mode must be 'recency', 'enumeration', or 'detail'."
        )
    }

    const present = (result: DocumentReadResult) => {
      const output = buildReadAdapterResult({
        records: result.records,
        sourceRefs: result.source_refs,
        examinedCount: result.examined_count,
        hasMore: result.has_more,
        predicateExhausted: result.predicate_exhausted ?? !result.has_more,
        negativeClaimsAllowed: result.negative_claims_allowed ?? !result.has_more,
        limitations:
          readMode === 'detail' &&
          result.has_more &&
          result.continuation.supported &&
          result.continuation.token
            ? [
                ...result.limitations,
                'This is only a page of the document, not a complete document read. If the user asked you to read the document or summarize its whole contents, continue workspace_read with domain=document, read_mode=detail, the same record_ref and original scope, and document_cursor copied verbatim from meta.continuation.token until has_more=false BEFORE answering. Do not offer the remaining pages as a separate optional request. For a question about a specific passage, disclose the ranges actually read; do not imply whole-document coverage. If continuation fails, report the unread remainder honestly instead of claiming completeness.',
              ]
            : result.limitations,
        authority: authority(),
        queryShape,
        answerContract: input.answerContract,
        continuation: result.continuation,
        stageTimings: result.stage_timings,
      })
      if (result.document_scope) Object.assign(output.meta, { document_scope: result.document_scope })
      return output
    }
    const output = present(result), { shorter } = result
    if (shorter) this.shorter.set(output, count => present(shorter(count)))
    return output
  }
}
