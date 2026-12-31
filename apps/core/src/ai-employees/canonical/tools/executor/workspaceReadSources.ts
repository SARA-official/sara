import { workspaceRecordSourceTitle } from '@sara/contracts'
import type { CanonicalAgentWorkspaceSourceReference } from './references'
import { lagebildEntries } from '../../runtime/lagebildMarkdown'
import { conversationRows } from '../../runtime/mailMarkdown'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
}

/** Several mails opened in one read come as one page for each reference. */
function referencedMails(value: unknown): unknown[] | undefined {
  const page = asRecord(asRecord(value)?.page)
  if (!page || !Array.isArray(page.records) || !String(asRecord(page.read_adapter_meta)?.query_shape).startsWith('email.')) return undefined
  return conversationRows(page.records) ?? page.records
}

function boundRecordRef(record: Record<string, unknown>, boundRefs: ReadonlySet<string>): string | undefined {
  const ref = typeof record.ref === 'string' ? record.ref : undefined
  const topicRef = ref && /^T[1-9][0-9]*$/u.test(ref) ? 'topic:' + ref.slice(1) : undefined
  const readRef = asRecord(record.read)?.record_ref
  let detailRef: string | undefined
  if (typeof readRef === 'string') {
    // Match the source_refs mapping of CurrentStateReadAdapter's changes rows.
    detailRef = record.store === 'topics' ? 'topic:' + readRef.slice(1)
      : record.store === 'background_texts' ? readRef.split('/').at(-1) : readRef
  }
  return [ref, topicRef, detailRef].find(candidate => candidate !== undefined && boundRefs.has(candidate))
}

/** Citation metadata from the exact provenance-bound workspace records already read. */
export function workspaceReadRecordSources(
  output: unknown,
  timeZone: string,
  tool: CanonicalAgentWorkspaceSourceReference['tool'] = 'workspace_read'
): CanonicalAgentWorkspaceSourceReference[] {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return []
  const result = (output as Record<string, unknown>).result
  if (!result || typeof result !== 'object' || Array.isArray(result)) return []
  const resultRecord = result as Record<string, unknown>
  const provenance = resultRecord.provenance
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) return []
  const sourceRefs = (provenance as Record<string, unknown>).source_refs
  if (!Array.isArray(sourceRefs)) return []
  const boundRefs = new Set(sourceRefs.filter((ref): ref is string => typeof ref === 'string'))
  const overview = asRecord(resultRecord.read_adapter_meta)?.query_shape === 'lagebild.overview' && Array.isArray(resultRecord.records)
    ? asRecord(resultRecord.records[0]) : undefined
  if (overview) {
    // The provenance of a stored overview can name positions in the index of the record itself.
    const index = Array.isArray(overview.source_ref_index) ? overview.source_ref_index : []
    const bound = new Set(sourceRefs.map(ref => typeof ref === 'number' ? index[ref] : ref))
    const entries = new Map(lagebildEntries(overview).filter(({ ref }) => bound.has(ref)).map(entry => [entry.ref, entry.title]))
    return [...entries].map(([ref, title]) => {
      const kind = ref.slice(0, ref.indexOf(':'))
      return { title, kind, entity_type: kind, entity_id: ref, evidence_ids: [ref], tool, purpose: 'result' }
    })
  }
  if (boundRefs.size === 0 || !Array.isArray(resultRecord.records)) return []

  const rootMeta = resultRecord.read_adapter_meta
  const pageMetadata = resultRecord.page_metadata
  const pages = Array.isArray(pageMetadata) && pageMetadata.every(
    (page): page is { record_count: number; read_adapter_meta?: unknown } =>
      Number.isSafeInteger(page?.record_count) && page.record_count >= 0
  ) ? pageMetadata : undefined
  let pageIndex = 0
  let pageEnd = pages?.[0]?.record_count ?? 0
  const seenRefs = new Set<string>()
  const sources: CanonicalAgentWorkspaceSourceReference[] = []

  function addRecordSource(record: Record<string, unknown>, ref: unknown) {
    if (
      typeof ref !== 'string' ||
      ref.length === 0 ||
      Buffer.byteLength(ref, 'utf8') > 160 ||
      !boundRefs.has(ref) ||
      seenRefs.has(ref)
    ) {
      return
    }
    seenRefs.add(ref)

    const separator = ref.indexOf(':')
    const refKind = separator > 0 ? ref.slice(0, separator) : 'workspace_record'
    const entityType =
      typeof record.entity_type === 'string' && record.entity_type.trim()
        ? record.entity_type
        : refKind
    // Only the private background-message reader issues this ready citation. Both identities
    // must belong to this exact read; arbitrary record URLs never become visible source links.
    const measured = asRecord(rootMeta)?.query_shape === 'chat.run_summary' && refKind === 'chat_message' &&
      ref === record.answer_ref && typeof record.thread_ref === 'string' && boundRefs.has(record.thread_ref) &&
      /^chat_thread:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(record.thread_ref) &&
      /^chat_message:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(ref)
      ? '/chat?conversation=' + record.thread_ref.slice(12) + '&message=' + ref.slice(13) : null
    const backgroundMessages = asRecord(rootMeta)?.query_shape === 'my_background_work.messages'
    const href = backgroundMessages && refKind === 'chat_message' && typeof record.href === 'string'
      ? /^\/chat\?conversation=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})&message=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/iu.exec(record.href)
      : null
    const citation = href && href[2] === ref.slice('chat_message:'.length) &&
      boundRefs.has(`chat_thread:${href[1]}`) && typeof record.citation === 'string' &&
      /^\[[^\]\r\n]+\]\([^\s]+\)$/u.test(record.citation) && record.citation.endsWith(`](${record.href})`)
      ? record.citation : null
    const meta = asRecord(pages ? pages[pageIndex]?.read_adapter_meta : rootMeta)
    const observed = entityType === 'atomic_unit' ? record.observed_at
      : entityType === 'email_message' ? asRecord(meta?.index_lag)?.measured_at : measured ? record.answer_at : null
    const receipt = asRecord(output)?.broker_run_id
    sources.push({
      ...(measured ? { url: measured } : {}),
      ...(tool === 'workspace_read' && (measured || entityType === 'email_message') && !pages &&
          typeof receipt === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(receipt)
        ? { read_receipt: receipt } : {}),
      ...(typeof observed === 'string' && Number.isFinite(Date.parse(observed))
        ? { as_of: new Date(observed).toISOString() } : {}),
      // A measured answer is named by its chat. The time of the answer stands in as_of, the words around both are the app's.
      title: measured ? String(record.title) : workspaceRecordSourceTitle(record.ref === ref ? record : { ...record, ref }, 'de', timeZone),
      kind: entityType,
      entity_type: entityType,
      entity_id: ref,
      evidence_ids: [ref],
      tool,
      purpose: 'result',
      ...(citation ? { citation } : {}),
    })
  }

  // The messages of a mail conversation keep subject, sender and time in a table on the first of them.
  const records = asRecord(rootMeta)?.query_shape === 'email.thread_conversation'
    ? conversationRows(resultRecord.records) ?? resultRecord.records
    : resultRecord.records.flatMap(value => referencedMails(value) ?? [value])
  for (const [index, value] of records.entries()) {
    // The Broker flattens records in page order, including pages that have no citation tables.
    while (pages && pageIndex < pages.length && index >= pageEnd) {
      pageIndex++
      pageEnd += pages[pageIndex]?.record_count ?? 0
    }
    const meta = pages ? pages[pageIndex]?.read_adapter_meta : rootMeta
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const record = value as Record<string, unknown>
    const ref = record.ref
    // Atomic records use window-local S labels. Admit only originals bound by this read's
    // provenance, never the record's arbitrary source labels or a neighbouring table entry.
    if (typeof ref === 'string' && ref.startsWith('atomic_unit:') && ref.length > 'atomic_unit:'.length &&
        Buffer.byteLength(ref, 'utf8') <= 160 && Array.isArray(record.source_refs) && record.source_refs.length > 0) {
      const window = meta && typeof meta === 'object' && !Array.isArray(meta)
        ? (meta as Record<string, unknown>).atomic_window : undefined
      const table = window && typeof window === 'object' && !Array.isArray(window)
        ? (window as Record<string, unknown>).sources : undefined
      if (!table || typeof table !== 'object' || Array.isArray(table)) continue
      const originals: Array<{ ref: string; title: string }> = []
      for (const label of record.source_refs) {
        if (typeof label !== 'string' || !Object.hasOwn(table, label)) break
        const value = (table as Record<string, unknown>)[label]
        if (!value || typeof value !== 'object' || Array.isArray(value)) break
        const source = value as Record<string, unknown>
        if (typeof source.source_ref !== 'string' || !source.source_ref || !boundRefs.has(source.source_ref) ||
            Buffer.byteLength(source.source_ref, 'utf8') > 160) break
        originals.push({ ref: source.source_ref, title: workspaceRecordSourceTitle({ ...source,
          ref: source.source_ref, timestamp: source.sent_at ?? source.occurred_at }, 'de', timeZone) })
      }
      if (originals.length !== record.source_refs.length) continue
      for (const source of [{ ref, title: workspaceRecordSourceTitle({ ...record,
        entity_type: 'knowledge_record' }, 'de', timeZone) }, ...originals]) {
        if (seenRefs.has(source.ref)) continue
        seenRefs.add(source.ref)
        const kind = source.ref.split(':', 1)[0]!
        sources.push({ title: source.title, kind, entity_type: kind, entity_id: source.ref,
          evidence_ids: [source.ref], tool, purpose: 'result' })
      }
      continue
    }
    // Wiki records carry their authorized original sources through a per-page index table.
    // Their own wiki_item ref is not an original-source provenance ref. Bind each item through
    // every cited table entry before admitting either the item or its original references.
    const citations = meta && typeof meta === 'object' && !Array.isArray(meta)
      ? (meta as Record<string, unknown>).knowledge_citations : undefined
    const citationSources = citations && typeof citations === 'object' && !Array.isArray(citations)
      ? (citations as Record<string, unknown>).sources : undefined
    if (typeof ref === 'string' && ref.startsWith('wiki_item:') && ref.length > 'wiki_item:'.length &&
        Buffer.byteLength(ref, 'utf8') <= 160 && Array.isArray(record.source_index) &&
        record.source_index.length > 0 && Array.isArray(citationSources)) {
      const originals: Array<{ ref: string; title: string }> = []
      for (const index of record.source_index) {
        const entry = Number.isInteger(index) && index >= 0 ? citationSources[index] : undefined
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) break
        const source = entry as Record<string, unknown>
        if (source.index !== index || typeof source.source_ref !== 'string' ||
            !boundRefs.has(source.source_ref) || Buffer.byteLength(source.source_ref, 'utf8') > 160 ||
            typeof source.label !== 'string' || !source.label.trim()) break
        originals.push({ ref: source.source_ref, title: source.label })
      }
      if (originals.length !== record.source_index.length) continue
      for (const source of [{ ref, title: typeof record.statement === 'string' && record.statement.trim()
        ? record.statement : ref }, ...originals]) {
        if (seenRefs.has(source.ref)) continue
        seenRefs.add(source.ref)
        const kind = source.ref.split(':', 1)[0]!
        sources.push({ title: source.title, kind, entity_type: kind, entity_id: source.ref,
          evidence_ids: [source.ref], tool, purpose: 'result' })
      }
      continue
    }
    addRecordSource(record, boundRecordRef(record, boundRefs))
    // Context entries of an event are read records of their own, bound by the same provenance.
    // The overview of a person holds the same entries, and beside them what is open.
    const person = asRecord(record.overview), context = asRecord(record.preparation) ?? asRecord(person?.recent)
    const listed = (value: unknown) => (Array.isArray(value) ? value : []).map(item => asRecord(item)?.record ?? item)
    for (const entry of [asRecord(person?.last_contact)?.record, ...Object.values(asRecord(person?.open) ?? {}).flatMap(part => listed(asRecord(part)?.items)),
      ...listed(context?.items), asRecord(context?.notices)?.newest, ...listed(context?.earlier_mails), ...listed(asRecord(context?.open_tasks)?.items), ...listed(context?.known)])
      if (asRecord(entry)) addRecordSource(asRecord(entry)!, asRecord(entry)!.ref)
    // So do the entries of the page about everything that is new, area by area.
    const news = asRecord(record.news), mail = asRecord(news?.mail)
    for (const list of [mail?.own, mail?.bulk, news?.appointments, ...listed(asRecord(news?.tasks)?.boards), news?.knowledge, news?.chats, news?.files, news?.notes, news?.people])
      for (const entry of listed(asRecord(list)?.items)) if (asRecord(entry)) addRecordSource(asRecord(entry)!, asRecord(entry)!.ref)
    if (asRecord(meta)?.query_shape !== 'current_state.open_and_new') continue
    for (const key of ['topics', 'waiting_on_you', 'background_texts', 'knowledge_changes', 'tool_attempts']) {
      const rows = asRecord(record[key])?.records
      if (!Array.isArray(rows)) continue
      for (const value of rows) {
        const row = asRecord(value)
        if (!row) continue
        if (key === 'tool_attempts') {
          if (Array.isArray(row.evidence_refs)) {
            for (const evidenceRef of row.evidence_refs) addRecordSource(row, evidenceRef)
          }
        } else {
          addRecordSource(row, boundRecordRef(row, boundRefs))
        }
      }
    }
  }
  const due = asRecord(asRecord(rootMeta)?.preparation)?.due_tasks
  for (const entry of Array.isArray(due) ? due : []) if (asRecord(entry)) addRecordSource(asRecord(entry)!, asRecord(entry)!.ref)
  return sources
}

