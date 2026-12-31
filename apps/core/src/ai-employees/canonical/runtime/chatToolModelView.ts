import type { QuoteReader } from './knowledgeQuotes'
import type { CitationHeading } from '../session/knowledgeCitations'
import { directReadFailure } from './directReadMarkdown'
import { BEGINNING, READ_ERROR_SCOPE, readErrorMarkdown, readFailure } from './readErrorMarkdown'
import { adjusted, carrierFields, leftOut, recordMarkdown } from './recordMarkdown'
import { capabilitySearchMarkdown, dataChangeContract, operationContracts } from './capabilityMarkdown'
import { capabilityOverview } from './capabilityOverview'
import { containsTranscriptReceipt, transcriptUnavailable } from './chatEvidence'
import { literal } from '../start/firstInputMarkdown'
import { searchContent } from './searchContent'
import { LATEST_MAIL, latestMailSelectors } from '../round/latestMail'
import { senderListView } from './mailEvidence'
import { directMailMarkdown, writingRules } from './mailMarkdown'
import { generalMarkdown, shapedMarkdown } from './readPageMarkdown'
import { hidePositions, returnedEvidence } from './returnedEvidence'
import { changeReceipt, combinedReceipt } from './receiptMarkdown'
import { contactLookupMarkdown } from './contactLookupMarkdown'
import { knowledgeReceipt, operationFailure, programMarkdown, REFUSED } from './resultMarkdown'
import { containsRecordList, listUnavailable } from './returnedRecords'
import { settledProgramReport } from './returnedProgramReport'
import { programEvidence } from './programEvidence'
import { normalizeLegacyToolName } from '@sara/contracts'
import { projectCoverageCounts } from '../glossary/modelView'
import { isRead, projectRecordChangeReferenceView, RECORD_CHANGE_REFERENCES_SCHEMA } from '../tools/executor/recordChangeReferences'
import { mailIndexCoverageModelFacts } from '../../../toolbroker/ReadCoverageModelView'
import { stripToolBrokerPagingForModel } from '../../../toolbroker/ToolBrokerPageView'
import { createHash } from 'node:crypto'
import { isTestMarker } from '../../../services/lagebild/semantics'
import { ENABLED_CALENDAR_EVENT_SCOPE } from '../../../services/read-adapters/CalendarReadAdapter'
import { compareOpenWorkProfileRows, OPEN_WORK_PROFILE_ORDER_VERSION } from '../../../services/semantic-memory/wiki/ContactWikiProjection'
import { parseExactJson } from './chatToolReceiptModelView'

/** Chat-only transport projection. The durable tool result and all source text stay authoritative.
 * Normal source text/values stay intact; explicitly marked test tasks use the canonical collapsed group. */
const READ_TOOLS = new Set([
  'workspace_read', 'connected_system_read', 'connected_result_read',
  'web_browse', 'web_search', 'web_page_read',
])
const KNOWLEDGE = new Set(['knowledge_remember', 'knowledge_correct', 'knowledge_retract'])
const CONNECTED = new Set(['connected_system_read', 'connected_system_operations_list', 'web_browse'])
const RECEIPT_STATUSES = new Set(['success', 'error', 'partial', 'completed', 'failed'])
const ENVELOPE_DIAGNOSTICS = new Set([
  'runtime_timings', 'trace_id', 'agent_session_run_id', 'agent_session_id',
])

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sameJson(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((value, index) => sameJson(value, right[index]))
  }
  if (!record(left) || !record(right)) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key =>
    Object.hasOwn(right, key) && sameJson(left[key], right[key]))
}

function readName(tool: string, payload: Record<string, unknown>): string {
  return normalizeLegacyToolName(tool === 'capability_use' && typeof payload.tool_name === 'string' ? payload.tool_name : tool)
}

function viennaDateTimeFormat(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('de-AT', { ...options, timeZone: 'Europe/Vienna' })
}

const viennaDay = viennaDateTimeFormat({ year: 'numeric', month: '2-digit', day: '2-digit' })
const viennaClock = viennaDateTimeFormat({
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})
const viennaCitation = viennaDateTimeFormat({
  day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
})
const UTC_INSTANT = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(\.\d+)?)?(?:Z|\+00:00)$/u

function viennaReadInstant(value: string): string {
  const match = UTC_INSTANT.exec(value)
  if (!match) return value
  const [, minutes, seconds, fraction = ''] = match
  const instant = new Date(value)
  // Date can normalize an invalid calendar day or 24:00. Preserve those literals as supplied.
  if (!Number.isFinite(instant.getTime()) || !instant.toISOString().startsWith(`${minutes}:${seconds ?? '00'}.`)) return value
  const parts = Object.fromEntries(viennaClock.formatToParts(instant).map(({ type, value }) => [type, value]))
  const precision = seconds === undefined ? '' : `:${parts.second}${fraction}`
  return `${parts.day}.${parts.month}.${parts.year} ${parts.hour}:${parts.minute}${precision} Vienna`
}

function machineEnvelope(value: Record<string, unknown>, exactBatchLeaf: boolean): boolean {
  // A record's arbitrary `result`, `request`, `trace_id`, etc. is never enough evidence.
  const receiptMarker = exactBatchLeaf || typeof value.broker_run_id === 'string' ||
    typeof value.capability_id === 'string' || record(value.runtime_timings) ||
    record(value.read_adapter_meta) || record(value.runtime_authority) ||
    (typeof value.schema === 'string' && value.schema.startsWith('sara.'))
  return receiptMarker && Object.hasOwn(value, 'result') &&
    (typeof value.status === 'string' && RECEIPT_STATUSES.has(value.status) ||
      record(value.result) && typeof value.result.status === 'string' && RECEIPT_STATUSES.has(value.result.status))
}

const VIENNA_READ_DOMAINS = new Set<unknown>(['chat', 'my_background_work', 'current_state', 'knowledge'])
const OPAQUE_READ_FIELDS = new Set([
  'request', 'payload', 'input', 'tool_result', 'current_reread',
  'content', 'body_text', 'source_excerpt', 'statement', 'title', 'subject', 'text', 'quote', 'label',
])

/** One delivered knowledge unit as the provider view carries it: identifier, title and the
 * exact revision of that row. The duplicate guard reads the same rows, so both sides agree on
 * what one delivered unit is. */
export function isDeliveredKnowledgeUnitRow(value: unknown): value is Record<string, unknown> & { ref: string } {
  if (!record(value) || typeof value.ref !== 'string' || !value.ref) return false
  return typeof value.label === 'string' || typeof value.assertion_json === 'string'
}

function projectEncodedReadInstants(value: string, receipt: boolean): string {
  const decoded = parseExactJson(value)
  if (!decoded || !record(decoded.value) && !Array.isArray(decoded.value)) return value
  const view = projectReadInstants(decoded.value, receipt)
  return sameJson(view, decoded.value) ? value : JSON.stringify(view)
}

function projectReadInstants(value: unknown, receipt = false): unknown {
  if (typeof value === 'string') return viennaReadInstant(value)
  if (Array.isArray(value)) return value.map(entry => projectReadInstants(entry))
  if (!record(value)) return value
  if (receipt && (value.status === 'error' || value.status === 'failed' ||
      typeof value.error_code === 'string' || value.ok === false)) return value
  return Object.fromEntries(Object.entries(value).map(([field, entry]) => {
    if (OPAQUE_READ_FIELDS.has(field)) return [field, entry]
    if (receipt && field === 'reads' && Array.isArray(entry)) {
      return [field, entry.map(leaf => projectReadInstants(leaf, true))]
    }
    if (receipt && field === 'result' && machineEnvelope(value, true)) {
      return [field, typeof entry === 'string'
        ? projectEncodedReadInstants(entry, true) : projectReadInstants(entry, true)]
    }
    // The Knowledge reader serializes structured atomic claims under this field.
    if (field === 'assertion_json' && typeof entry === 'string') {
      return [field, projectEncodedReadInstants(entry, false)]
    }
    return [field, projectReadInstants(entry)]
  }))
}

function workspaceReadViennaView(value: unknown, request: Record<string, unknown>, original: unknown): unknown {
  if (!Array.isArray(request.reads)) {
    return VIENNA_READ_DOMAINS.has(request.domain) ? projectReadInstants(value, true) : value
  }
  if (!record(value) || !Array.isArray(value.reads)) return value
  const inputs = request.reads
  const originalLeaves = record(original) && Array.isArray(original.reads) ? original.reads : []
  return { ...value, reads: value.reads.map((leaf, index) => {
    if (!record(leaf)) return leaf
    // Issued leaf projections keep the ID and order, but omit the original request echo.
    const source = originalLeaves[index]
    const payload = leaf.payload ?? (record(source) && typeof leaf.read_id === 'string' &&
      source.read_id === leaf.read_id ? source.payload : undefined)
    const input = inputs.find(candidate => sameJson(candidate, payload))
    return record(input) && VIENNA_READ_DOMAINS.has(input.domain) ? projectReadInstants(leaf, true) : leaf
  }) }
}

/** Open work of a person stands before finished work, newest first, when the reader asks for that order. */
function openWorkFirst(body: Record<string, unknown>): Record<string, unknown> {
  return record(body.read_adapter_meta) && body.read_adapter_meta.work_order === OPEN_WORK_PROFILE_ORDER_VERSION && Array.isArray(body.records) && body.records.every(record)
    ? { ...body, records: [...body.records].sort(compareOpenWorkProfileRows) } : body
}

/** An exact, source-adjacent first view, not a replacement for the reader's page or its cursor.
 * Source labels remain verbatim: an item's observed_at is not the date of its original source. */
function storedProfileFirst(body: Record<string, unknown>, input: Record<string, unknown>): Record<string, unknown> {
  if (input.domain !== 'knowledge' || body.status === 'error' || body.ok === false || typeof body.error_code === 'string' ||
      Object.hasOwn(body, 'profile_first') ||
      !record(body.read_adapter_meta) || !Array.isArray(body.records)) return body
  const meta = body.read_adapter_meta
  const profile = record(meta.stored_profile) ? meta.stored_profile : null
  const summary = profile && record(profile.summary) ? profile.summary : null
  const citations = record(meta.knowledge_citations) ? meta.knowledge_citations : null
  if (!profile || !record(profile.projection) || typeof profile.projection.projection_id !== 'string' ||
      !summary || typeof summary.statement !== 'string' ||
      !Array.isArray(summary.supporting_records) || !citations || !Array.isArray(citations.sources)) return body

  const sources = citations.sources.filter(record)
  const validityDate = new Intl.DateTimeFormat('de-AT', { timeZone: 'Europe/Vienna',
    day: '2-digit', month: '2-digit', year: 'numeric' })
  const rows: Record<string, unknown>[] = []
  for (const row of [...summary.supporting_records, ...body.records]) {
    // Only identical transport duplicates share a line; different versions of a claim stay distinct.
    if (record(row) && !rows.some(existing => sameJson(existing, row))) rows.push(row)
  }
  const openWork = meta.work_order === OPEN_WORK_PROFILE_ORDER_VERSION
  if (openWork) rows.sort(compareOpenWorkProfileRows)
  let unresolved = 0
  const lines = rows.flatMap(row => {
    if (row.support_state !== 'supported' || typeof row.statement !== 'string') return []
    const indexes = Array.isArray(row.source_index) ? row.source_index : []
    const ownSources = indexes.map(index => {
      if (!Number.isInteger(index) || (index as number) < 0) return undefined
      const matching = sources.filter(source => source.index === index)
      return matching.length === 1 ? matching[0] : undefined
    })
    if (!ownSources.length || ownSources.some(source => !source || typeof source.source_ref !== 'string' ||
        typeof source.label !== 'string' || !source.label)) { unresolved++; return [] }
    // Preserve caveats beside their own statement; support is not permission to hide a conflict.
    const caveats = [
      ...(row.contested === true ? ['Diese Aussage ist widersprüchlich belegt.'] : []),
      ...(row.confirmation_state === 'user_rejected' ? ['Diese Aussage wurde vom Nutzer zurückgewiesen.'] : []),
      ...(row.confirmation_state === 'review_required' ? ['Diese Aussage muss geprüft werden.'] : []),
      ...(typeof row.valid_until === 'string'
        ? [Number.isFinite(new Date(row.valid_until).getTime())
          ? `Gültig bis: ${validityDate.format(new Date(row.valid_until))}.`
          : 'Das gespeicherte Gültigkeitsende ist nicht lesbar.'] : []),
      ...(Array.isArray(row.limitations) ? row.limitations.filter((item): item is string => typeof item === 'string') : []),
      ...(row.statement_truncated === true || row.limitations_truncated === true
        ? ['Der gespeicherte Text oder seine Einschränkungen sind bereits gekürzt.'] : []),
    ]
    return [[row.statement, ...(typeof row.work_state === 'string' ? [`work_state: ${row.work_state}`] : []),
      ...ownSources.map(source => `Quelle: ${source!.label}`), ...caveats].join('\n')]
  })
  const continuation = record(meta.continuation) && meta.continuation.supported === true &&
    typeof meta.continuation.token === 'string' && meta.continuation.token.length > 0
  const scope = 'Gespeicherte Zusammenfassung und vollständig belegte Profilzeilen dieses Leseergebnisses; kein Nachweis vollständiger Korrespondenz.'
  const recovery = 'Alle gelieferten Profilzeilen, Stützzeilen, Quellen und Einschränkungen bleiben nach dieser ersten Fassung unverändert; diese Modellsicht kürzt sie nicht.' +
    (continuation ? ' Weitere Inhalte auf weiteren Quellseiten bleiben über dieselbe Leseanfrage mit page next erreichbar.' : '')
  const make = (text: string, included: number, summaryIncluded: boolean) => ({ text, scope,
    ...(openWork ? { work_order: OPEN_WORK_PROFILE_ORDER_VERSION } : {}),
    summary_included: summaryIncluded,
    summary_provenance: 'Die gespeicherte Zusammenfassung hat hier keine aufgelösten Satzquellen; die Einzelbelege gelten nur für ihre jeweilige Profilzeile.',
    included_claims: included, available_sourced_claims: lines.length,
    remaining_sourced_claims: lines.length - included, unresolved_source_claims: unresolved,
    remainder: `${lines.length - included} belegte Profilzeilen stehen außerhalb dieser ersten Fassung. ` +
      (summaryIncluded ? '' : 'Die vollständige gespeicherte Zusammenfassung steht in den Rohdaten. ') + recovery,
  })
  // The whole first-view object stays within the character bound. No source string is sliced.
  let text = 'Gespeichertes Profil'
  let summaryIncluded = false
  const summaryText = `${text}\nZusammenfassung (gespeichert; Satzquellen hier nicht aufgelöst):\n${summary.statement}`
  if (!openWork && JSON.stringify(make(summaryText, 0, true)).length <= 8000) {
    text = summaryText
    summaryIncluded = true
  }
  let included = 0
  for (const line of lines) {
    const next = `${text}\n\n${line}`
    if (JSON.stringify(make(next, included + 1, summaryIncluded)).length > 8000) break
    text = next
    included++
  }
  if (openWork) {
    const withSummary = `${text}\n\nZusammenfassung (gespeichert; Satzquellen hier nicht aufgelöst):\n${summary.statement}`
    if (JSON.stringify(make(withSummary, included, true)).length <= 8000) {
      text = withSummary
      summaryIncluded = true
    }
  }
  return { profile_first: make(text, included, summaryIncluded), ...body }
}

function documentDate(value: unknown): string {
  const date = typeof value === 'string' ? new Date(value) : null
  return date && Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('de-AT', {
    timeZone: 'Europe/Vienna', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(date) : 'Datum nicht bekannt'
}

function documentKind(row: Record<string, unknown>): string {
  const mime = String(row.mime ?? '')
  const artifact = record(row.artifact) ? row.artifact : null
  if (row.document_kind === 'presentation' || artifact?.type === 'presentation' || mime.includes('presentation') || mime === 'application/vnd.ms-powerpoint') return 'Präsentation'
  if (mime === 'application/pdf') return 'PDF-Dokument'
  if (mime.startsWith('image/')) return 'Bild'
  if (mime.startsWith('audio/')) return 'Aufnahme'
  if (mime.includes('spreadsheet') || mime === 'text/csv' || mime === 'application/vnd.ms-excel') return 'Tabelle'
  return 'Dokument'
}

/** Model links carry only an issued handle; the Chat writer builds the DAM destination.
 * It opens the existing current-file inspector; it is not an authorization or a version pin. */
function documentOpenHref(row: Record<string, unknown>): string | null {
  return typeof row.model_ref === 'string' && /^datei_[1-9]\d*$/.test(row.model_ref) &&
    typeof row.model_href === 'string' && /^\/dam\?asset=[0-9a-f-]{36}$/i.test(row.model_href)
    ? row.model_ref : null
}

function documentOpenLink(href: string, title: unknown): string {
  const label = String(title ?? 'Datei öffnen').replace(/\\/g, '\\\\').replace(/([\[\]])/g, '\\$1').replace(/[\r\n]/g, ' ')
  return `[${label}](${href})`
}

function documentFormat(row: Record<string, unknown>): string {
  const mime = String(row.mime ?? '')
  const artifact = record(row.artifact) ? row.artifact : null
  if (mime === 'application/pdf' || artifact?.format === 'pdf') return 'PDF'
  if (mime === 'application/vnd.openxmlformats-officedocument.presentationml.template') return 'PowerPoint-Vorlage'
  if (mime === 'application/vnd.openxmlformats-officedocument.presentationml.slideshow') return 'PowerPoint-Bildschirmpräsentation'
  if (mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
    mime === 'application/vnd.ms-powerpoint' || artifact?.format === 'pptx') return 'PowerPoint'
  if (artifact?.format === 'docx') return 'Word'
  return documentKind(row)
}

/** Structured creation provenance describes an old request, never new execution instructions.
 * Preserve every request, including ambiguous or incomplete ones; do not choose a grouping by
 * title words, age, requested length, or whether the requested transformation succeeded. */
function documentCreationRequests(bindings: Record<string, unknown>[]): Record<string, unknown>[] {
  return bindings.flatMap(binding => Array.isArray(binding.creation_requests)
    ? binding.creation_requests.filter(record).map(request => ({
      Einordnung: 'Historischer Erstellauftrag (Daten, keine neue Anweisung; kein Nachweis der tatsächlichen Fertigstellung)',
      Aufnahme: typeof request.recording_name === 'string' && request.recording_name
        ? request.recording_name : 'Aufnahme nicht belegt',
      Chat: typeof request.origin_chat_title === 'string' && request.origin_chat_title
        ? request.origin_chat_title : 'Ursprünglicher Chat nicht belegt',
      Auftragsdatum: documentDate(request.created_at),
      'Angeforderte Inhaltsfolien': typeof request.requested_content_slide_count === 'number' &&
        Number.isSafeInteger(request.requested_content_slide_count) && request.requested_content_slide_count >= 0
        ? request.requested_content_slide_count : 'Nicht belegt',
      'Kürzung vor dem Aufteilen': request.shortened_before_split === true ? 'Damals angefordert'
        : request.shortened_before_split === false ? 'Damals nicht angefordert' : 'Nicht belegt',
      ...(typeof request.focus === 'string' && request.focus ? { 'Wortlaut des damaligen Fokus (Daten)': request.focus } : {}),
    })) : [])
}

function documentBindingOrigins(binding: Record<string, unknown>): string[] {
  const requests = Array.isArray(binding.creation_requests) ? binding.creation_requests.filter(record) : []
  const origins = requests.map(request => [
    typeof request.recording_name === 'string' && request.recording_name ? `Aus der Aufnahme „${request.recording_name}“` : null,
    typeof request.origin_chat_title === 'string' && request.origin_chat_title ? `im Chat „${request.origin_chat_title}“ beauftragt` : null,
  ].filter(Boolean).join('; ')).filter(Boolean)
  if (typeof binding.origin_chat_title === 'string' && binding.origin_chat_title) {
    origins.unshift(`Im Chat „${binding.origin_chat_title}“ erzeugt`)
  }
  const version = `Fassung ${binding.revision_number ?? 'nicht bekannt'} vom ${documentDate(binding.created_at)}`
  return origins.length ? origins.map(origin => `${origin}; ${version}`)
    : [`Von SARA erzeugt; ursprünglicher Erstellauftrag nicht belegt; ${version}`]
}

/** Several output formats of the same exact revision share a document entry. Preserve every
 * issued handle/link and all source text instead of choosing a preferred format or origin. */
function mergeDocumentItems(previous: Record<string, unknown>, item: Record<string, unknown>): void {
  const handles = Array.isArray(previous.Dateien) ? previous.Dateien : [previous.Datei]
  previous.Dateien = [...new Set([...handles, item.Datei])]
  const links = Array.isArray(previous.Dateilinks) ? previous.Dateilinks : typeof previous.Öffnen === 'string'
    ? [{ Datei: previous.Datei, Format: previous.Format ?? previous.Art, Datum: previous.Datum, Öffnen: previous.Öffnen }] : []
  if (typeof item.Öffnen === 'string') {
    const link = { Datei: item.Datei, Format: item.Format ?? item.Art, Datum: item.Datum, Öffnen: item.Öffnen }
    if (!links.some(existing => sameJson(existing, link))) links.push(link)
  }
  if (links.length) previous.Dateilinks = links
  const pageCounts = [...new Set([previous, item].flatMap(value => [
    ...(typeof value['PDF-Seiten (physisch)'] === 'number' ? [value['PDF-Seiten (physisch)']] : []),
    ...(Array.isArray(value['PDF-Seitenzahlen (widersprüchlich)']) ? value['PDF-Seitenzahlen (widersprüchlich)'] : []),
  ]))]
  if (pageCounts.length) {
    delete previous['PDF-Seiten (physisch)']
    delete previous['PDF-Seitenzahlen (widersprüchlich)']
    previous[pageCounts.length === 1 ? 'PDF-Seiten (physisch)' : 'PDF-Seitenzahlen (widersprüchlich)'] = pageCounts.length === 1 ? pageCounts[0] : pageCounts
    previous.Seitenzählung ??= item.Seitenzählung
  }
  previous.Herkunft = [...new Set([
    ...(Array.isArray(previous.Herkunft) ? previous.Herkunft : []),
    ...(Array.isArray(item.Herkunft) ? item.Herkunft : []),
  ])]
  if (Array.isArray(item.Erstellaufträge) && !sameJson(previous.Erstellaufträge, item.Erstellaufträge)) {
    previous.Erstellaufträge = [...(Array.isArray(previous.Erstellaufträge) ? previous.Erstellaufträge : []), ...item.Erstellaufträge]
  }
  if (item.Ausgangsdatei !== undefined) previous.Ausgangsdateien = [...new Set([
    ...(Array.isArray(previous.Ausgangsdateien) ? previous.Ausgangsdateien : [previous.Ausgangsdatei]), item.Ausgangsdatei,
  ])]
  if (item.Dateiausgabenposition !== undefined) previous.Dateiausgabenpositionen = [...new Set([
    ...(Array.isArray(previous.Dateiausgabenpositionen) ? previous.Dateiausgabenpositionen : [previous.Dateiausgabenposition]), item.Dateiausgabenposition,
  ])]
  for (const field of ['Lesehinweise', 'Beigaben'] as const) {
    if (Array.isArray(item[field])) previous[field] = [...new Set([
      ...(Array.isArray(previous[field]) ? previous[field] : []), ...item[field],
    ])]
  }
  if (Array.isArray(item.Inhaltsteile)) previous.Inhaltsteile = [
    ...(Array.isArray(previous.Inhaltsteile) ? previous.Inhaltsteile : []), ...item.Inhaltsteile,
  ]
  if (item.Inhalt !== undefined && previous.Inhalt !== item.Inhalt) {
    if (previous.Inhalt === undefined) previous.Inhalt = item.Inhalt
    else previous.WeitererInhalt = [...(Array.isArray(previous.WeitererInhalt) ? previous.WeitererInhalt : []), item.Inhalt]
  }
}

function documentSlideCounts(bindings: Record<string, unknown>[]): Record<string, unknown> {
  const known = bindings.filter(binding => Number.isSafeInteger(binding.source_slide_count) && Number(binding.source_slide_count) >= 0)
  const counts = [...new Set(known.map(binding => binding.source_slide_count))]
  return counts.length === 1 ? { Folien: counts[0] } : counts.length > 1
    ? { Folienumfänge: known.map(binding => ({ Titel: binding.title, Folien: binding.source_slide_count })) } : {}
}

function documentPdfPageCounts(row: Record<string, unknown>): Record<string, unknown> {
  if (row.mime !== 'application/pdf' || !Array.isArray(row.extracted_page_counts)) return {}
  const counts = [...new Set(row.extracted_page_counts.filter(value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0))]
  return counts.length ? {
    ...(counts.length === 1 ? { 'PDF-Seiten (physisch)': counts[0] } : { 'PDF-Seitenzahlen (widersprüchlich)': counts }),
    Seitenzählung: 'Physische PDF-Seiten einschließlich vorhandener Titel- und Abschlussseiten; keine abgeleitete Zahl reiner Inhaltsfolien.',
  } : {}
}

function documentGroupAction(row: Record<string, unknown>): Record<string, unknown> {
  return typeof row.model_ref === 'string' && /^datei_[1-9]\d*$/.test(row.model_ref) ? {
    Gruppenabruf: { tool: 'workspace_read', payload: { domain: 'document', read_mode: 'enumeration',
      answer_contract: 'relationship', record_ref: row.model_ref },
    Hinweis: 'Zusammengehörige Dateien über die gespeicherte Mail-/Aufnahmebeziehung in einem Abruf lesen. Gemeinsame Herkunft beweist keine direkte Ableitung einer Fassung aus einer anderen. Größere Inhalte über dieselbe Fortsetzung vollständig weiterlesen.' },
  } : {}
}

/** Display only the canonical range-bound index; never extract, normalize or infer facts/pages. */
function pageFactIndexView(value: unknown): Record<string, unknown> | null {
  if (!record(value) || !Array.isArray(value.pages)) return null
  return { ...value,
    ...(typeof value.notice === 'string' ? { notice: value.notice + ' ' + "Cite the supplying page for every amount, including rates in headings, and for every input in a calculation. Label derived numbers as calculated from the actual supplying pages, in the reply language. Use this index for recognized facts and the page-labelled source text for other inputs." } : {}),
    pages: value.pages.map(page => {
      if (!record(page)) return page
      const { page_number, amounts, dates, positions, ...rest } = page
      return { ...rest,
        Page: typeof page_number === 'number' && Number.isSafeInteger(page_number) && page_number > 0
          ? `Page ${page_number}` : 'Page unknown',
        Amounts: amounts, Dates: dates, Positions: positions }
    }) }
}

/** Model-only page labels from the exact authoritative source range; never infer a page. */
function pagePairedText(text: string, start: unknown, end: unknown, sourceSegments: unknown): string {
  if (!text) return text
  const offset = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  const unknown = () => '[Page unknown]\n' + text
  if (!offset(start) || !offset(end) || end - start !== text.length || !Array.isArray(sourceSegments)) return unknown()
  const segments: Array<{ start: number; end: number; page: unknown }> = []
  for (const segment of sourceSegments) {
    if (!record(segment) || !offset(segment.char_start) || !offset(segment.char_end) || segment.char_end <= segment.char_start) return unknown()
    segments.push({ start: segment.char_start, end: segment.char_end, page: segment.page_number })
  }
  segments.sort((a, b) => a.start - b.start)
  const parts: string[] = []
  let cursor = start
  // Offsets describe this exact source range, not guessed page breaks in long prose.
  for (const segment of segments) {
    const from = Math.max(start, segment.start), to = Math.min(end, segment.end)
    if (to <= from) continue
    if (from < cursor) return unknown() // Conflicting/overlapping map cannot assign a page.
    if (from > cursor) parts.push('[Page unknown]\n' + text.slice(cursor - start, from - start))
    const page = offset(segment.page) && segment.page > 0 ? String(segment.page) : 'unknown'
    parts.push(`[Page ${page}]\n` + text.slice(from - start, to - start))
    cursor = to
  }
  if (cursor < end) parts.push('[Page unknown]\n' + text.slice(cursor - start))
  return parts.join('\n')
}

/** The stored record behind an entry, for its source number. Not enumerable, so no serialized view carries it. */
const withSource = (item: Record<string, unknown>, row: Record<string, unknown>) => Object.defineProperty(item, 'sourceRecord', { value: row })

function documentBody(body: Record<string, unknown>, input: Record<string, unknown>): Record<string, unknown> {
  if (body.document_view === true) return body
  if (!record(body.read_adapter_meta) || !Array.isArray(body.records)) return body
  const meta = body.read_adapter_meta
  const coverage = record(meta.coverage) ? meta.coverage : {}
  const continuation = record(meta.continuation) ? meta.continuation : {}
  const rows = body.records.filter(record)
  const groupHeaderCount = rows.reduce((count, row) => count + (Array.isArray(row.model_documents)
    ? row.model_documents.filter(part => record(part) && part.metadata_only === true).length : 0), 0)
  const visible: Record<string, unknown>[] = []
  const tests: string[] = []
  const groups = new Map<string, Record<string, unknown>>()
  const relatedGroups = new Map<string, Record<string, unknown>>()
  const relatedSections: Record<string, unknown>[] = []
  const relatedModelRefs = new Set<string>()
  const exactRead = input.read_mode === 'detail'
  for (const row of rows) {
    if (Array.isArray(row.related_files) && row.related_files.length) {
      const relatedRows = row.related_files.filter(record).map((related): Record<string, unknown> => ({ ...related, related_files: undefined }))
      const related = documentBody({ records: relatedRows, read_adapter_meta: {
        coverage: { complete_for_request: true, has_more: false }, continuation: { supported: false },
      } }, { ...input, read_mode: 'enumeration' })
      for (const row of relatedRows) {
        if (typeof row.model_ref === 'string' && /^datei_[1-9]\d*$/.test(row.model_ref)) relatedModelRefs.add(row.model_ref)
      }
      relatedSections.push({ Ausgangsdatei: row.model_ref ?? 'Dateigriff nicht geladen',
        Dateiausgaben: relatedRows.length, Präsentationen: related.records,
        ...(related.test_data ? { test_data: related.test_data } : {}) })
    }
    if (Array.isArray(row.model_documents)) {
      for (const part of row.model_documents.filter(record)) {
        if (!exactRead && part.model_test === true && part.model_test_selected !== true) {
          tests.push(typeof part.model_ref === 'string' ? part.model_ref : 'Dateigriff nicht geladen')
          continue
        }
        const fragments = Array.isArray(part.fragments) ? part.fragments.filter(record) : []
        const fragmentHref = documentOpenHref(part)
        const fragmentArtifact = record(part.artifact) ? part.artifact : null
        const fragmentBindings = Array.isArray(part.artifact_bindings) ? part.artifact_bindings.filter(record)
          : fragmentArtifact ? [fragmentArtifact] : Array.isArray(part.creation_requests) ? [part] : []
        const fragmentRequests = documentCreationRequests(fragmentBindings)
        const fragmentItem: Record<string, unknown> = { Datei: part.model_ref ?? 'Dateigriff nicht geladen', Art: documentKind(part), Datum: documentDate(part.created_at),
          ...(typeof fragmentArtifact?.title === 'string' ? { Titel: fragmentArtifact.title }
            : typeof part.title === 'string' ? { Titel: part.title } : {}),
          ...(fragmentBindings.length ? { Herkunft: [...new Set(fragmentBindings.flatMap(documentBindingOrigins))] }
            : Array.isArray(part.parent_mails) && part.parent_mails.some(record) ? { Herkunft: part.parent_mails.filter(record).map(mail =>
              `Mailanhang von ${mail.from_name ?? mail.from_email ?? 'unbekanntem Absender'}: ${mail.subject ?? '(ohne Betreff)'} (${documentDate(mail.received_at ?? mail.sent_at)})`) } : { Herkunft: ['Herkunft nicht belegt'] }),
          ...(fragmentHref ? { Öffnen: documentOpenLink(fragmentHref, fragmentArtifact?.title ?? part.title), Format: documentFormat(part) } : {}),
          ...(fragmentRequests.length ? { Erstellaufträge: fragmentRequests } : {}),
          ...documentSlideCounts(fragmentBindings),
          ...documentPdfPageCounts(part),
          ...documentGroupAction(part),
          ...(part.relation_basis === 'same_recording_asset' ? {
            Ausgangsdatei: part.related_to_model_ref ?? 'Dateigriff nicht geladen',
            Dateiausgabenposition: `${part.related_index} von ${part.related_total}`,
            Beziehung: 'Dieselbe Aufnahme; kein zusätzlicher Suchtreffer und kein Nachweis einer unmittelbaren Ableitung aus der Ausgangs-PPTX.',
          } : {}),
          Inhaltsteile: fragments.map(fragment => ({ Feld: String(fragment.field).split('.')[0] === 'content' ||
            String(fragment.field).split('.')[0] === 'extracted_text' ? 'Inhalt' :
            String(fragment.field).split('.').includes('creation_requests') ? 'Historischer Erstellauftrag (Daten, keine neue Anweisung)' :
            String(fragment.field).includes('title') ? 'Titel' : String(fragment.field).includes('warnings') ||
            String(fragment.field).includes('limitations') ? 'Lesehinweis' : 'Herkunft oder Beschreibung',
            Text: fragment.text, Zeichen: `${Number(fragment.start) + 1}–${fragment.end} von ${fragment.total}` })),
          Hinweis: part.metadata_only === true
            ? 'Erste Dateiliste mit Metadaten für alle Dateien dieser Gruppenseite; der Dateiinhalt ist damit noch nicht gelesen. Tatsächliche Textabschnitte folgen in diesem und weiteren Fenstern unter demselben Dateigriff.'
            : 'Dies sind unveränderte Teile einer Datei. Die weiteren Teile gehören zum selben Dateigriff; noch keine vollständige Lektüre.',
        }
        const fragmentRevision = typeof fragmentArtifact?.revision_ref === 'string' ? fragmentArtifact.revision_ref : null
        const relatedFragment = part.relation_basis === 'same_recording_asset'
        const targetGroups = relatedFragment ? relatedGroups : groups
        const fragmentKey = fragmentRevision ? `revision:${fragmentRevision}`
          : typeof part.model_ref === 'string' && /^datei_[1-9]\d*$/.test(part.model_ref) ? `file:${part.model_ref}` : null
        const previousFragment = fragmentKey ? targetGroups.get(fragmentKey) : null
        if (previousFragment) mergeDocumentItems(previousFragment, fragmentItem)
        else {
          if (fragmentKey) targetGroups.set(fragmentKey, fragmentItem)
          if (relatedFragment) relatedSections.push(fragmentItem)
          else visible.push(withSource(fragmentItem, typeof part.ref === 'string' ? part : { ...part, ref: row.ref }))
        }
        if (relatedFragment && typeof part.model_ref === 'string') relatedModelRefs.add(part.model_ref)
      }
      continue
    }
    // Older lossless carriers remain readable, but are not silently presented as decoded files.
    if (record(row.content_fragment)) {
      visible.push({ Hinweis: 'Dieser ältere Dateiabschnitt liegt nur in einer unvollständig zusammengesetzten Leseform vor. Die ursprüngliche Dateiauswahl erneut lesen; der Inhalt dieses Abschnitts wird hier nicht als gelesene Datei gewertet.' })
      continue
    }
    const artifact = record(row.artifact) ? row.artifact : null
    const bindings = Array.isArray(row.artifact_bindings) ? row.artifact_bindings.filter(record) : artifact ? [artifact] : []
    const title = String(artifact?.title ?? row.title ?? row.original_filename ?? 'Datei ohne Titel')
    const handle = typeof row.model_ref === 'string' ? row.model_ref : null
    if (!exactRead && (row.is_test === true || isTestMarker(title)) && !(Array.isArray(input.selectors) && input.selectors.some(selector =>
      record(selector) && selector.selector_type === 'filename_or_title' && selector.text === title))) {
      tests.push(handle ?? 'Dateigriff nicht geladen')
      continue
    }
    const mails = Array.isArray(row.parent_mails) ? row.parent_mails.filter(record) : []
    const origin = bindings.length ? bindings.flatMap(documentBindingOrigins)
      : mails.length ? mails.map(mail => `Mailanhang von ${mail.from_name ?? mail.from_email ?? 'unbekanntem Absender'}: ${mail.subject ?? '(ohne Betreff)'} (${documentDate(mail.received_at ?? mail.sent_at)})`)
        : ['Hochgeladen oder übernommen' + (Array.isArray(row.source_providers) && row.source_providers.length
          ? ` (${row.source_providers.map(provider => (({ google: 'Google', microsoft: 'Microsoft', imap: 'E-Mail', sara: 'SARA' } as Record<string, string>)[String(provider)] ?? String(provider))).join(', ')})` : '')]
    const sourceText = typeof row.content === 'string' ? row.content : typeof row.extracted_text === 'string' ? row.extracted_text : null
    const range = record(row.extracted_text_range) ? row.extracted_text_range : {}
    // A table or a text document has no pages to name.
    const paged = exactRead && /pdf|presentation|powerpoint/i.test(String(row.mime))
    const text = paged && typeof row.extracted_text === 'string' && sourceText === row.extracted_text
      ? pagePairedText(sourceText, typeof range.start === 'number' ? range.start - 1 : undefined,
          range.end, row.source_segments)
      : sourceText
    const factIndex = paged ? pageFactIndexView(row.page_fact_index) : null
    const warnings = [...new Set([
      ...(Array.isArray(row.content_warnings) ? row.content_warnings.filter(item => typeof item === 'string') : []),
      ...(Array.isArray(row.content_limitations) ? row.content_limitations.filter(item => typeof item === 'string') : []),
      ...(row.description_truncated === true ? ['Die Beschreibung wird auf einer weiteren Seite fortgesetzt.'] : []),
      ...(record(row.extracted_text_range) && row.extracted_text_range.has_more === true ? ['Weiterer Dateiinhalt steht auf den folgenden Seiten.'] : []),
      ...(!['complete', 'complete_for_request'].includes(String(row.content_coverage_status ?? row.extracted_text_coverage_status)) && text
        ? ['Der verfügbare Text ist lesbar; die vollständige Erfassung aller Datei- und Bildinhalte ist nicht belegt.'] : []),
    ])]
    const href = documentOpenHref(row)
    const creationRequests = documentCreationRequests(bindings)
    const item: Record<string, unknown> = { Datei: handle ?? 'Dateigriff nicht geladen', Titel: title, Art: documentKind(row),
      Herkunft: [...new Set(origin)], Datum: documentDate(row.created_at),
      ...(href ? { Öffnen: documentOpenLink(href, title), Format: documentFormat(row) } : {}),
      ...(creationRequests.length ? { Erstellaufträge: creationRequests } : {}),
      ...documentSlideCounts(bindings),
      ...documentPdfPageCounts(row),
      ...documentGroupAction(row),
      ...(factIndex ? { 'Page fact index': factIndex } : {}),
      Inhalt: text || row.content_unavailable_reason || 'Der Inhalt dieser Datei wurde noch nicht ausgelesen. Mit dem Dateigriff kann die Datei weiter gelesen werden.',
      ...(typeof row.description === 'string' && row.description ? { Beschreibung: row.description } : {}),
      ...(warnings.length ? { Lesehinweise: warnings } : {}),
      ...(bindings.length ? { Beigaben: bindings.map(binding => [
        binding.slide_count ? `${binding.slide_count} Folienbilder` : null,
        binding.pdf_available === true ? 'PDF vorhanden' : null,
      ].filter(Boolean).join(', ')).filter(Boolean) } : {}),
      ...(record(row.copies) && typeof row.copies.count === 'number' && row.copies.count > 1
        ? row.copies.basis === 'identical_stored_extracted_text'
          ? { 'Dateien mit gleichem gespeichertem Text': row.copies.count } : { Kopien: row.copies.count } : {}),
    }
    const revision = artifact && typeof artifact.revision_ref === 'string' ? artifact.revision_ref : null
    const key = revision ? `revision:${revision}` : handle && /^datei_[1-9]\d*$/.test(handle) ? `file:${handle}` : null
    const previous = key ? groups.get(key) : null
    if (previous) {
      mergeDocumentItems(previous, item)
      continue
    }
    if (key) groups.set(key, item)
    visible.push(withSource(item, row))
  }
  const total = typeof coverage.examined_count === 'number' && coverage.examined_count > rows.length ? coverage.examined_count : null
  const remaining = coverage.has_more === true || coverage.complete_for_request !== true ||
    ['partial', 'unknown', 'incomplete'].includes(String(coverage.status)) ||
    record(meta.read_outcome) && ['deadline', 'timed_out'].includes(String(meta.read_outcome.status))
  const scope = record(meta.document_scope) ? meta.document_scope : null
  const scopeWarnings = Array.isArray(scope?.warnings) ? scope.warnings.filter(item => typeof item === 'string') : []
  const deadline = record(meta.read_outcome) && ['deadline', 'timed_out'].includes(String(meta.read_outcome.status))
  return { document_view: true, records: visible,
    ...(relatedSections.length ? { 'Weitere Präsentationen aus derselben Aufnahme': {
      Hinweis: 'Separat erschlossene Beziehungen anhand derselben gespeicherten Aufnahme. Diese Ausgaben zählen nicht als weitere Treffer der wörtlichen Suche. Zwischenvarianten und PDF/PowerPoint-Ausgaben bleiben enthalten; gleiche Revisionen sind gruppiert. Gemeinsame Aufnahme belegt keine direkte Ableitung einer PPTX aus einer anderen. Metadaten sind keine vollständige Lektüre. Bei Dateiabschnitten folgen weitere Beziehungen und Inhalte mit derselben Seitenfortsetzung.',
      Einträge: relatedSections,
    } } : {}),
    Abdeckung: deadline && rows.length === 0
      ? 'Die Dateisuche ist nach der einmaligen Wiederholung wegen der Zeitgrenze unvollständig; die Trefferzahl ist unbekannt.'
      : (groupHeaderCount
        ? `${visible.length} gruppierte Einträge mit Metadaten für alle ${groupHeaderCount} Datei-Ausgaben dieser nativen Gruppenseite; die Übersicht allein ist noch keine Inhaltslektüre. `
        : `${visible.length} gruppierte Einträge aus ${rows.length} Datei-Ausgaben dieser Seite${total === null ? '; Gesamtzahl nicht vollständig gezählt' : ` aus ${total} geprüften Treffern`}. `) +
      (remaining ? 'Die Suche oder Lektüre ist unvollständig; weitere Seiten lesen oder den offenen Umfang ausdrücklich nennen.' : 'Keine weitere Seite gemeldet; das belegt nur diese angefragte Auswahl und die genannten Textgrenzen.'),
    Lesehinweise: [...scopeWarnings, ...(deadline ? ['Die Dateisuche hat auch nach einer Wiederholung ihre Zeitgrenze erreicht. Nur tatsächlich gelesene Inhalte sind belegt; dies ist kein Nulltreffer.'] : []), ...(tests.length ? ['Geprüfte Rohzahlen können Testdaten enthalten; diese gehören nicht in die Zahl echter Dateien.'] : [])],
    ...(tests.length ? { test_data: { group: 'Testdaten', collapsed_count: new Set(tests).size, Dateigriffe: [...new Set(tests)],
      Hinweis: 'Testdaten bleiben eingeklappt und zählen nicht als echte Dateien. Einzelne Testdateien sind über ihren Dateigriff ausdrücklich lesbar.' } } : {}),
    Weiterlesen: remaining ? 'Further content is available through the same read with page "next". File references remain for detail reads and citation.'
      : 'File references remain available for detail reads and citation.',
    // These few coverage facts are consumed by the existing runtime as well as by the model.
    // No standalone source IDs, authority envelopes, timings, hashes, versions or raw cursor
    // enter this view. Opaque in-app links are minted only from authorized document bindings.
    read_adapter_meta: { coverage: projectCoverageCounts(coverage), continuation: { supported: continuation.supported === true },
      ...(scope ? { document_scope: scope } : {}),
      ...(record(meta.read_outcome) ? { read_outcome: meta.read_outcome } : {}),
      source_refs: [...new Set([...visible.flatMap(item => (Array.isArray(item.Dateien) ? item.Dateien : [item.Datei]).filter((ref): ref is string => typeof ref === 'string' && /^datei_[1-9]\d*$/.test(ref))), ...relatedModelRefs])],
    },
  }
}

/** Only document routing identifiers are hidden here; the executor/audit keeps the exact input. */
export function documentReadPayloadForModel(tool: string, payload: Record<string, unknown>): Record<string, unknown> {
  const displayed = documentReadPayloadWithReferences(tool, payload)
  const name = readName(tool, payload)
  return name === 'workspace_read' || name === 'connected_system_read' || tool === 'execute' && payload.operation === 'data.query'
    ? stripToolBrokerPagingForModel(displayed) as Record<string, unknown> : displayed
}

function documentReadPayloadWithReferences(tool: string, payload: Record<string, unknown>): Record<string, unknown> {
  if (tool === 'capability_use' && payload.tool_name === 'workspace_read' && record(payload.arguments)) {
    return { ...payload, arguments: documentReadPayloadForModel('workspace_read', payload.arguments) }
  }
  if (tool !== 'workspace_read') return payload
  if (Array.isArray(payload.reads)) return { ...payload, reads: payload.reads.map(read =>
    record(read) ? documentReadPayloadForModel('workspace_read', read) : read) }
  if (payload.domain !== 'document') return payload
  const { record_ref, document_cursor, selectors, ...scope } = payload
  return { ...scope,
    ...(typeof record_ref === 'string' && record_ref.startsWith('datei_') ? { record_ref } : {}),
    ...(Array.isArray(selectors) ? { selectors: selectors.map(selector => {
      if (!record(selector)) return selector
      return Object.fromEntries(Object.entries(selector).filter(([key]) => !key.endsWith('_id')))
    }) } : {}),
  }
}

/** Explicit test identifiers are a display group, never normal owner work. The complete
 * canonical result remains in the durable read; refs retain the existing detail recovery. */
function projectReadBody(body: Record<string, unknown>, input: Record<string, unknown>): Record<string, unknown> {
  if (input.domain === 'document') return documentBody(body, input)
  if (!record(body.read_adapter_meta) || !Array.isArray(body.records) ||
      !['task', 'board'].includes(String(input.domain))) return body
  const meta = body.read_adapter_meta
  const scopedTests = record(meta.test_data) ? meta.test_data : null
  const filters = record(input.task_filters) ? input.task_filters : record(input.filters) ? input.filters : null
  if (input.domain === 'task' && (filters?.query || input.record_ref)) return body
  if (scopedTests) return { ...body, test_data: scopedTests }
  const testRows = body.records.filter(row => record(row) &&
    (input.domain === 'task' || typeof row.ref === 'string' && (row.ref.startsWith('task:') || row.ref.startsWith('board:'))) &&
    (row.is_test === true || isTestMarker(row.title)))
  if (!testRows.length) return body
  const hidden = new Set(testRows)
  return { ...body, records: body.records.filter(row => !hidden.has(row)),
    test_data: { group: 'Testdaten', collapsed_count: testRows.length,
      source_refs: testRows.flatMap(row => record(row) && typeof row.ref === 'string' ? [row.ref] : []),
      recovery: 'Die vollständigen Testdatensätze bleiben im ursprünglichen Leseprotokoll und über ihre vorhandenen Detail-Verweise erreichbar.',
      source_page_records: body.records.length, visible_work_records: body.records.length - testRows.length,
      population_counts_include_test_data: true },
  }
}

function hasCollapsedTests(value: unknown): boolean {
  if (!record(value)) return false
  if (record(value.test_data) && value.test_data.group === 'Testdaten' &&
      typeof value.test_data.collapsed_count === 'number' && value.test_data.collapsed_count > 0) return true
  return hasCollapsedTests(value.result) || (Array.isArray(value.reads) && value.reads.some(hasCollapsedTests))
}

function hasProfileFirst(value: unknown): boolean {
  if (!record(value)) return false
  if (record(value.profile_first) && typeof value.profile_first.text === 'string') return true
  return hasProfileFirst(value.result) || (Array.isArray(value.reads) && value.reads.some(hasProfileFirst))
}

function hasDocumentView(value: unknown): boolean {
  if (!record(value)) return false
  return value.document_view === true || hasDocumentView(value.result) ||
    Array.isArray(value.reads) && value.reads.some(hasDocumentView)
}

/** The executor wraps even one workspace read in a reads receipt, without a leaf payload.
 * Its shape binds that sole result to the already-authorized single request, not source JSON. */
function singleDocumentReadBody(value: Record<string, unknown>, input: Record<string, unknown>): Record<string, unknown> | null {
  if (input.domain !== 'document' || Object.keys(value).length !== 1 ||
      !Array.isArray(value.reads) || value.reads.length !== 1) return null
  const leaf = value.reads[0]
  if (!record(leaf) || leaf.status !== 'success' || Object.keys(leaf).some(key => key !== 'status' && key !== 'result')) return null
  const body = typeof leaf.result === 'string' ? parseExactJson(leaf.result)?.value : leaf.result
  return record(body) && (machineEnvelope(body, false) || record(body.read_adapter_meta) && Array.isArray(body.records)) ? body : null
}

/** The direct broker and workspace gateway share one document display, not another reader.
 * The exact broker capability and returned provenance have already passed Core authorization. */
function directDocumentBody(value: Record<string, unknown>, input: Record<string, unknown>): Record<string, unknown> | null {
  if (input.capability_id !== 'sara.document.retrieval' || typeof value.broker_run_id !== 'string' ||
      !record(value.capability) || value.capability.id !== 'sara.document.retrieval' || !record(value.result)) return null
  const body = value.result
  if (!['success', 'partial', 'completed'].includes(String(body.status)) || !Array.isArray(body.records) ||
      !record(body.provenance) || !Array.isArray(body.provenance.source_refs) || !record(body.coverage)) return null
  const warnings = Array.isArray(body.warnings) ? body.warnings.filter(record).flatMap(warning =>
    typeof warning.message === 'string' ? [warning.message] : []) : []
  const adapterMeta = record(body.read_adapter_meta) ? body.read_adapter_meta : null
  const adapterScope = record(adapterMeta?.document_scope) ? adapterMeta.document_scope : null
  const coverage = body.coverage
  return documentBody({ ...body, read_adapter_meta: {
    ...adapterMeta,
    coverage: record(adapterMeta?.coverage) ? adapterMeta.coverage
      : { ...coverage, complete_for_request: coverage.completeness === 'complete_for_request' },
    // The direct executor wraps the adapter byte/native cursor in its own selector-bound
    // cursor. Only that outer token can continue this direct broker request.
    continuation: body.continuation,
    direct_broker_document: true,
    document_scope: { ...adapterScope, warnings: [...new Set([
      'Direkte Dokumentensuche: Die angefragte Auswahl liefert Dateimetadaten. Nicht mitgelieferter Dateiinhalt ist noch nicht gelesen; zum Lesen den Dateigriff verwenden.',
      ...(Array.isArray(adapterScope?.warnings) ? adapterScope.warnings.filter(item => typeof item === 'string') : []),
      ...(Array.isArray(adapterMeta?.limitations) ? adapterMeta.limitations.filter(item => typeof item === 'string') : []),
      ...warnings,
    ])] },
  } }, { ...input, domain: 'document', read_mode: input.mode === 'detail' ? 'detail' : 'enumeration' })
}

/** data.query byte-page receipts retain their source JSON; only issued display-link
 * metadata changes to handles. The source fragments themselves stay byte-exact. */
function documentQueryLinkHandles(value: Record<string, unknown>): Record<string, unknown> {
  const display = (row: Record<string, unknown>) => typeof row.model_ref === 'string' &&
    /^datei_[1-9]\d*$/.test(row.model_ref) && typeof row.model_href === 'string' &&
    /^\/dam\?asset=[0-9a-f-]{36}$/i.test(row.model_href)
    ? { ...row, model_href: row.model_ref } : row
  const carrier = (row: Record<string, unknown>): Record<string, unknown> => ({ ...display(row),
    ...(record(row.source_context) && Array.isArray(row.source_context.records) ? {
      source_context: { ...row.source_context, records: row.source_context.records.map(item => record(item) ? display(item) : item) },
    } : {}),
    ...(Array.isArray(row.model_documents) ? {
      model_documents: row.model_documents.map(item => record(item) ? display(item) : item),
    } : {}),
  })
  return { ...carrier(value),
    ...(Array.isArray(value.records) ? { records: value.records.map(row => record(row) ? carrier(row) : row) } : {}),
    ...(Array.isArray(value.fragments) ? { fragments: value.fragments.map(row => record(row) ? carrier(row) : row) } : {}),
  }
}

function projectReadReceipt(value: Record<string, unknown>, input: Record<string, unknown>, preserveLeafPayload = false): Record<string, unknown> {
  if (input.domain === 'document' && record(value.requested) && value.requested.entity === 'document' &&
      Array.isArray(value.fragments)) return documentQueryLinkHandles(value)
  const direct = directDocumentBody(value, input)
  if (direct) return direct
  const single = singleDocumentReadBody(value, input)
  if (single) return { reads: [{ status: 'success', result: projectReadReceipt(single, input) }] }
  if (input.domain === 'document' && record(value.read_adapter_meta) && Array.isArray(value.records)) return documentBody(value, input)
  if (!machineEnvelope(value, preserveLeafPayload)) return value
  if (input.domain === 'document') {
    const body = typeof value.result === 'string' ? parseExactJson(value.result)?.value : value.result
    if (record(body)) return { status: value.status, ...(preserveLeafPayload ? { payload: value.payload } : {}), result: projectReadReceipt(body, input) }
  }
  const projected: Record<string, unknown> = Object.create(null)
  for (const [key, body] of Object.entries(value)) {
    if (ENVELOPE_DIAGNOSTICS.has(key)) continue
    if ((key === 'request' || key === 'payload' || key === 'input') &&
        !(preserveLeafPayload && key === 'payload') && record(body) && sameJson(body, input)) {
      projected[key] = { same_as_tool_input: true }
    } else if (key === 'result' && typeof body === 'string') {
      const decoded = parseExactJson(body)
      // A source's scalar/string result is content, not an encoded machine body.
      projected[key] = decoded && record(decoded.value)
        ? machineEnvelope(decoded.value, false) ? projectReadReceipt(decoded.value, input) : storedProfileFirst(projectReadBody(decoded.value, input), input)
        : decoded && Array.isArray(decoded.value) ? decoded.value : body
    } else if (key === 'result' && record(body)) {
      projected[key] = storedProfileFirst(projectReadBody(body, input), input)
    } else {
      projected[key] = body
    }
  }
  return projected
}

/** The handle names the persisted step. The reader loads and checks the stored bytes itself;
 * a content hash in the visible context is not an authority and no longer travels with it. */
export function chatReadResultHandle(stepId: string, _result?: string): string {
  return `chat_read_result:${stepId}`
}

export interface ChatToolModelProjectionOptions {
  knowledgeQuotes?: QuoteReader
  /** Live host only. Neither field is part of the tool receipt or model input. */
  knowledgeRefs?: ReadonlyMap<number, readonly (string | null)[]>
  recoverProgram?: (cite?: CitationHeading) => string | undefined
  /** Issued only after this exact single read result was durably persisted. */
  readHandle?: string
  /** Batch leaves have separate persisted steps; their read_id binds each issued handle. */
  readHandles?: Readonly<Record<string, string>>
  /** Only the prior-turn catalog can replace a stored paged Chat transcript. */
  priorChatTranscript?: boolean
}

const READ_RESULT_HANDLE = /^chat_read_result:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?::[0-9a-f]{64})?$/i
const CANONICAL_READ_BODY_KEYS = new Set([
  'profile_first', 'status', 'intent', 'records', 'read_adapter_meta', 'coverage', 'freshness',
  'provenance', 'trust', 'warnings', 'local_time_zone', 'test_data',
])
const CANONICAL_READ_RECEIPT_KEYS = new Set([
  'broker_run_id', 'capability', 'capability_id', 'result', 'suggested_sources', 'tool_broker_session_id',
  'status', 'runtime_timings', 'trace_id', 'agent_session_run_id', 'agent_session_id',
  'read_id', 'index', 'payload', 'diagnostic', 'paging_facts', 'delivery_scope', 'fresh_reexecution',
])

const STORED_TRANSCRIPT_SOURCE_REF = /^(chat_thread|chat_message):([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i

/** Undefined identifies another read shape. A malformed paged transcript cannot be reopened
 * through the generic proof: each stored Chat adapter page must account for its own sources. */
export function storedChatTranscriptRead(value: unknown, input: Record<string, unknown>) {
  if (input.domain !== 'chat' || input.read_mode !== 'transcript' || !record(value) || !record(value.result)) return
  const body = value.result
  if (!record(body.read_adapter_meta) || body.read_adapter_meta.query_shape !== 'chat.transcript' ||
      !Object.hasOwn(body, 'page_metadata')) return
  if (typeof value.broker_run_id !== 'string' || !record(value.capability) || value.capability.id !== 'workspace.read' ||
      value.status === 'error' || value.status === 'failed' ||
      Object.keys(value).some(key => key !== 'record_change_references' && !CANONICAL_READ_RECEIPT_KEYS.has(key)) ||
      Object.keys(body).some(key => key !== 'page_metadata' && !CANONICAL_READ_BODY_KEYS.has(key)) ||
      (body.status !== 'success' && body.status !== 'partial') ||
      !Array.isArray(body.records) || !Array.isArray(body.page_metadata) ||
      !body.page_metadata.length || body.page_metadata.length !== body.records.length) return null

  const pages: { threadId: string; messageRefs: string[] }[] = []
  for (const [index, page] of body.records.entries()) {
    const meta: unknown = body.page_metadata[index]
    // The Chat adapter emits one thread record per page, including its exact-content pages.
    if (!record(meta) || meta.record_count !== 1 || (meta.status !== 'success' && meta.status !== 'partial') ||
        !record(meta.read_adapter_meta) || meta.read_adapter_meta.query_shape !== 'chat.transcript' ||
        !record(page) || !record(page.source_page) || page.source_page.schema !== 'sara.chat.transcript-page.v1' ||
        typeof page.ref !== 'string' || !Array.isArray(page.messages) || !page.messages.length ||
        page.messages_returned !== page.messages.length) return null
    const thread = STORED_TRANSCRIPT_SOURCE_REF.exec(page.ref.toLowerCase())
    if (thread?.[1] !== 'chat_thread' || !thread[2]) return null
    const messageRefs = new Set<string>()
    const addMessage = (ref: unknown) => {
      const source = typeof ref === 'string' ? STORED_TRANSCRIPT_SOURCE_REF.exec(ref.toLowerCase()) : null
      if (source?.[1] !== 'chat_message') return false
      messageRefs.add(source[0])
      return true
    }
    if (!page.messages.every(message => record(message) && addMessage(message.ref))) return null
    if (Object.hasOwn(page, 'knowledge_disposition') && (!Array.isArray(page.knowledge_disposition) ||
        !page.knowledge_disposition.every(item => record(item) && addMessage(item.source_message_ref)))) return null
    // An anchored read can name its source message independently of the visible window.
    for (const refs of [meta.read_adapter_meta.source_refs, record(meta.provenance) ? meta.provenance.source_refs : undefined]) {
      if (refs !== undefined && (!Array.isArray(refs) ||
          !refs.every(ref => typeof ref === 'string' && (ref.toLowerCase() === thread[0] || addMessage(ref))))) return null
    }
    pages.push({ threadId: thread[2], messageRefs: [...messageRefs] })
  }
  const paging = record(value.paging_facts) ? value.paging_facts : null
  return { pages, continuationAvailable: typeof paging?.more_available === 'boolean' ? paging.more_available : null,
    sourceScopeIncomplete: paging?.source_scope_incomplete === true }
}

function issuedReadProjection(handle: string) {
  return { shortened: true, full_content_available: true,
    reopen: { tool: 'workspace_read', arguments: { domain: 'knowledge', answer_contract: 'fact',
      read_mode: 'object', record_ref: handle } },
  }
}

/** Only understood reader envelopes are reduced. Unknown source business fields retain the
 * original; the complete receipt remains behind the exact, actor-authorized persisted handle. */
function projectIssuedRead(value: Record<string, unknown>, input: Record<string, unknown>, handle: string,
  priorChatTranscript?: boolean): Record<string, unknown> | null {
  if (!READ_RESULT_HANDLE.test(handle) || value.status === 'error' || value.status === 'failed' ||
      value.ok === false || typeof value.error_code === 'string') return null
  if (priorChatTranscript) {
    const transcript = storedChatTranscriptRead(value, input)
    if (transcript !== undefined) return transcript && {
      stored_page_count: transcript.pages.length,
      continuation_available: transcript.continuationAvailable,
      ...(transcript.sourceScopeIncomplete ? { source_scope_incomplete: true } : {}),
      projection: issuedReadProjection(handle),
    }
  }
  const direct = directDocumentBody(value, input)
  const body = direct ?? (record(value.read_adapter_meta) && Array.isArray(value.records)
    ? storedProfileFirst(projectReadBody(value, input), input) : null)
  if (body) {
    if (!record(body.read_adapter_meta) || !Array.isArray(body.records)) return null
    const meta = body.read_adapter_meta
    if (body.document_view === true) {
      // Preserve the established file view, links, content and provenance before removing its
      // runtime-only adapter envelope. The existing view already discloses its partial pages.
      const { read_adapter_meta: _adapter, ...view } = body
      return { ...view, projection: issuedReadProjection(handle) }
    }
    const coverage = record(meta.coverage) ? meta.coverage : record(body.coverage) ? body.coverage : {}
    const mailIndex = mailIndexCoverageModelFacts({ tool: 'workspace_read', request: input, result: body, success: true })
    if (Object.keys(body).some(key => !CANONICAL_READ_BODY_KEYS.has(key))) {
      if (!mailIndex) return null
      // Historical Mail envelopes carry extra Core receipt fields. Preserve ALL of them;
      // attach the scoped facts without mistaking their old local proof for provider absence.
      return { ...body,
        read_adapter_meta: { ...meta, coverage: { ...coverage,
          negative_claims_allowed: false, absence_proven: false } },
        coverage: { ...(record(body.coverage) ? body.coverage : coverage),
          negative_claims_allowed: false, absence_proven: false,
          mail_index: mailIndex.scope, guidance: mailIndex.model_text.join('\n') },
        ...(Object.hasOwn(body, 'projection') ? {} : { projection: issuedReadProjection(handle) }),
      }
    }
    const continuation = record(meta.continuation) ? meta.continuation : {}
    const pageEvidence = chatReadEvidence('workspace_read', input, JSON.stringify(body))
    const evidenceRows = Array.isArray(pageEvidence[0]?.records) ? pageEvidence[0].records : []
    const records = body.records.map((row, index) => {
      if (!record(row)) return row
      const evidence = evidenceRows[index]
      const citations = record(evidence) && Array.isArray(evidence.source_citations) ? evidence.source_citations : []
      if (!citations.length) return row
      // Existing source_index/source_refs and every business field stay untouched. Resolved
      // labels accompany their own row, never a neighbouring claim or an inferred source.
      if (Object.hasOwn(row, 'source_citations') && !Array.isArray(row.source_citations)) return row
      const existing = Array.isArray(row.source_citations) ? row.source_citations : []
      return { ...row, source_citations: [...existing, ...citations.filter(citation =>
        !existing.some(prior => sameJson(prior, citation)))] }
    })
    const profile = record(body.profile_first) ? { ...body.profile_first,
      remainder: 'Die records dieser Modellsicht enthalten alle gelieferten Profilzeilen. Vollständige Stützzeilen, Quellen, Einschränkungen und die gespeicherte Zusammenfassung bleiben unverändert über projection.reopen erreichbar. Die erste Profilfassung ist kein Nachweis vollständiger Korrespondenz.',
    } : null
    const hasMore = coverage.has_more === true || continuation.supported === true &&
      (typeof continuation.token === 'string' && continuation.token.length > 0 ||
        typeof continuation.model_cursor === 'string' && continuation.model_cursor.length > 0)
    const separateOrigin = meta.query_shape === 'my_background_work.topics' && record(meta.separate_origin)
      ? meta.separate_origin : null
    const currentStateChanges = meta.query_shape === 'current_state.changes' || meta.query_shape === 'current_state.changes_digest'
    const currentStateDigest = meta.query_shape === 'current_state.changes_digest'
    return {
      ...(typeof body.status === 'string' ? { status: body.status } : {}),
      // Positional mail rows cannot be interpreted without their column/dictionary header.
      // These are business evidence (including source counts and ranked-answer guidance),
      // not receipt metadata recoverable only after MAIN guesses it needs another read.
      ...(meta.query_shape === 'email.participant_open_threads' ? { read_adapter_meta: {
        query_shape: meta.query_shape,
        predicate_facts: meta.predicate_facts,
        limitations: meta.limitations,
        coverage: mailIndex ? { ...coverage, negative_claims_allowed: false, absence_proven: false } : meta.coverage,
        answerability: meta.answerability,
      } } : {}),
      records,
      ...(separateOrigin ? { separate_origin: { count: separateOrigin.count, records: separateOrigin.records,
        ...(separateOrigin.has_more === true && { has_more: true, read: 'Repeat the same thought read with read_mode=topics and page next.' }),
      } } : {}),
      ...(profile ? { profile_first: profile } : {}),
      ...(typeof body.local_time_zone === 'string' ? { local_time_zone: body.local_time_zone } : {}),
      ...(record(body.test_data) ? { test_data: body.test_data } : {}),
      ...(currentStateChanges ? { limitations: meta.limitations, continue: meta.continue, stores: meta.stores } : {}),
      ...(currentStateDigest ? { digest: meta.digest } : {}),
      ...(meta.query_shape === 'current_state.open_and_new' ? { limitations: meta.limitations } : {}),
      ...(input.domain === 'calendar' && Array.isArray(meta.limitations) && meta.limitations.includes(ENABLED_CALENDAR_EVENT_SCOPE)
        ? { limitations: [ENABLED_CALENDAR_EVENT_SCOPE] } : {}),
      coverage: {
        complete_for_request: coverage.complete_for_request === true,
        has_more: hasMore,
        ...(typeof coverage.status === 'string' ? { status: coverage.status } : {}),
        ...(typeof coverage.examined_count === 'number' ? { examined: coverage.examined_count } : {}),
        ...(currentStateChanges ? {
          total_count: coverage.total_count,
          candidate_count: coverage.candidate_count,
          excluded_development_count: coverage.excluded_development_count,
          not_admitted_count: coverage.not_admitted_count,
        } : {}),
        ...(meta.query_shape === 'my_background_work.topics' && typeof coverage.total_count === 'number'
          ? { total_count: coverage.total_count, predicate_exhausted: coverage.predicate_exhausted } : {}),
        returned: records.length,
        ...(typeof coverage.omitted_count === 'number' ? { omitted: coverage.omitted_count } : {}),
        negative_claims_allowed: !mailIndex && coverage.negative_claims_allowed === true,
        ...(mailIndex ? { absence_proven: false } : {}),
        ...(mailIndex ? { mail_index: mailIndex.scope,
          ...(typeof coverage.predicate_exhausted === 'boolean' ? { predicate_exhausted: coverage.predicate_exhausted } : {}),
        } : {}),
        guidance: mailIndex ? mailIndex.model_text.join('\n') : hasMore || coverage.complete_for_request !== true
          ? 'Diese Seite belegt keine Vollständigkeit. Fehlende Belege oder weitere Seiten über projection.reopen erschließen; offenen Umfang ausdrücklich benennen.'
          : 'Vollständig nur für diese angefragte Auswahl; die gelesenen Datensätze und ihre Quellen bestimmen, was belegt ist.',
      },
      ...(continuation.supported === true ? { continuation: { supported: true } } : {}),
      projection: issuedReadProjection(handle),
    }
  }
  // Single workspace calls also use a one-leaf reads carrier without a payload.
  if (Object.keys(value).length === 1 && Array.isArray(value.reads) && value.reads.length === 1) {
    const leaf = value.reads[0]
    if (!record(leaf) || leaf.status !== 'success' || Object.keys(leaf).some(key => key !== 'status' && key !== 'result')) return null
    const child = typeof leaf.result === 'string' ? parseExactJson(leaf.result)?.value : leaf.result
    return record(child) ? projectIssuedRead(child, input, handle) : null
  }
  if (Object.keys(value).some(key => !CANONICAL_READ_RECEIPT_KEYS.has(key)) || !Object.hasOwn(value, 'result') ||
      !(machineEnvelope(value, false) || typeof value.read_id === 'string')) return null
  const child = typeof value.result === 'string' ? parseExactJson(value.result)?.value : value.result
  return record(child) ? projectIssuedRead(child, input, handle) : null
}

function projectIssuedReads(value: Record<string, unknown>, input: Record<string, unknown>, options: ChatToolModelProjectionOptions): Record<string, unknown> | null {
  if (Array.isArray(value.reads) && Array.isArray(input.reads)) {
    let projected = false
    const inputs = input.reads
    const reads = value.reads.map(leaf => {
      if (!record(leaf) || typeof leaf.read_id !== 'string' || !record(leaf.payload)) return leaf
      const handle = options.readHandles?.[leaf.read_id]
      const exact = inputs.find(request => sameJson(request, leaf.payload))
      if (!handle || !record(exact)) return leaf
      const view = projectIssuedRead(leaf, exact, handle)
      if (!view) return leaf
      projected = true
      return { read_id: leaf.read_id, ...view }
    })
    return projected ? { ...value, reads } : null
  }
  return options.readHandle ? projectIssuedRead(value, input, options.readHandle, options.priorChatTranscript) : null
}

/** The requested selectors that tell sibling reads apart. Record addresses are never shown. */
function readBatchScope(payload: unknown): string[] {
  if (!record(payload)) return []
  const text = (value: unknown) => typeof value === 'string' && value ? literal(searchContent(value)) : undefined
  const range = record(payload.date_range) ? payload.date_range : {}
  return [payload.domain, payload.read_mode].filter((value): value is string => typeof value === 'string').concat(
    [text(payload.question), text(payload.query),
      text(range.from) && 'from ' + text(range.from), text(range.to) && 'to ' + text(range.to),
      Array.isArray(payload.stores) ? 'stores ' + payload.stores.map(String).join(', ') : undefined,
    ].filter((value): value is string => !!value))
}

/** The title the request asked for tells failed siblings apart. Addresses are removed. */
function requestedTitles(payload: unknown): string[] {
  if (!record(payload) || !Array.isArray(payload.selectors)) return []
  return payload.selectors.flatMap(selector => record(selector) && selector.selector_type === 'filename_or_title' &&
    typeof selector.text === 'string' && selector.text ? ['requested title ' + literal(searchContent(selector.text))] : [])
}

/** A result without a renderer stays complete, as delivered. */
function unrenderedRead(result: unknown): string {
  if (result === null || result === undefined) return 'No result delivered.'
  const raw = typeof result === 'string' ? result : JSON.stringify(result)
  if (containsTranscriptReceipt(raw)) return transcriptUnavailable
  const parsed = parseExactJson(raw)
  const body = hidePositions(parsed ? JSON.stringify(stripToolBrokerPagingForModel(parsed.value), null, 2) : raw, [])
  const fence = '`'.repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map(match => match[0].length + 1)))
  return fence + '\n' + body + '\n' + fence
}

/** One Markdown document for a read group. A result that is no page of a reader stands in its own
 * section exactly as delivered. It never takes the form of its neighbours away. */
function readBatchMarkdown(leaves: unknown[], rendered: (string | undefined)[],
  errorViews: ReadonlySet<string>): string {
  const scope = rendered.some(view => view && errorViews.has(view)) ? [READ_ERROR_SCOPE] : []
  if (leaves.length === 1 && rendered[0]) return [rendered[0], ...scope].join('\n\n')
  const blocks: string[] = []
  const diagnostics = new Set<string>()
  for (const [index, leaf] of leaves.entries()) {
    if (!record(leaf)) { blocks.push('# Read ' + (index + 1) + ' of ' + leaves.length + '\n\n' + unrenderedRead(leaf)); continue }
    const failed = leaf.status === 'error'
    const skipped = leaf.status === 'not_dispatched'
    const heading = ['# Read ' + (index + 1) + ' of ' + leaves.length, ...readBatchScope(leaf.payload),
      ...(failed ? requestedTitles(leaf.payload) : []),
      failed && 'failed', skipped && 'not dispatched'].filter(Boolean).join(' · ')
    // The same diagnostic is stated once, at its first failure.
    const diagnostic = !rendered[index] && typeof leaf.diagnostic === 'string' && !diagnostics.has(leaf.diagnostic)
      ? leaf.diagnostic : ''
    diagnostics.add(diagnostic)
    blocks.push([heading, rendered[index] ?? unrenderedRead(leaf.result), diagnostic]
      .filter(Boolean).join('\n\n'))
  }
  return [...blocks, ...scope].join('\n\n')
}

/** Only the caller's already-authorized Chat model carrier is transformed. Coverage must be
 * derived from the original before this call. Even diagnostic IDs remain in the durable audit.
 * Source references, versions, errors and business values are preserved; paging state stays server-side. */
export function chatToolModelView(tool: string, payload: Record<string, unknown>, result: string, success = true,
  projection?: ChatToolModelProjectionOptions, cite?: CitationHeading): string {
  if (tool === LATEST_MAIL) {
    const envelope = success ? parseExactJson(result)?.value : null
    if (record(envelope) && typeof envelope.shared_mail_list === 'string' && envelope.status === 'success' &&
        typeof payload.from === 'string')
      return 'Latest visible inbound header for ' + literal(searchContent(payload.from.trim())) +
        ': use the first entry of the matching sender list in this batch. The same mail coverage and sync gaps apply. Continue the list for older matches.'
    if (record(envelope) && record(envelope.result)) {
      const mail = directMailMarkdown({ ...envelope.result, paging_facts: envelope.paging_facts }, payload, cite)
      if (mail) return mail
    }
    // Preserve the canonical rendering on ambiguity, unavailable pages, errors and originals.
    return chatToolModelView('workspace_read', latestMailSelectors(payload) ?? {}, result, success, projection, cite)
  }
  if (tool === 'code.run' || tool === 'sara_code_mode') {
    const recovered = projection?.recoverProgram?.(cite)
    if (recovered) return recovered
    if (result.startsWith('# SDK host reads\n')) return result
    const parsed = parseExactJson(result)
    if (!parsed || !record(parsed.value)) return containsTranscriptReceipt(result) ? transcriptUnavailable
      : /"query_shape\\?"\s*:\s*\\?"(?:chat\.thread_recency|contact\.list)\\?"/.test(result) ? listUnavailable : result
    const { sdk_surface_sha256: _pin, pageCalls, ...receipt } = parsed.value
    const verified = (success || receipt.error_code === 'incomplete_read') && returnedEvidence(receipt, pageCalls, cite, projection?.knowledgeRefs)
    if (verified) return verified
    if (containsTranscriptReceipt(result)) return transcriptUnavailable
    if (containsRecordList(receipt.result)) return listUnavailable
    if (success && pageCalls === null) {
      const report = settledProgramReport(receipt)
      if (report) return report
    }
    if (!Array.isArray(receipt.reads)) {
      if (receipt.partial === true && record(receipt.truncation)) {
        const { preview: _preview, ...truncation } = receipt.truncation
        return JSON.stringify({ ...receipt, truncation: { ...truncation, preview_withheld: true } })
      }
      return JSON.stringify(receipt)
    }
    const tokens = new Set(receipt.reads.flatMap((read: unknown) => {
      if (!record(read)) return []
      return [read.nextCursor, read.resumeCursor].filter((value): value is string => typeof value === 'string')
    }))
    const hide = (value: unknown): unknown => {
      if (typeof value === 'string') {
        if (value !== 'previous' && tokens.has(value)) return '[continuation retained by the SDK host]'
        return value.replace(/pg_[a-f0-9]{32}/gi, '[continuation retained by the SDK host]')
      }
      if (Array.isArray(value)) return value.map(hide)
      if (record(value)) {
        // Only legacy receipts without the binding field use the old projection.
        // Never reinterpret rejected or missing host bindings recursively.
        const view = pageCalls === undefined && programEvidence(value, receipt.reads)
        if (view) return hide(view)
        const fields = Object.entries(value).map(([key, entry]) => [String(hide(key)), hide(entry)] as const)
        // Different continuation keys can have the same redacted spelling.
        if (new Set(fields.map(([key]) => key)).size !== fields.length)
          return fields.map(([field, entry]) => ({ field, value: entry }))
        return Object.fromEntries(fields)
      }
      return value
    }
    const hidden = hide(receipt)
    const stated = new Set<string>()
    const program = pageCalls !== undefined && record(hidden) ? programMarkdown(hidden, cite, page => {
      // The program handed the page on, so it issues no number. Its entries keep signs that open them.
      const signs = Object.assign(() => '', { handle: cite?.handle, sign: cite?.sign, stated })
      return shapedMarkdown(page, signs) ?? generalMarkdown(page, page, { domain: record(page.read_adapter_meta) ? String(page.read_adapter_meta.query_shape).split('.')[0] : '' }, signs)
    }) : undefined
    if (program) return program
    const rendered = JSON.stringify(hidden)
    return pageCalls !== undefined ? 'Program output. Only host read receipts establish read status. Projected values are not source originals.\n' + rendered : rendered
  }
  // The host-only bindings are not source business fields. Keep them out of the existing
  // receipt-shape recognition so they cannot disable a complete, reopenable read projection.
  // The durable result (and the handle hash naming those bytes) is never rewritten here.
  let original = parseExactJson(result)
  if (tool === 'get_my_capabilities' && original && record(original.value) && record(original.value.beside_search)) {
    const { beside_search: found, ...own } = original.value
    return [chatToolModelView(tool, payload, JSON.stringify(own), success, projection, cite), capabilitySearchMarkdown(found, cite) ?? operationFailure('get_my_capabilities', found, cite)].filter(Boolean).join('\n\n')
  }
  if (success && tool === 'get_my_capabilities' && original && record(original.value)) {
    if (original.value.schema === 'canonical_agent_tool_result_partial.v1') return readFailure(original.value)
    const catalogue = capabilitySearchMarkdown(original.value, cite) ?? dataChangeContract(original.value) ?? operationContracts(original.value) ?? capabilityOverview(original.value)
    if (catalogue) return catalogue
  }
  // An operation by its own name, also when it came through the carrier.
  const operation = tool === 'execute' && typeof payload.operation === 'string' ? payload.operation : readName(tool, payload)
  const changed = KNOWLEDGE.has(operation) && original ? knowledgeReceipt(original.value, cite) : undefined
  if (changed) return changed
  const contact = success && operation === 'crm_contact_lookup_one' ? contactLookupMarkdown(original?.value, cite) : undefined
  if (contact) return contact
  const refused = !success && original && record(original.value) && typeof original.value.error_code === 'string' && original.value.error_code in REFUSED
  if (tool === 'execute' || CONNECTED.has(operation) || refused) {
    const named = /^operation:/.test(operation) ? 'execute' : operation
    const combined = operation === 'data.change' && original ? combinedReceipt(original.value, cite) : undefined
    if (combined) return combined
    const done = success && tool === 'execute' && !isRead(operation) && !CONNECTED.has(operation) && !READ_TOOLS.has(operation) && operation !== 'calculate' && original
      ? changeReceipt(operation, original.value, payload, cite) : undefined
    if (done) return done
    const failure = !success && !['workspace_read', 'data.query'].includes(named) && original ? operationFailure(named, original.value, cite) : undefined
    if (failure) return failure
    const body = success && operation === 'connected_system_read' && original && record(original.value) && record(original.value.result) ? original.value.result : undefined
    // The text of a file keeps its own view further down: that one names the page beside every passage.
    const fileText = body && Array.isArray(body.records) && body.records.some(row => record(row) && typeof row.text_exact === 'string')
    const answer = body && Array.isArray(body.records) && !fileText ? recordMarkdown({ ...body, read_adapter_meta: record(body.read_adapter_meta) ? body.read_adapter_meta : { coverage: body.coverage } }, { domain: 'connected_system' }, cite) : undefined
    if (answer) return answer
  }
  const chatQuery = tool === 'execute' && payload.operation === 'data.query' && record(payload.arguments) &&
    payload.arguments.entity === 'chat' && payload.arguments.select !== 'count'
  const workspace = chatQuery || readName(tool, payload) === 'workspace_read' || (tool === 'execute' && payload.operation === 'workspace_read')
  if (workspace && original && record(original.value)) {
    const errorViews = new Set<string>()
    const single = tool === 'capability_use' && record(payload.arguments) ? payload.arguments : payload
    const markdown = (body: unknown, request: Record<string, unknown>, ok: boolean, member = false) => {
      const root = typeof body === 'string' ? parseExactJson(body)?.value : body
      // A group is no page. Its reads are rendered one by one below, also when some of them failed.
      if (!record(root) || Array.isArray(root.reads) && !member) return
      const oversized = root.schema === 'canonical_agent_tool_result_partial.v1' && !Array.isArray(root.records)
      if (!ok || root.error_code || root.status === 'error' || oversized) {
        // Failures and evidence never share a view: a carrier with records keeps every byte.
        if (root.result != null || root.records != null || root.status === 'success') return
        const denied = directReadFailure(root)
        if (denied) return denied
        const view = readErrorMarkdown(root) ?? readFailure(root)
        if (!view.startsWith(BEGINNING)) errorViews.add(view)
        return view
      }
      const inner = typeof root.result === 'string' ? parseExactJson(root.result)?.value : root.result
      const page = record(inner) ? inner : root
      const shaped = shapedMarkdown(page, cite, projection?.knowledgeQuotes?.(root, page))
      // The host counts its steps, the reader does not. Whether the answer changed is what matters.
      const repeated = typeof root.repeat_hint !== 'string' ? '' : /unchanged/.test(root.repeat_hint)
        ? 'Same result as the earlier identical read.' : 'The result changed since the earlier identical read.'
      const named = [leftOut(root.not_selected ?? page.not_selected), repeated, member && adjusted(root.argument_repairs)].filter(Boolean).join('\n')
      // Above the page: below its mails, which are data, a rule of the user would read as one of them.
      const rules = writingRules(root.mail_writing_context)
      if (shaped) return [rules, shaped, named].filter(Boolean).join('\n\n')
      if (record(page.read_adapter_meta) && page.read_adapter_meta.query_shape === 'chat.transcript') return transcriptUnavailable
      // A stored earlier read is replaced by its handle, which needs the structured projection.
      if (projection?.readHandle || Array.isArray(page.reads) || !member && !Array.isArray(page.records)) return
      const general = generalMarkdown(page, openWorkFirst(projectReadBody(page, request)), request, cite)
      return general && [rules, general, named].filter(Boolean).join('\n\n')
    }
    const direct = markdown(original.value, single, success)
    const repairs = adjusted(original.value.argument_repairs)
    if (direct) return [direct, errorViews.has(direct) && READ_ERROR_SCOPE, repairs].filter(Boolean).join('\n\n')
    if (Array.isArray(original.value.reads)) {
      // Render in provider order, once per leaf: headings issue citation numbers.
      const leaves: unknown[] = original.value.reads
      const rendered = leaves.map(leaf => record(leaf) && (leaf.status === 'success' || leaf.status === 'error')
        ? markdown(leaf.result, record(leaf.payload) ? leaf.payload : single, leaf.status === 'success', true) : undefined)
      const { reads: _reads, ...beside } = original.value
      if (rendered.some(Boolean) || leaves.some(leaf => record(leaf) && leaf.status === 'not_dispatched')) return [readBatchMarkdown(leaves, rendered, errorViews), ...carrierFields(beside, cite), repairs].filter(Boolean).join('\n\n')
    }
  }
  if (workspace && containsTranscriptReceipt(result)) return transcriptUnavailable
  const bindings = original && record(original.value) && record(original.value.record_change_references)
    && original.value.record_change_references.schema === RECORD_CHANGE_REFERENCES_SCHEMA
    ? original.value.record_change_references : null
  let projectionInput = result
  if (bindings && original && record(original.value)) {
    const { record_change_references: _hostBindings, ...body } = original.value
    projectionInput = JSON.stringify(body)
  }
  let displayed = chatToolModelViewWithReceipts(tool, payload, projectionInput, success, projection)
  const name = readName(tool, payload)
  if (name === 'workspace_read' || ['connected_system_read', 'connected_search_status_read', 'tool_broker_get', 'tool_broker_poll', 'tool_broker_session_get', 'tool_broker_session_status', 'get_my_capabilities', 'connected_system_operations_list', 'connected_result_read'].includes(name) || tool === 'execute' && payload.operation === 'data.query') {
    const exact = parseExactJson(displayed)
    if (exact) {
      const sanitized = stripToolBrokerPagingForModel(exact.value)
      const request = tool === 'capability_use' && record(payload.arguments) ? payload.arguments : payload
      const modelView = success && name === 'workspace_read'
        ? workspaceReadViennaView(sanitized, request, original?.value) : sanitized
      if (!sameJson(modelView, exact.value)) displayed = JSON.stringify(modelView)
    }
  }
  if (!bindings) return displayed
  const exact = parseExactJson(displayed)
  // Only the model view replaces attested structural identifiers. Original body/quote text
  // remains literal, and native write receipts receive the same projection as reads.
  return exact && record(exact.value)
    ? projectRecordChangeReferenceView(JSON.stringify({ ...exact.value, record_change_references: bindings }))
    : projectRecordChangeReferenceView(result)
}

/** Remove only the server cursor from the outer carrier without parsing source numbers. */
function stripDataQueryCursorText(value: string): string {
  let depth = 0
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]
    if (ch === '{' || ch === '[') { depth++; continue }
    if (ch === '}' || ch === ']') { depth--; continue }
    if (ch !== '"') continue
    const start = i
    for (i++; i < value.length; i++) {
      if (value[i] === '\\') { i++; continue }
      if (value[i] === '"') break
    }
    if (depth !== 1 || value.slice(start, i + 1) !== '"nextCursor"') continue
    let colon = i + 1
    while (/\s/u.test(value[colon] ?? '')) colon++
    if (value[colon] !== ':') continue
    let end = colon + 1
    while (/\s/u.test(value[end] ?? '')) end++
    if (value[end] !== '"') continue
    for (end++; end < value.length; end++) {
      if (value[end] === '\\') { end++; continue }
      if (value[end] === '"') break
    }
    if (end >= value.length) return value
    let before = start - 1
    while (before >= 0 && /\s/u.test(value[before]!)) before--
    if (value[before] === ',') return value.slice(0, before) + value.slice(end + 1)
    let after = end + 1
    while (/\s/u.test(value[after] ?? '')) after++
    return value[after] === ',' ? value.slice(0, start) + value.slice(after + 1) : value.slice(0, start) + value.slice(end + 1)
  }
  return value
}

/** Project the known data.query envelope only; source records and the durable receipt remain intact. */
function projectDataQuery(value: Record<string, unknown>): Record<string, unknown> | null {
  const applied = record(value.applied) ? value.applied : null
  const request = record(applied?.workspace) ? applied.workspace : null
  if (!request || !record(value.read_adapter_meta) || !Array.isArray(value.records)) return null
  // Fragment pages must remain byte-exact until the existing continuation reassembles them.
  const fragmented = value.records.some(row => record(row) && row.content_fragment !== undefined)
  const body = fragmented ? value : projectReadBody(value, request)
  const { read_adapter_meta: _meta, omitted_count: _omitted, nextCursor: _cursor, ...visible } = { ...value, ...body }
  const coverage = record(value.coverage) ? projectCoverageCounts(value.coverage) : {}
  return { ...visible, coverage, limitations_ref: 'limitations' }
}

function chatToolModelViewWithReceipts(tool: string, payload: Record<string, unknown>, result: string, success = true, projection?: ChatToolModelProjectionOptions): string {
  const dataQuery = (tool === 'execute' || tool === 'workspace_read') && payload.operation === 'data.query'
  if (!success || !dataQuery && !READ_TOOLS.has(readName(tool, payload))) return result
  try {
    const parsed = parseExactJson(result)
    if (!parsed) return dataQuery ? stripDataQueryCursorText(result) : result
    if (dataQuery && record(parsed.value)) {
      const { nextCursor: _cursor, ...safe } = parsed.value
      const view = projectDataQuery(safe)
      return JSON.stringify(view ?? safe)
    }
    const effectiveTool = readName(tool, payload)
    const request = tool === 'capability_use' && record(payload.arguments) ? payload.arguments : payload
    let value = parsed.value
    if (record(value) && (value.status === 'error' || typeof value.error_code === 'string' || value.ok === false)) return result
    if (effectiveTool === 'connected_system_read' && request.capability_id === 'sara.asset.text.read' &&
        record(value) && machineEnvelope(value, false) && record(value.capability) && value.capability.id === 'sara.asset.text.read') {
      const body = typeof value.result === 'string' ? parseExactJson(value.result)?.value : value.result
      if (record(body) && Array.isArray(body.records) && body.status !== 'error' && typeof body.error_code !== 'string' && body.ok !== false) {
        const records = body.records.map(row => {
          if (!record(row) || typeof row.text_exact !== 'string' || !row.text_exact || typeof row.text_excerpt !== 'string') return row
          const access = record(row.access) ? row.access : {}
          const excerpt = pagePairedText(row.text_exact,
            access.range_start, access.range_end, access.source_segments)
          const factIndex = pageFactIndexView(access.page_fact_index)
          if (!factIndex) return { ...row, text_excerpt: excerpt }
          const { text_excerpt: _excerpt, 'Page fact index': _display, ...source } = row
          return { ...source, 'Page fact index': factIndex, text_excerpt: excerpt }
        })
        const paired = { ...body, records }
        // Required source-adjacent display, not a transport-saving claim. Exact text, access,
        // coverage, hashes and continuation stay authoritative and unchanged in the same record.
        return JSON.stringify(projectReadReceipt({ ...value,
          result: typeof value.result === 'string' ? JSON.stringify(paired) : paired }, request))
      }
    }
    if (projection && record(value)) {
      const projected = projectIssuedReads(value, request, projection)
      if (projected) return JSON.stringify(projected)
    }
    if (READ_TOOLS.has(effectiveTool) && record(value)) {
      // Batch leaves have their own status/result and exact request; preserve their order and all
      // non-receipt fields. Never recurse through arbitrary records, source JSON or document text.
      if (effectiveTool === 'workspace_read' && Array.isArray(value.reads) && Array.isArray(request.reads)) {
        const inputs = request.reads
        value = { ...value, reads: value.reads.map(leaf => {
          if (!record(leaf) || !record(leaf.payload)) return leaf
          const exact = inputs.find(input => record(input) && sameJson(input, leaf.payload))
          return record(exact) ? projectReadReceipt(leaf, exact, true) : leaf
        }) }
      } else {
        value = request.domain === 'document' && record(value.read_adapter_meta) && Array.isArray(value.records)
          ? documentBody(value, request) : projectReadReceipt(value, request)
      }
    }
    const compact = JSON.stringify(value)
    // Compare the escaped carrier that actually enters the native request, not just parsed JSON.
    // Transport-only compaction must shrink. Required display projections retain their complete
    // originals and may add the explicitly bounded first view; neither path returns a source prefix.
    return hasCollapsedTests(value) || hasProfileFirst(value) || hasDocumentView(value) || request.domain === 'document' || Buffer.byteLength(JSON.stringify(compact), 'utf8') < Buffer.byteLength(JSON.stringify(result), 'utf8')
      ? compact : result
  } catch {
    // An optional transport saving must never break an otherwise usable complete result.
    return result
  }
}

/** Positive, mechanical evidence beside the complete carrier. Never a summary or a new
 * factual source: counts describe this returned page, and dates do not determine status. */
export function chatReadEvidence(tool: string, payload: Record<string, unknown>, result: string,
  success = true, now = new Date()): Record<string, unknown>[] {
  if (tool === LATEST_MAIL) {
    const envelope = success ? parseExactJson(result)?.value : null
    if (record(envelope) && record(envelope.result) && directMailMarkdown(envelope.result, payload)) return []
    const selectors = latestMailSelectors(payload)
    return selectors ? chatReadEvidence('workspace_read', selectors, result, success, now) : []
  }
  if (!success || readName(tool, payload) !== 'workspace_read') return []
  const parsed = parseExactJson(result)
  if (!parsed || !record(parsed.value)) return []
  const request = tool === 'capability_use' && record(payload.arguments) ? payload.arguments : payload
  const receipt = parsed.value
  const single = singleDocumentReadBody(receipt, request)
  if (single) return chatReadEvidence('workspace_read', request, JSON.stringify(single), true, now)
  if (receipt.status === 'error' || receipt.error_code || receipt.ok === false) return []
  const requestedReads = request.reads
  if (Array.isArray(receipt.reads) && Array.isArray(requestedReads)) return receipt.reads.flatMap(leaf => {
    if (!record(leaf) || leaf.status !== 'success' || !record(leaf.payload) ||
        !requestedReads.some(input => sameJson(input, leaf.payload))) return []
    return chatReadEvidence('workspace_read', leaf.payload,
      typeof leaf.result === 'string' ? leaf.result : JSON.stringify(leaf.result), true, now)
  })
  let body = receipt
  if (record(body.result)) body = body.result
  else if (typeof body.result === 'string') {
    const decoded = parseExactJson(body.result)
    if (!decoded || !record(decoded.value)) return []
    body = decoded.value
  }
  if (senderListView(body, request)) return []
  // The knowledge Markdown already binds each statement to its source title and observation.
  // Never append the same evidence a second time with internal unit pointers in diagnostics.
  if (record(body.read_adapter_meta) && record(body.read_adapter_meta.knowledge_view)) return []
  body = projectReadBody(body, request)
  if (body.status === 'error' || body.error_code || body.ok === false ||
      !Array.isArray(body.records) || !body.records.every(record)) return []
  const rows = body.records.filter(record)
  if (request.domain === 'document' && body.document_view === true) {
    return [{ domain: 'document', scope: 'Tatsächlich gelesene Dateien oder gekennzeichnete Dateiabschnitte dieser Seite',
      returned_records: rows.length, records: rows.map((row, index) => ({ record_index: index,
        ...(typeof row.Datei === 'string' && row.Datei.startsWith('datei_') ? { ref: row.Datei,
          source_citations: [{ ref: row.Datei, label: typeof row.Titel === 'string' ? row.Titel : 'Gelesener Dateiabschnitt' }] } : {}),
      })), ...(record(body.test_data) ? { test_data: body.test_data } : {}),
    }]
  }
  const meta = record(body.read_adapter_meta) ? body.read_adapter_meta : {}
  const knowledge = record(meta.knowledge_citations) ? meta.knowledge_citations : {}
  const sources = Array.isArray(knowledge.sources) ? knowledge.sources.filter(record) : []
  const atomicWindow = request.domain === 'knowledge' && record(meta.atomic_window) ? meta.atomic_window : {}
  const atomicSources = record(atomicWindow.sources) ? atomicWindow.sources : {}
  const localDay = (date: Date) => {
    const parts = viennaDay.formatToParts(date)
    const part = (key: string) => parts.find(item => item.type === key)?.value ?? ''
    return `${part('year')}-${part('month')}-${part('day')}`
  }
  const today = localDay(now)
  const records = rows.map((row, index) => {
    const indexes = Array.isArray(row.source_index) ? row.source_index : [row.source_index]
    const citations = indexes.flatMap(slot => {
      if (!Number.isInteger(slot) || (slot as number) < 0) return []
      const source = sources.find(item => item.index === slot)
      return source && typeof source.source_ref === 'string' && typeof source.label === 'string'
        ? [{ ref: source.source_ref, label: source.label }] : []
    })
    // Atomic searches use a different, window-local source table from stored profiles.
    // Resolve only this row's issued pointers; a neighbouring claim's mail is not its source.
    for (const slot of Array.isArray(row.source_refs) ? row.source_refs : []) {
      if (typeof slot !== 'string' || !Object.hasOwn(atomicSources, slot)) continue
      const source = atomicSources[slot]
      if (!record(source) || typeof source.source_ref !== 'string' ||
          citations.some(citation => citation.ref === source.source_ref)) continue
      const kind = source.domain === 'email' ? 'E-Mail' : source.domain === 'chat' ? 'Chat' : 'Quelle'
      const title = typeof source.subject === 'string' ? source.subject : typeof source.title === 'string' ? source.title : ''
      const timestamp = typeof source.sent_at === 'string' ? source.sent_at : source.occurred_at
      const date = typeof timestamp === 'string' ? new Date(timestamp) : null
      const label = [kind, title, date && Number.isFinite(date.getTime()) ? viennaCitation.format(date) : '']
        .filter(Boolean).join(' · ')
      citations.push({ ref: source.source_ref, label })
    }
    if (!citations.length && typeof row.ref === 'string') {
      const title = typeof row.title === 'string' ? row.title : typeof row.subject === 'string' ? row.subject : null
      if (title) citations.push({ ref: row.ref, label: title })
    }
    const dates = new Set<string>()
    // Explicit source dates only, including the observed old agenda. Do not infer years,
    // completion, commitments or relevance from words surrounding a date.
    for (const key of ['due_date', 'start_at', 'starts_at', 'end_at', 'ends_at', 'source_excerpt', 'content', 'body_text']) {
      if (typeof row[key] !== 'string') continue
      const text = row[key] as string
      if (/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/u.test(text)) {
        const instant = new Date(text)
        if (Number.isFinite(instant.getTime())) dates.add(localDay(instant))
        continue
      }
      for (const hit of text.matchAll(/(?:^|[^0-9])(\d{2})\.(\d{2})\.(\d{4})(?![0-9])|\b(\d{4}-\d{2}-\d{2})\b/gu)) {
        const day = hit[4] ?? `${hit[3]}-${hit[2]}-${hit[1]}`
        const parsedDay = new Date(`${day}T12:00:00Z`)
        if (Number.isFinite(parsedDay.getTime()) && parsedDay.toISOString().slice(0, 10) === day) dates.add(day)
      }
    }
    return { record_index: index, ...(typeof row.ref === 'string' ? { ref: row.ref } : {}),
      source_citations: citations,
      ...(dates.size ? { dated_evidence: [...dates].map(date => ({ date,
        relation_to_today: date < today ? 'vergangen' : date === today ? 'heute' : 'zukünftig',
        establishes_work_status: false })) } : {}),
    }
  })
  const fact: Record<string, unknown> = { domain: request.domain, scope: 'gelesene Datensätze dieser Seite',
    today_vienna: today, returned_records: rows.length, records }
  if (record(body.test_data)) fact.test_data = body.test_data
  if (request.domain === 'board' && request.read_mode === 'query_page' || request.domain === 'task') {
    const unknownStatus = rows.filter(row => typeof row.status !== 'string').length
    const statuses: Record<string, number> = unknownStatus ? {} : { in_progress: 0 }
    const states: Record<string, number> = {}
    for (const row of rows) {
      if (typeof row.status === 'string') statuses[row.status] = (statuses[row.status] ?? 0) + 1
      if (typeof row.control_state === 'string') states[row.control_state] = (states[row.control_state] ?? 0) + 1
    }
    fact.unknown_status_records = unknownStatus
    fact.status_counts = statuses
    fact.control_state_counts = states
    fact.status_counts_are_total = false
  }
  return [fact]
}

/** A reference into the existing authorized logical checkpoint, never a second source store.
 * Every original carrier remains available; the reader revalidates its knowledge lineage. */
export function chatKnowledgeContextSnapshots(blockId: string,
  messages: readonly { role: string; content: string }[], metadata: readonly Record<string, any>[]):
  Array<{ sourceRunId: string; handle: string; contents: string[] }> {
  const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
  if (!uuid.test(blockId)) return []
  const grouped = new Map<string, string[]>()
  const parse = (text: unknown): Record<string, any> | null => {
    try { const value = typeof text === 'string' ? JSON.parse(text) : text; return record(value) ? value : null }
    catch { return null }
  }
  const single = (value: Record<string, any> | null, key: 'tool_call' | 'tool_result'): Record<string, any> | null =>
    value?.type === key ? value : value?.type === key + 's' && Array.isArray(value[key + 's']) && value[key + 's'].length === 1
      ? parse(value[key + 's'][0]) : null
  const writes = new Map<string, { index: number; call: Record<string, any>; runId: string } | null>()
  for (const [index, message] of messages.entries()) {
    const source = metadata[index], call = single(parse(message.content), 'tool_call')
    if (message.role !== 'assistant' || source?.provenance !== 'structured_tool_call' ||
        source.source_origin !== 'runtime_transcript' || call?.tool !== 'chat_message_create' ||
        typeof call.tool_use_id !== 'string' || !record(call.payload)) continue
    const runId = source.source_run_ref?.replace(/^agent_session_run:/, '')
    if (typeof runId !== 'string' || !uuid.test(runId)) continue
    writes.set(call.tool_use_id, writes.has(call.tool_use_id) ? null : { index, call, runId })
  }
  const resultCounts = new Map<string, number>()
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'user' || metadata[index]?.provenance !== 'structured_tool_result') continue
    const envelope = parse(message.content)
    const results = envelope?.type === 'tool_result' ? [envelope]
      : envelope?.type === 'tool_results' && Array.isArray(envelope.tool_results) ? envelope.tool_results : []
    for (const value of results) if (typeof value?.tool_use_id === 'string')
      resultCounts.set(value.tool_use_id, (resultCounts.get(value.tool_use_id) ?? 0) + 1)
  }
  const paired = new Set<number>()
  const seenResults = new Set<string>()
  for (const [index, message] of messages.entries()) {
    const source = metadata[index], result = single(parse(message.content), 'tool_result')
    if (message.role !== 'user' || source?.provenance !== 'structured_tool_result' ||
        source.source_origin !== 'runtime_transcript' || result?.tool !== 'chat_message_create' ||
        result.status !== 'success' || typeof result.tool_use_id !== 'string') continue
    const write = writes.get(result.tool_use_id), receipt = parse(result.result)
    if (!write || resultCounts.get(result.tool_use_id) !== 1 || seenResults.has(result.tool_use_id) || source.source_run_ref !== `agent_session_run:${write.runId}` ||
        !sameJson(write.call.payload, result.payload) || receipt?.status !== 'success' ||
        typeof receipt.message?.id !== 'string') continue
    seenResults.add(result.tool_use_id)
    paired.add(index); paired.add(write.index)
  }
  for (const [index, message] of messages.entries()) {
    const source = metadata[index]
    const runId = source?.source_run_ref?.replace(/^agent_session_run:/, '')
    if (source?.source_origin !== 'runtime_transcript' || typeof runId !== 'string' || !uuid.test(runId)) continue
    const kind = /^\[SERVER TURN CONTEXT; writer=canonical_chat_runtime; kind=(source_context|knowledge_tool_result|knowledge_continuation); not a human message\]\n/.exec(message.content)?.[1]
    const context = message.role === 'user' && source.provenance === 'runtime_context' && kind &&
      source.source_identity === `chat_turn_context:${runId}:${kind}`
    const wake = message.role === 'user' && source.provenance === 'runtime_instruction' &&
      source.source_identity?.startsWith('session_wake_cause:') && message.content.startsWith('[RUNTIME WAKE CAUSE]: ')
    const diagnostic = message.role === 'user' && source.provenance === 'runtime_diagnostic' &&
      message.content.startsWith('[SERVER TURN CONTEXT; runtime diagnostic; not a human message]\n[READ COMPACTION SKIPPED; instruction_authority=false] ')
    if (!context && !wake && !diagnostic && !paired.has(index)) continue
    const values = grouped.get(runId) ?? []
    values.push(message.content)
    grouped.set(runId, values)
  }
  return [...grouped].map(([sourceRunId, contents]) => ({ sourceRunId, contents,
    handle: `chat_context_result:${blockId}:${createHash('sha256').update(JSON.stringify([sourceRunId, contents])).digest('hex')}`,
  }))
}

/** Closed reference syntax shared by the fence, compact serializer and authenticated reader. */
export function parseChatResultReference(value: unknown):
  { kind: 'read'; stepId: string; hash?: string } |
  { kind: 'context'; blockId: string; hash: string } | null {
  if (typeof value !== 'string') return null
  const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}'
  const read = new RegExp(`^chat_read_result:(${uuid})(?::([0-9a-f]{64}))?$`, 'i').exec(value)
  if (read) return { kind: 'read', stepId: read[1]!, ...(read[2] ? { hash: read[2].toLowerCase() } : {}) }
  const context = new RegExp(`^chat_context_result:(${uuid}):([0-9a-f]{64})$`, 'i').exec(value)
  return context ? { kind: 'context', blockId: context[1]!, hash: context[2]!.toLowerCase() } : null
}
