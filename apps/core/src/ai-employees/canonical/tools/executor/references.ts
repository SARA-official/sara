import { ContactMailEvidenceReferenceSchema, type ContactMailEvidenceReference } from '../../../../services/atomic-units/ContactMailEnrichmentContracts'
import type { RecordChangeReference } from './recordChangeReferences'
import type { SeenRecordVersion } from './writeVersions'
import { hydrateModelReferences, serializeModelReferences, type ModelReferenceState } from '../../../../toolbroker/ModelReferenceBroker'
import type { CanonicalAgentExecutorInput } from './shared'
import type { CanonicalAgentPrincipalMailRead } from './principalMailExposure'
import type { EvidenceSource } from '../../../../services/evidence-research/evidenceSource'
import { readableSourceTitle } from '@sara/contracts'
import { Marked, type Token } from 'marked'
import { getPublicAppUrl } from '../../../../utils/publicUrls'
import type { ChatSourceOmission } from '../../../../coreengine/types'
import { recordChatSourceOmission } from '../../../../services/chat/chatSemanticMessages'

export interface KnowledgePageCursorReference {
  token: string
  tenantId: string
  actorId: string
  runId: string
  brokerRunId: string
  toolCallId: string
}

export interface DocumentReadReference {
  ref: string
  assetRef: string
  assetVersionId: string
  tenantId: string
  actorId: string
  runId: string
}

export interface DocumentPageCursorReference {
  ref: string
  token: string
  tenantId: string
  actorId: string
  runId: string
}

export interface CanonicalAgentToolReferenceStore extends ModelReferenceState {
  /** Broker-held record aliases: identifiers/names/version pins only, never source bodies. */
  recordChangeReferences?: Map<string, RecordChangeReference>
  recordChangeReferenceSequence?: number
  recordChangeReferencesOmitted?: number
  /** The version of each record as this turn last saw it. Never serialized or hydrated. */
  seenVersions?: Map<string, SeenRecordVersion>
  /** What this turn deleted itself. No answer cites it any more. Never serialized or hydrated. */
  removedRecords?: ReadonlySet<string>
  documentReferences?: Map<string, DocumentReadReference>
  documentPageCursors?: Map<string, DocumentPageCursorReference>
  documentReferenceSequence?: number
  documentCursorSequence?: number
  contactMailEvidence?: Map<string, ContactMailEvidenceReference>
  knowledgePageCursors?: Map<string, KnowledgePageCursorReference>
  calendarEventRefsById: Map<string, string>
  calendarEventIdsByRef: Map<string, string>
  /** Fresh reads only. Hydrated conversation handles do not prove this turn saw an event. */
  currentCalendarReads?: Map<string, string>
  calendarRefsById: Map<string, string>
  calendarIdsByRef: Map<string, string>
  calendarSeriesRefsByKey: Map<string, string>
  calendarSeriesKeysByRef: Map<string, string>
  webSources: CanonicalAgentWebSourceReference[]
  workspaceSources: CanonicalAgentWorkspaceSourceReference[]
  /** Sources observed by tools during this runtime turn. Never serialized or hydrated. */
  currentTurnWebSources: CanonicalAgentWebSourceReference[]
  /** Current-turn evidence: actual reader records or server-loaded runtime configuration. Never hydrated. */
  currentTurnWorkspaceSources: CanonicalAgentWorkspaceSourceReference[]
  /** Where a link of the answer leads that names a record by its sign. Set for one turn, never serialized. */
  recordHref?: (target: string) => string | undefined
  /** Display-only confirmed writes; never serialized, hydrated, or used as evidence/authority. */
  currentTurnWriteDisplays?: {
    tenantId: string; userId: string; turnId: string; runId: string
    receipts: Record<string, Record<string, unknown>>
  }
  latestEvidenceResearch: CanonicalAgentLatestEvidenceResearchReference | null
  /**
   * Set when a mail reader returned the principal's mail (`./principalMailExposure.ts`); output
   * written afterwards is labelled. Session-scoped: serialized with the runtime references and
   * re-read when the next run of the session starts.
   */
  principalMailRead?: CanonicalAgentPrincipalMailRead | null
  /** Why mail readers are refused for the rest of this run (a foreign redirect). Run-scoped. */
  principalMailRefusal?: string | null
}

export interface CanonicalAgentWebSourceReference {
  title: string
  url: string
  source: string | null
  tool: 'web_search' | 'web_page_read' | 'web_browse' | 'connected_system_read'
  evidence_level?: 'discovery' | 'page_content'
}

export interface CanonicalAgentWorkspaceSourceReference {
  /** Exact display of a revalidated previous mail. For title resolution only. */
  priorMailDisplay?: string
  as_of?: string | null
  read_receipt?: string
  title: string
  url?: string
  /** Ready Markdown issued by the current reader, never reconstructed from model-supplied IDs. */
  citation?: string
  kind: string
  entity_type?: string
  entity_id?: string
  evidence_ids?: string[]
  description?: string
  /** runtime_context marks loaded configuration, never an executed provider/tool read. */
  tool:
    | 'evidence_research_start'
    | 'evidence_report_create'
    | 'connected_system_read'
    | 'workspace_read'
    | 'uconnector_connection_action'
    | 'runtime_context'
  purpose?: 'source' | 'result'
}

export interface CanonicalAgentLatestEvidenceResearchReference {
  title: string
  report_markdown?: string
  short_conclusion?: string
  sources: CanonicalAgentWorkspaceSourceReference[]
}

/** Merge persisted reader evidence without letting an unnamed legacy entry erase a known reader. */
export function mergePrincipalMailRead(
  store: CanonicalAgentToolReferenceStore,
  incoming: CanonicalAgentPrincipalMailRead
): void {
  const current = store.principalMailRead
  const currentReader = current?.authUserId?.trim() || null
  const incomingReader = incoming.authUserId?.trim() || null
  const conflictingReaders = current?.conflictingReaders === true || incoming.conflictingReaders === true ||
    (currentReader !== null && incomingReader !== null && currentReader !== incomingReader)
  const legacyUnconfirmed = current?.legacyUnconfirmed === true || incoming.legacyUnconfirmed === true ||
    incomingReader === null || (current !== null && current !== undefined && currentReader === null)
  const validTimes = [current?.legacyReReadAt, incoming.legacyReReadAt]
    .filter((value): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)))
    .sort((a, b) => Date.parse(b) - Date.parse(a))
  store.principalMailRead = {
    authUserId: conflictingReaders ? null : currentReader ?? incomingReader,
    ...(legacyUnconfirmed ? { legacyUnconfirmed: true } : {}),
    ...(conflictingReaders ? { conflictingReaders: true } : {}),
    ...(validTimes[0] ? { legacyReReadAt: validTimes[0] } : {}),
  }
}

export const CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA =
  'sara.canonical-agent.runtime-references.v2' as const

const MAX_WEB_SOURCE_REFERENCES = 12
const MAX_WORKSPACE_SOURCE_REFERENCES = 96
const MAX_PERSISTED_WORKSPACE_SOURCE_REFERENCES = 64
const MAX_PERSISTED_EVIDENCE_SOURCES = 32
const MAX_PERSISTED_SCOPED_REFERENCES = 512
const MAX_RUNTIME_REFERENCE_SNAPSHOT_BYTES = 65_000

function workspaceSourceKey(source: CanonicalAgentWorkspaceSourceReference): string {
  return `${source.kind}:${source.entity_id ?? ''}:${source.url ?? ''}:${source.title}`
}

function pushWorkspaceSource(
  sources: CanonicalAgentWorkspaceSourceReference[],
  source: CanonicalAgentWorkspaceSourceReference,
  maximum = MAX_WORKSPACE_SOURCE_REFERENCES
): void {
  const key = workspaceSourceKey(source)
  const existing = sources.find((entry) => workspaceSourceKey(entry) === key)
  if (existing) {
    if (source.citation) existing.citation = source.citation
    // A revalidated result can already occupy this slot when a fresh read
    // arrives. Never attach the earlier page to the newer measurement.
    if (source.as_of && (!existing.as_of || Date.parse(source.as_of) > Date.parse(existing.as_of))) {
      existing.as_of = source.as_of
      if (source.read_receipt) existing.read_receipt = source.read_receipt
      else delete existing.read_receipt
    }
    return
  }
  sources.push(source)
  if (sources.length > maximum) {
    sources.splice(0, sources.length - maximum)
  }
}

function rememberWebSourceIn(
  sources: CanonicalAgentWebSourceReference[],
  normalized: CanonicalAgentWebSourceReference
): void {
  const existingIndex = sources.findIndex((existing) => existing.url === normalized.url)
  if (existingIndex >= 0) {
    if (
      normalized.evidence_level === 'page_content' &&
      sources[existingIndex]?.evidence_level !== 'page_content'
    ) {
      sources[existingIndex] = normalized
    }
    return
  }
  sources.push(normalized)
  if (sources.length > MAX_WEB_SOURCE_REFERENCES) {
    sources.splice(0, sources.length - MAX_WEB_SOURCE_REFERENCES)
  }
}

export function getReferenceStore(
  input: CanonicalAgentExecutorInput
): CanonicalAgentToolReferenceStore {
  if (input.referenceStore) {
    input.referenceStore.calendarSeriesRefsByKey ??= new Map()
    input.referenceStore.calendarSeriesKeysByRef ??= new Map()
    input.referenceStore.webSources ??= []
    input.referenceStore.workspaceSources ??= []
    input.referenceStore.currentTurnWebSources ??= []
    input.referenceStore.currentTurnWorkspaceSources ??= []
    input.referenceStore.latestEvidenceResearch ??= null
    return input.referenceStore
  }
  input.referenceStore = {
    calendarEventRefsById: new Map(),
    calendarEventIdsByRef: new Map(),
    calendarRefsById: new Map(),
    calendarIdsByRef: new Map(),
    calendarSeriesRefsByKey: new Map(),
    calendarSeriesKeysByRef: new Map(),
    webSources: [],
    workspaceSources: [],
    currentTurnWebSources: [],
    currentTurnWorkspaceSources: [],
    latestEvidenceResearch: null,
  }
  return input.referenceStore
}

const RECEIPT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type KnowledgeCursorScope = { tenantId: string; actorId?: string | null; runId?: string | null }

/** Only a successful canonical page receipt may bind its existing public broker ID. */
export function rememberKnowledgePageCursor(
  input: CanonicalAgentExecutorInput,
  output: unknown
): void {
  const envelope = objectRecord(output)
  const result = objectRecord(envelope?.result)
  const meta = objectRecord(result?.read_adapter_meta)
  const coverage = objectRecord(meta?.coverage)
  const continuation = objectRecord(meta?.continuation)
  const brokerRunId = envelope?.broker_run_id
  const token = continuation?.token
  if (result?.status !== 'success' && result?.status !== 'partial') return
  if (meta?.query_shape !== 'knowledge.object_page' && meta?.query_shape !== 'knowledge.historical_search') return
  if (coverage?.has_more !== true || continuation?.supported !== true || typeof token !== 'string' || !token) return
  if (typeof brokerRunId !== 'string' || !RECEIPT_UUID.test(brokerRunId) || !input.userId || !input.runtime?.runId || !input.runtime.toolCallId) return
  const store = getReferenceStore(input)
  store.knowledgePageCursors ??= new Map()
  store.knowledgePageCursors.set(brokerRunId, {
    token, tenantId: input.tenantId, actorId: input.userId, runId: input.runtime.runId,
    brokerRunId, toolCallId: input.runtime.toolCallId,
  })
  const cue = `NEXT PAGE (${meta.query_shape}): knowledge_cursor=${brokerRunId}, this leaf's arguments unchanged (question/omissions too); row prefix+suffix tokens open returned-row DETAIL only.`
  if (Array.isArray(meta.limitations)) {
    if (!meta.limitations.includes(cue)) meta.limitations.unshift(cue)
  } else if (meta.limitations == null) meta.limitations = [cue]
}

/** Alias resolution copies exact bytes only; the adapter still authenticates and binds the token. */
export function resolveKnowledgePageCursor(
  store: CanonicalAgentToolReferenceStore,
  scope: KnowledgeCursorScope,
  cursor: unknown
): { kind: 'raw' } | { kind: 'resolved'; token: string } | { kind: 'unavailable' } {
  if (typeof cursor !== 'string' || !RECEIPT_UUID.test(cursor)) return { kind: 'raw' }
  const entry = store.knowledgePageCursors?.get(cursor)
  if (!entry || entry.brokerRunId !== cursor || entry.tenantId !== scope.tenantId ||
    !scope.actorId || entry.actorId !== scope.actorId || !scope.runId || entry.runId !== scope.runId) {
    return { kind: 'unavailable' }
  }
  return { kind: 'resolved', token: entry.token }
}

type DocumentScope = { tenantId: string; actorId: string; runId: string }
const DOCUMENT_REF = /^datei_[1-9]\d*$/
// Such as Task_1 or Board_record_12, the sign of a receipt as a link target.
const RECORD_SIGN = /^[A-Z][a-z]+(?:_[a-z]+)*_[1-9]\d*$/
const DOCUMENT_PAGE_REF = /^dateiseite_[1-9]\d*$/

function documentScope(input: CanonicalAgentExecutorInput): DocumentScope | null {
  return input.userId && input.runtime?.runId
    ? { tenantId: input.tenantId, actorId: input.userId, runId: input.runtime.runId } : null
}

function sameDocumentScope(entry: DocumentScope, scope: DocumentScope): boolean {
  return entry.tenantId === scope.tenantId && entry.actorId === scope.actorId && entry.runId === scope.runId
}

/** The sign of one exact file version in this run. The same version keeps its sign. It selects, it never grants. */
export function issueDocumentReference(store: CanonicalAgentToolReferenceStore, scope: DocumentScope,
  assetRef: string, assetVersionId: string): DocumentReadReference {
  store.documentReferences ??= new Map()
  let entry = [...store.documentReferences.values()].find(existing =>
    sameDocumentScope(existing, scope) && existing.assetRef === assetRef && existing.assetVersionId === assetVersionId)
  if (!entry) {
    store.documentReferenceSequence = (store.documentReferenceSequence ?? 0) + 1
    entry = { ref: `datei_${store.documentReferenceSequence}`, assetRef, assetVersionId, ...scope }
    store.documentReferences.set(entry.ref, entry)
  }
  return entry
}

/** Add only issued display handles; canonical file/version refs and page tokens stay intact. */
export function rememberDocumentReadReferences(
  input: CanonicalAgentExecutorInput,
  output: unknown,
  _request: Record<string, unknown>
): void {
  const scope = documentScope(input)
  const envelope = objectRecord(output)
  const result = objectRecord(envelope?.result)
  if (!scope || !result || result.error_code || result.ok === false || !Array.isArray(result.records)) return
  const store = getReferenceStore(input)
  store.documentReferences ??= new Map()
  store.documentPageCursors ??= new Map()
  const provenance = objectRecord(result.provenance)
  const meta = objectRecord(result.read_adapter_meta)
  // Direct broker document reads use the same authorized version-bearing rows, but have
  // their own continuation contract. Never treat another broker capability as documents.
  if (!meta && objectRecord(envelope?.capability)?.id !== 'sara.document.retrieval') return
  const sourceRefs = new Set(Array.isArray(provenance?.source_refs) ? provenance.source_refs : [])
  const pageReferences = new Map<string, { ref: string; href: string; version: string }>()
  const ambiguousPageReferences = new Set<string>()
  const remember = (value: unknown): string | null => {
    const row = objectRecord(value)
    if (!row || typeof row.ref !== 'string' || !/^asset:[0-9a-f-]{36}$/i.test(row.ref) || !sourceRefs.has(row.ref)) return null
    const version = row.asset_version_id ?? row.extracted_text_version_id
    if (typeof version !== 'string' || !RECEIPT_UUID.test(version)) return null
    const entry = issueDocumentReference(store, scope, row.ref, version)
    row.model_ref = entry.ref
    // Only this exact authorized, actor/run-scoped binding can mint an in-app link. The
    // destination uses the existing DAM route; source-provided URLs are never copied here.
    row.model_href = documentReadHref(entry.assetRef)
    const previous = pageReferences.get(row.ref)
    if (previous && previous.version !== version) {
      pageReferences.delete(row.ref)
      ambiguousPageReferences.add(row.ref)
    } else if (!ambiguousPageReferences.has(row.ref)) {
      pageReferences.set(row.ref, { ref: entry.ref, href: row.model_href, version })
    }
    return entry.ref
  }
  for (const value of result.records) {
    const row = objectRecord(value)
    if (!row) continue
    const direct = remember(row)
    // Siblings were authorized independently by the canonical gateway and must also occur in
    // its provenance; sharing a recording never grants access to another file.
    for (const related of Array.isArray(row.related_files) ? row.related_files : []) remember(related)
    const context = objectRecord(row.source_context)
    const contexts = Array.isArray(context?.records) ? context.records : []
    const contextRefs = contexts.map(remember).filter((ref): ref is string => ref !== null)
    if (!direct && contextRefs.length && (typeof row.ref !== 'string' || contexts.some(value => objectRecord(value)?.ref === row.ref))) {
      row.model_ref = contextRefs[0]
      const boundContext = contexts.map(objectRecord).find(contextRow => contextRow?.model_ref === contextRefs[0])
      if (typeof boundContext?.model_href === 'string') row.model_href = boundContext.model_href
    }
  }
  // Byte-page business sidecars have no independent version selector. Bind them only through
  // the exact version-bearing source_context issued in this same canonical page.
  const sidecars = [result, ...result.records.map(objectRecord).filter((row): row is Record<string, unknown> => row !== null)]
  for (const carrier of sidecars) {
    for (const value of Array.isArray(carrier.model_documents) ? carrier.model_documents : []) {
      const document = objectRecord(value)
      const ref = typeof document?.ref === 'string' ? pageReferences.get(document.ref) : undefined
      if (document && ref) {
        document.model_ref = ref.ref
        document.model_href = ref.href
      }
      const parent = typeof document?.related_to_ref === 'string' ? pageReferences.get(document.related_to_ref) : undefined
      if (document && parent) document.related_to_model_ref = parent.ref
    }
  }
  // Direct requests must remember their outer selector-bound token, never the enclosed
  // adapter cursor. The same scoped alias store serves both canonical entry points.
  const directDocument = _request.domain !== 'document' && objectRecord(envelope?.capability)?.id === 'sara.document.retrieval'
  const continuation = objectRecord(directDocument ? result.continuation : meta?.continuation)
  if (continuation?.supported === true && typeof continuation.token === 'string' && continuation.token.length) {
    let entry = [...store.documentPageCursors.values()].find(existing =>
      sameDocumentScope(existing, scope) && existing.token === continuation.token)
    if (!entry) {
      store.documentCursorSequence = (store.documentCursorSequence ?? 0) + 1
      const ref = `dateiseite_${store.documentCursorSequence}`
      entry = { ref, token: continuation.token, ...scope }
      store.documentPageCursors.set(ref, entry)
    }
    continuation.model_cursor = entry.ref
  }
}

function documentReadHref(assetRef: string): string {
  return `/dam?asset=${encodeURIComponent(assetRef.slice('asset:'.length))}`
}

/** Resolve display-only Markdown handles through their existing actor/run binding. */
export function resolveDocumentReadLinks(input: CanonicalAgentExecutorInput, markdown: string): string {
  const parser = new Marked({ gfm: true })
  return rewriteDocumentMarkdown(markdown, parser, token => {
    if (token.type === 'link' && RECORD_SIGN.test(token.href)) {
      const href = input.referenceStore?.recordHref?.(token.href)
      // A sign that names nothing here leads nowhere. Its words stay.
      const linked = href && token.raw.replace('](' + token.href, () => '](' + href)
      return linked && linked !== token.raw ? linked : token.text
    }
    if (token.type !== 'link' || !DOCUMENT_REF.test(token.href)) return token.raw
    const resolution = resolveDocumentReadReference(input, token.href)
    if (resolution.kind !== 'resolved') return token.raw
    // Reference-style links cannot be rewritten in place. Drop their destination below.
    return token.raw.replace(/(\]\(\s*)<?datei_[1-9]\d*>?(\s*(?:(?:"[^"]*"|'[^']*'|\([^)]*\))\s*)?\))$/u,
      (_match, prefix: string, suffix: string) => prefix + documentReadHref(resolution.entry.assetRef) + suffix)
  })
}

/** Render unissued file destinations as text, keeping the surrounding answer. */
export function presentDocumentReadLinks(
  input: CanonicalAgentExecutorInput, markdown: string,
): { text: string; source_omissions: ChatSourceOmission[] } {
  const resolved = resolveDocumentReadLinks(input, markdown)
  const parser = new Marked({ gfm: true })
  const hrefs = findUnissuedDocumentReadHrefs(input, resolved)
  const unissued = new Set(hrefs)
  if (!unissued.size) return { text: resolved, source_omissions: [] }

  const literalBareDestinations = (value: string, destinations: ReadonlySet<string>) =>
    value.replace(/(^|[\s(])(\/dam\?[^\s)\]}<]+)/gu, (raw, prefix: string, href: string) =>
      destinations.has(href) ? prefix + literalMarkdown(href) : raw)
  const text = rewriteDocumentMarkdown(resolved, parser, token => {
    if (token.type === 'link' && unissued.has(token.href)) {
      if (token.text === token.href) return literalMarkdown(token.text)
      const labelDestinations = new Set(unissuedDocumentReadHrefs(input, token.text))
      const label = literalBareDestinations(token.text, labelDestinations)
      return label === token.text && labelDestinations.size ? literalMarkdown(label) : label
    }
    return token.type === 'text' ? literalBareDestinations(token.raw, unissued) : token.raw
  })
  return { text, source_omissions: [...unissued].map(href => recordChatSourceOmission(
    href.startsWith('datei_') ? 'ordinal' : 'url', 'link_not_issued', href,
  )) }
}

function literalMarkdown(value: string): string {
  let longest = 0
  for (const match of value.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length)
  const fence = '`'.repeat(longest + 1)
  return value.startsWith('`') || value.endsWith('`') ? `${fence} ${value} ${fence}` : `${fence}${value}${fence}`
}

function rewriteDocumentMarkdown(markdown: string, parser: Marked, project: (token: Token) => string): string {
  const rewrite = (source: string, tokens: Token[]): string => {
    let cursor = 0
    let result = ''
    for (const token of tokens) {
      const start = source.indexOf(token.raw, cursor)
      if (start < 0 || !token.raw) continue
      let replacement = project(token)
      if (replacement === token.raw && !['code', 'codespan', 'blockquote', 'html', 'image', 'link'].includes(token.type)) {
        const nested = token as Token & { tokens?: Token[]; items?: Token[];
          header?: { tokens: Token[] }[]; rows?: { tokens: Token[] }[][] }
        const children = nested.tokens ?? nested.items ??
          (nested.header ? [...nested.header, ...(nested.rows ?? []).flat()].flatMap(cell => cell.tokens) : [])
        replacement = rewrite(token.raw, children)
      }
      result += source.slice(cursor, start) + replacement
      cursor = start + token.raw.length
    }
    return result + source.slice(cursor)
  }
  return rewrite(markdown, parser.lexer(markdown))
}

/** Validate only clickable DAM file destinations, not business prose or historical code/quotes.
 * Retain validation for legacy URL destinations and reject unresolved document handles. */
export function unissuedDocumentReadHrefs(input: CanonicalAgentExecutorInput, markdown: string): string[] {
  return [...new Set(findUnissuedDocumentReadHrefs(input, markdown))]
}

function findUnissuedDocumentReadHrefs(input: CanonicalAgentExecutorInput, markdown: string): string[] {
  const parser = new Marked({ gfm: true })
  const tokens = parser.lexer(markdown)
  const ignored = new Set<Token>()
  parser.walkTokens(tokens, token => {
    if (ignored.has(token)) return
    if (token.type === 'blockquote') parser.walkTokens([token], child => { ignored.add(child) })
    // Link-label text is not another destination. Code tokens have no parsed link children.
    else if (token.type === 'link' && Array.isArray(token.tokens)) {
      parser.walkTokens(token.tokens, child => { ignored.add(child) })
    }
  })
  const hrefs: string[] = []
  parser.walkTokens(tokens, token => {
    if (ignored.has(token)) return
    if (token.type === 'link' && typeof token.href === 'string') hrefs.push(token.href)
    else if (token.type === 'text') {
      // MarkdownBody also makes bare internal paths clickable. Match that technical route
      // only; the Markdown lexer keeps inline/fenced code out of these text tokens.
      for (const match of token.raw.matchAll(/(?:^|[\s(])(\/dam\?[^\s)\]}<]+)/gu)) hrefs.push(match[1]!)
    }
  })
  const scope = documentScope(input)
  const issued = new Set(scope ? [...(getReferenceStore(input).documentReferences?.values() ?? [])]
    .filter(entry => sameDocumentScope(entry, scope)).map(entry => documentReadHref(entry.assetRef)) : [])
  let appOrigin: string | null = null
  try { appOrigin = new URL(getPublicAppUrl()).origin } catch { /* DAM links fail closed below. */ }
  return hrefs.filter(href => {
    if (href.startsWith('datei_')) return true // unresolved/foreign handle is never a clickable file
    let url: URL
    try { url = new URL(href, appOrigin ?? 'https://invalid.invalid') } catch { return false }
    if (url.pathname !== '/dam' || !url.searchParams.has('asset')) return false
    const canonical = `${url.pathname}${url.search}`
    // An external host, added query/hash, or changed asset selector is not the issued link.
    // No UUID repair, redirect, database fallback or model-provided authority is involved.
    return !appOrigin || url.origin !== appOrigin || Boolean(url.username || url.password || url.hash) ||
      !(href.startsWith('/') || /^https?:\/\//iu.test(href)) || !issued.has(canonical)
  })
}

export function resolveDocumentReadReference(
  input: CanonicalAgentExecutorInput,
  ref: unknown
): { kind: 'raw' } | { kind: 'resolved'; entry: DocumentReadReference } | { kind: 'unavailable' } {
  if (typeof ref !== 'string' || !DOCUMENT_REF.test(ref)) return { kind: 'raw' }
  const scope = documentScope(input)
  const entry = getReferenceStore(input).documentReferences?.get(ref)
  if (!scope || !entry || !sameDocumentScope(entry, scope)) return { kind: 'unavailable' }
  return { kind: 'resolved', entry }
}

/** Copy only this actor/run's issued token. The canonical reader still verifies its original selectors. */
export function resolveDocumentPageCursor(
  input: CanonicalAgentExecutorInput,
  cursor: unknown,
  _request: Record<string, unknown>
): { kind: 'raw' } | { kind: 'resolved'; token: string } | { kind: 'unavailable' } {
  if (typeof cursor !== 'string' || !DOCUMENT_PAGE_REF.test(cursor)) return { kind: 'raw' }
  const scope = documentScope(input)
  const entry = getReferenceStore(input).documentPageCursors?.get(cursor)
  if (!scope || !entry || !sameDocumentScope(entry, scope)) return { kind: 'unavailable' }
  return { kind: 'resolved', token: entry.token }
}

export function rememberWebSource(
  input: CanonicalAgentExecutorInput,
  source: CanonicalAgentWebSourceReference
): void {
  if (!source.url.startsWith('http://') && !source.url.startsWith('https://')) return
  const store = getReferenceStore(input)
  const normalized: CanonicalAgentWebSourceReference = {
    title: source.title.trim().slice(0, 240) || source.url,
    url: source.url,
    source: source.source,
    tool: source.tool,
    evidence_level: source.evidence_level,
  }
  rememberWebSourceIn(store.webSources, normalized)
  rememberWebSourceIn(store.currentTurnWebSources, normalized)
}

export function rememberWorkspaceSource(
  input: CanonicalAgentExecutorInput,
  source: CanonicalAgentWorkspaceSourceReference
): void {
  const store = getReferenceStore(input)
  const normalized = {
    title: readableSourceTitle(source.title, source.entity_type ?? source.kind).slice(0, 240),
    ...(source.as_of && Number.isFinite(Date.parse(source.as_of)) ? { as_of: source.as_of } : {}),
    ...(source.read_receipt && RECEIPT_UUID.test(source.read_receipt) ? { read_receipt: source.read_receipt } : {}),
    url: source.url?.slice(0, 2_048),
    ...(source.citation ? { citation: source.citation } : {}),
    kind: source.kind.slice(0, 120),
    entity_type: source.entity_type?.slice(0, 160),
    entity_id: source.entity_id?.slice(0, 240),
    evidence_ids: source.evidence_ids?.slice(0, 12).map((value) => value.slice(0, 160)),
    description: source.description?.trim().slice(0, 320),
    tool: source.tool,
    purpose: source.purpose,
  }
  pushWorkspaceSource(store.workspaceSources, normalized)
  // Every authorized source read in this turn must stay resolvable when the model cites it.
  // Only the separate cross-turn history above uses the bounded reference ring.
  pushWorkspaceSource(store.currentTurnWorkspaceSources, normalized, Infinity)
}

export const rememberedWorkspaceSources = (store: CanonicalAgentToolReferenceStore | undefined): ReadonlySet<object> =>
  new Set([...store?.workspaceSources ?? [], ...store?.currentTurnWorkspaceSources ?? []])

/** A read registers its sources before its check. What it registered and did not deliver is no source of this turn,
 * and neither is an entry the check refused, whoever read it before. `known` was remembered before this read. */
export function forgetWithheldSources(store: CanonicalAgentToolReferenceStore | undefined, known: ReadonlySet<object>,
  read: string, delivered: string | undefined, refused: ReadonlySet<string> | undefined): void {
  if (!store) return
  const ids = (text: string) => new Set(text.toLowerCase().match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g))
  const named = ids(read), shown = ids(delivered ?? '')
  for (const sources of [store.workspaceSources, store.currentTurnWorkspaceSources])
    sources?.splice(0, sources.length, ...sources.filter(source => {
      const id = source.entity_id?.slice(source.entity_id.lastIndexOf(':') + 1).toLowerCase()
      return !id || !refused?.has(id) && (known.has(source) || !named.has(id) || shown.has(id))
    }))
}

export function rememberEvidenceResearchResult(
  input: CanonicalAgentExecutorInput,
  result: {
    report_markdown?: unknown
    research?: { short_conclusion?: unknown } | null
    sources?: unknown
  },
  fallbackTitle: string
): void {
  const reportMarkdown =
    typeof result.report_markdown === 'string' ? result.report_markdown.trim() : ''
  if (!reportMarkdown) return

  const sources = Array.isArray(result.sources)
    ? result.sources
        .filter(
          (source): source is EvidenceSource =>
            Boolean(source) &&
            typeof source === 'object' &&
            typeof (source as EvidenceSource).title === 'string'
        )
        .map((source) => ({
          title: source.title,
          url: source.url,
          kind: source.kind,
          entity_type: source.entity_type,
          entity_id: source.entity_id,
          evidence_ids: source.evidence_ids,
          description: source.description,
          tool: 'evidence_research_start' as const,
          purpose: source.purpose,
        }))
        .slice(0, MAX_WORKSPACE_SOURCE_REFERENCES)
    : []

  for (const source of sources) {
    rememberWorkspaceSource(input, source)
  }

  const store = getReferenceStore(input)
  store.latestEvidenceResearch = {
    title: fallbackTitle.trim().slice(0, 180) || 'Evidence Research Dossier',
    report_markdown: reportMarkdown,
    short_conclusion:
      typeof result.research?.short_conclusion === 'string'
        ? result.research.short_conclusion
        : undefined,
    sources,
  }
}

function sourceTool(value: unknown): CanonicalAgentWorkspaceSourceReference['tool'] {
  switch (value) {
    case 'evidence_report_create':
    case 'connected_system_read':
    case 'workspace_read':
    case 'uconnector_connection_action':
    case 'runtime_context':
      return value
    default:
      return 'evidence_research_start'
  }
}

function normalizeWorkspaceSource(value: unknown): CanonicalAgentWorkspaceSourceReference | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const source = value as Record<string, unknown>
  const title = typeof source.title === 'string' ? source.title.trim().slice(0, 240) : ''
  const kind = typeof source.kind === 'string' ? source.kind.trim().slice(0, 120) : ''
  if (!title || !kind) return null
  return {
    title,
    url: typeof source.url === 'string' ? source.url.slice(0, 2_048) : undefined,
    kind,
    entity_type:
      typeof source.entity_type === 'string' ? source.entity_type.slice(0, 160) : undefined,
    entity_id: typeof source.entity_id === 'string' ? source.entity_id.slice(0, 240) : undefined,
    evidence_ids: Array.isArray(source.evidence_ids)
      ? source.evidence_ids
          .filter((item): item is string => typeof item === 'string')
          .slice(0, 12)
          .map((item) => item.slice(0, 160))
      : undefined,
    description:
      typeof source.description === 'string' ? source.description.trim().slice(0, 320) : undefined,
    tool: sourceTool(source.tool),
    purpose:
      source.purpose === 'result' ? 'result' : source.purpose === 'source' ? 'source' : undefined,
  }
}

function sourceForSnapshot(
  source: CanonicalAgentWorkspaceSourceReference
): CanonicalAgentWorkspaceSourceReference {
  return {
    title: source.title.slice(0, 240),
    url: source.url?.slice(0, 2_048),
    kind: source.kind.slice(0, 120),
    entity_type: source.entity_type?.slice(0, 160),
    entity_id: source.entity_id?.slice(0, 240),
    evidence_ids: source.evidence_ids?.slice(0, 12).map((value) => value.slice(0, 160)),
    description: source.description?.slice(0, 320),
    tool: source.tool,
    purpose: source.purpose,
  }
}

function persistedScopedEntries(
  entries: IterableIterator<[string, string]>,
  valueKey: 'id' | 'key'
): Array<Record<string, string>> {
  return Array.from(entries)
    .slice(-MAX_PERSISTED_SCOPED_REFERENCES)
    .map(([ref, value]) => ({ ref, [valueKey]: value }))
}

export function serializeReferenceStore(
  store: CanonicalAgentToolReferenceStore
): Record<string, unknown> {
  const workspaceSources = store.workspaceSources
    .slice(-MAX_PERSISTED_WORKSPACE_SOURCE_REFERENCES)
    .map(sourceForSnapshot)
  const latestEvidenceSources = (store.latestEvidenceResearch?.sources ?? [])
    .slice(0, MAX_PERSISTED_EVIDENCE_SOURCES)
    .map(sourceForSnapshot)
  const snapshot: Record<string, any> = {
    ...(store.recordChangeReferences?.size || store.recordChangeReferenceSequence || store.recordChangeReferencesOmitted ? {
      record_change_references: [...(store.recordChangeReferences?.values() ?? [])],
      record_change_reference_sequence: store.recordChangeReferenceSequence ?? 0,
      record_change_references_omitted: store.recordChangeReferencesOmitted ?? 0,
      record_change_reference_recovery: 'Record handles are tenant/user/run/turn scoped. Re-read the same authorized selection if a handle or version is unavailable after recovery. Omitted bindings grant no write authority.',
    } : {}),
    ...(store.knowledgePageCursors?.size ? {
      knowledge_page_cursors: Array.from(store.knowledgePageCursors.values()).slice(-MAX_PERSISTED_SCOPED_REFERENCES),
      knowledge_page_cursors_omitted: Math.max(0, store.knowledgePageCursors.size - MAX_PERSISTED_SCOPED_REFERENCES),
    } : {}),
    ...(store.contactMailEvidence?.size ? {
      contact_mail_evidence: Array.from(store.contactMailEvidence.values()),
      contact_mail_evidence_omitted: 0,
      contact_mail_evidence_recovery: 'If an evidenceRef or formality_cursor is unavailable after recovery, call crm_contact_enrich_from_mail for the same contact with selections=[] and no cursor to re-read current own-Sent evidence. Omitted references grant no authority.',
    } : {}),
    ...(store.documentReferences?.size || store.documentPageCursors?.size || store.documentReferenceSequence || store.documentCursorSequence ? {
      document_references: [...(store.documentReferences?.values() ?? [])],
      document_page_cursors: [...(store.documentPageCursors?.values() ?? [])],
      document_reference_sequence: store.documentReferenceSequence ?? 0,
      document_cursor_sequence: store.documentCursorSequence ?? 0,
      document_references_omitted: 0,
      document_page_cursors_omitted: 0,
      document_reference_recovery: 'Document handles are actor/run scoped. If a handle is unavailable after recovery, re-enumerate the same document selection through workspace_read and use newly issued handles; no missing handle grants authority. Canonical originals remain in the durable read protocol.',
    } : {}),
    schema: CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA,
    snapshot_kind: 'canonical',
    calendar_events: persistedScopedEntries(store.calendarEventIdsByRef.entries(), 'id'),
    calendars: persistedScopedEntries(store.calendarIdsByRef.entries(), 'id'),
    calendar_series: persistedScopedEntries(store.calendarSeriesKeysByRef.entries(), 'key'),
    web_sources: store.webSources.slice(-MAX_WEB_SOURCE_REFERENCES),
    workspace_sources: workspaceSources,
    latest_evidence_research: store.latestEvidenceResearch
      ? {
          title: store.latestEvidenceResearch.title.slice(0, 180),
          short_conclusion: store.latestEvidenceResearch.short_conclusion?.slice(0, 1_000) ?? null,
          sources: latestEvidenceSources,
          report_storage: 'originating_tool_result',
        }
      : null,
    ...(store.principalMailRead
      ? { principal_mail_read: {
          auth_user_id: store.principalMailRead.authUserId ?? null,
          ...(typeof store.principalMailRead.legacyUnconfirmed === 'boolean'
            ? { unconfirmed_legacy_mail: store.principalMailRead.legacyUnconfirmed } : {}),
          ...(store.principalMailRead.legacyReReadAt
            ? { legacy_reread_at: store.principalMailRead.legacyReReadAt } : {}),
          ...(typeof store.principalMailRead.conflictingReaders === 'boolean'
            ? { conflicting_readers: store.principalMailRead.conflictingReaders } : {}),
        } }
      : {}),
  }

  // Alias metadata must not displace existing source references. Omit complete aliases first;
  // their full raw tokens remain in the original tool result and unavailable aliases refuse.
  // New alias metadata must yield first; it must not displace the existing source snapshots.
  while (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_RUNTIME_REFERENCE_SNAPSHOT_BYTES &&
    snapshot.record_change_references?.length > 0) {
    const removed = snapshot.record_change_references.splice(0, Math.max(1, Math.ceil(snapshot.record_change_references.length / 4)))
    snapshot.record_change_references_omitted += removed.length
  }
  while (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_RUNTIME_REFERENCE_SNAPSHOT_BYTES &&
    snapshot.knowledge_page_cursors?.length > 0) {
    snapshot.knowledge_page_cursors.shift()
    snapshot.knowledge_page_cursors_omitted++
  }

  while (
    Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_RUNTIME_REFERENCE_SNAPSHOT_BYTES &&
    snapshot.workspace_sources.length > 8
  ) {
    snapshot.workspace_sources.shift()
  }
  while (
    Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_RUNTIME_REFERENCE_SNAPSHOT_BYTES &&
    snapshot.latest_evidence_research?.sources?.length > 8
  ) {
    snapshot.latest_evidence_research.sources.pop()
  }
  if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_RUNTIME_REFERENCE_SNAPSHOT_BYTES) {
    snapshot.workspace_sources = snapshot.workspace_sources.map(
      (source: CanonicalAgentWorkspaceSourceReference) => ({
        ...source,
        description: undefined,
        evidence_ids: source.evidence_ids?.slice(0, 4),
        url: source.url?.slice(0, 512),
      })
    )
    if (snapshot.latest_evidence_research?.sources) {
      snapshot.latest_evidence_research.sources = snapshot.latest_evidence_research.sources.map(
        (source: CanonicalAgentWorkspaceSourceReference) => ({
          ...source,
          description: undefined,
          evidence_ids: source.evidence_ids?.slice(0, 4),
          url: source.url?.slice(0, 512),
        })
      )
    }
  }
  const shrinkOrder = [
    'record_change_references',
    'document_references',
    'document_page_cursors',
    'contact_mail_evidence',
    'knowledge_page_cursors',
    'calendar_events',
    'calendars',
    'calendar_series',
    'web_sources',
    'workspace_sources',
  ] as const
  while (
    Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_RUNTIME_REFERENCE_SNAPSHOT_BYTES
  ) {
    const key = shrinkOrder.find(
      (candidate) => Array.isArray(snapshot[candidate]) && snapshot[candidate].length > 0
    )
    if (key) {
      const removed = snapshot[key].splice(0, Math.max(1, Math.ceil(snapshot[key].length / 4)))
      if (key === 'record_change_references') snapshot.record_change_references_omitted += removed.length
      if (key === 'document_references') snapshot.document_references_omitted += removed.length
      if (key === 'document_page_cursors') snapshot.document_page_cursors_omitted += removed.length
      if (key === 'contact_mail_evidence') snapshot.contact_mail_evidence_omitted += removed.length
      if (key === 'knowledge_page_cursors') snapshot.knowledge_page_cursors_omitted += removed.length
      continue
    }
    if (snapshot.latest_evidence_research?.sources?.length > 0) {
      snapshot.latest_evidence_research.sources.splice(
        Math.max(0, Math.floor((snapshot.latest_evidence_research.sources.length * 3) / 4))
      )
      continue
    }
    break
  }

  // Identity selection must survive recovery exactly. Keep broker bindings outside
  // source-preview shrinking; dropping aliases would invalidate an already frozen tape.
  if (store.modelReferences?.size) snapshot.model_references = serializeModelReferences(store)
  return snapshot
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      return objectRecord(JSON.parse(value))
    } catch {
      return null
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function isCanonicalRuntimeReferenceEntry(value: unknown): boolean {
  const record = objectRecord(value)
  if (!record) return false
  if (record.schema !== CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA) return true
  return record.snapshot_kind !== 'unchanged'
}

export function selectLatestRuntimeReferenceEntry(entries: unknown[]): unknown[] {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const record = objectRecord(entries[index])
    if (!record) continue
    if (
      record.schema === CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA &&
      record.snapshot_kind === 'unchanged'
    ) {
      continue
    }
    return [record]
  }
  return []
}

export function hydrateReferenceStore(
  store: CanonicalAgentToolReferenceStore,
  entries: unknown[] | undefined
): void {
  for (const entry of entries ?? []) {
    const record = objectRecord(entry)
    if (!record) continue
    const principalMailRead = objectRecord(record.principal_mail_read)
    if (principalMailRead) {
      mergePrincipalMailRead(store, {
        authUserId: typeof principalMailRead.auth_user_id === 'string' ? principalMailRead.auth_user_id : null,
        ...(typeof principalMailRead.unconfirmed_legacy_mail === 'boolean'
          ? { legacyUnconfirmed: principalMailRead.unconfirmed_legacy_mail } : {}),
        ...(typeof principalMailRead.legacy_reread_at === 'string'
          ? { legacyReReadAt: principalMailRead.legacy_reread_at } : {}),
        ...(typeof principalMailRead.conflicting_readers === 'boolean'
          ? { conflictingReaders: principalMailRead.conflicting_readers } : {}),
      })
    }
    if (!isCanonicalRuntimeReferenceEntry(record)) continue

    if (record.schema === CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA && record.snapshot_kind === 'canonical') {
      hydrateModelReferences(store, record.model_references)
      if (Number.isSafeInteger(record.record_change_reference_sequence) && (record.record_change_reference_sequence as number) >= 0)
        store.recordChangeReferenceSequence = Math.max(store.recordChangeReferenceSequence ?? 0, record.record_change_reference_sequence as number)
      if (Number.isSafeInteger(record.record_change_references_omitted) && (record.record_change_references_omitted as number) >= 0)
        store.recordChangeReferencesOmitted = Math.max(store.recordChangeReferencesOmitted ?? 0, record.record_change_references_omitted as number)
      for (const item of Array.isArray(record.record_change_references) ? record.record_change_references : []) {
        const candidate = objectRecord(item)
        if (!candidate || !['canonical_ref', 'id', 'handle', 'kind', 'tenantId', 'actorId', 'runId', 'turnId', 'source_tool']
          .every(key => typeof candidate[key] === 'string' && candidate[key].length > 0) ||
          !RECEIPT_UUID.test(candidate.id as string) || !/^record_[a-z_]+_[1-9][0-9]*$/.test(candidate.handle as string) ||
          candidate.canonical_ref !== `${candidate.kind === 'read_result' ? 'chat_read_result_step' : candidate.kind}:${candidate.id}` || typeof candidate.read !== 'boolean' ||
          (candidate.version !== undefined && typeof candidate.version !== 'number' && typeof candidate.version !== 'string') ||
          (candidate.names !== undefined && (!Array.isArray(candidate.names) || !candidate.names.every(name => typeof name === 'string')))) continue
        store.recordChangeReferences ??= new Map()
        // Reconstruct the bounded shape, never hydrate arbitrary extra fields/source text.
        const binding: RecordChangeReference = { canonical_ref: candidate.canonical_ref as string,
          id: candidate.id as string, handle: candidate.handle as string, kind: candidate.kind as string,
          tenantId: candidate.tenantId as string, actorId: candidate.actorId as string,
          runId: candidate.runId as string, turnId: candidate.turnId as string, source_tool: candidate.source_tool as string,
          ...(typeof candidate.source_step === 'string' ? { source_step: candidate.source_step } : {}),
          read: candidate.read, ...(candidate.read && candidate.version !== undefined ? { version: candidate.version as string | number } : {}),
          ...(candidate.read && (typeof candidate.source_version === 'string' || typeof candidate.source_version === 'number') ? { source_version: candidate.source_version } : {}),
          ...(Array.isArray(candidate.names) ? { names: candidate.names as string[] } : {}),
          ...(candidate.stale === true ? { stale: true } : {}) }
        store.recordChangeReferences.set(binding.handle, binding)
        store.recordChangeReferenceSequence = Math.max(store.recordChangeReferenceSequence ?? 0, Number(binding.handle.slice(binding.handle.lastIndexOf('_') + 1)))
      }
      if (Number.isSafeInteger(record.document_reference_sequence) && (record.document_reference_sequence as number) >= 0)
        store.documentReferenceSequence = Math.max(store.documentReferenceSequence ?? 0, record.document_reference_sequence as number)
      if (Number.isSafeInteger(record.document_cursor_sequence) && (record.document_cursor_sequence as number) >= 0)
        store.documentCursorSequence = Math.max(store.documentCursorSequence ?? 0, record.document_cursor_sequence as number)
      for (const item of Array.isArray(record.document_references) ? record.document_references : []) {
        const candidate = objectRecord(item)
        if (!candidate || !['ref', 'assetRef', 'assetVersionId', 'tenantId', 'actorId', 'runId']
          .every(key => typeof candidate[key] === 'string' && candidate[key].length > 0) ||
          !DOCUMENT_REF.test(candidate.ref as string) || !/^asset:[0-9a-f-]{36}$/i.test(candidate.assetRef as string) ||
          !RECEIPT_UUID.test(candidate.assetVersionId as string)) continue
        store.documentReferences ??= new Map()
        store.documentReferences.set(candidate.ref as string, candidate as unknown as DocumentReadReference)
        store.documentReferenceSequence = Math.max(store.documentReferenceSequence ?? 0, Number((candidate.ref as string).slice('datei_'.length)))
      }
      for (const item of Array.isArray(record.document_page_cursors) ? record.document_page_cursors : []) {
        const candidate = objectRecord(item)
        if (!candidate || !['ref', 'token', 'tenantId', 'actorId', 'runId']
          .every(key => typeof candidate[key] === 'string' && candidate[key].length > 0) ||
          !DOCUMENT_PAGE_REF.test(candidate.ref as string)) continue
        store.documentPageCursors ??= new Map()
        store.documentPageCursors.set(candidate.ref as string, candidate as unknown as DocumentPageCursorReference)
        store.documentCursorSequence = Math.max(store.documentCursorSequence ?? 0, Number((candidate.ref as string).slice('dateiseite_'.length)))
      }
    }

    for (const item of record.schema === CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA && record.snapshot_kind === 'canonical' && Array.isArray(record.knowledge_page_cursors) ? record.knowledge_page_cursors : []) {
      const candidate = objectRecord(item)
      if (!candidate || !['token', 'tenantId', 'actorId', 'runId', 'brokerRunId', 'toolCallId']
        .every((key) => typeof candidate[key] === 'string' && candidate[key].length > 0) ||
        !RECEIPT_UUID.test(candidate.brokerRunId as string)) continue
      store.knowledgePageCursors ??= new Map()
      store.knowledgePageCursors.set(candidate.brokerRunId as string, candidate as unknown as KnowledgePageCursorReference)
    }

    for (const item of record.schema === CANONICAL_AGENT_RUNTIME_REFERENCES_SCHEMA && record.snapshot_kind === 'canonical' && Array.isArray(record.contact_mail_evidence) ? record.contact_mail_evidence : []) {
      const parsed = ContactMailEvidenceReferenceSchema.safeParse(item)
      if (!parsed.success) continue
      store.contactMailEvidence ??= new Map()
      store.contactMailEvidence.set(parsed.data.ref, parsed.data)
    }

    for (const item of Array.isArray(record.calendar_events) ? record.calendar_events : []) {
      const candidate = objectRecord(item)
      const ref = candidate?.ref
      const id = candidate?.id
      if (typeof ref !== 'string' || typeof id !== 'string') continue
      store.calendarEventIdsByRef.set(ref, id)
      store.calendarEventRefsById.set(id, ref)
    }
    for (const item of Array.isArray(record.calendars) ? record.calendars : []) {
      const candidate = objectRecord(item)
      const ref = candidate?.ref
      const id = candidate?.id
      if (typeof ref !== 'string' || typeof id !== 'string') continue
      store.calendarIdsByRef.set(ref, id)
      store.calendarRefsById.set(id, ref)
    }
    for (const item of Array.isArray(record.calendar_series) ? record.calendar_series : []) {
      const candidate = objectRecord(item)
      const ref = candidate?.ref
      const key = candidate?.key
      if (typeof ref !== 'string' || typeof key !== 'string') continue
      store.calendarSeriesKeysByRef.set(ref, key)
      store.calendarSeriesRefsByKey.set(key, ref)
    }

    for (const item of Array.isArray(record.web_sources) ? record.web_sources : []) {
      const candidate = objectRecord(item)
      const url = candidate?.url
      if (typeof url !== 'string' || (!url.startsWith('http://') && !url.startsWith('https://'))) {
        continue
      }
      if (store.webSources.some((source) => source.url === url)) continue
      store.webSources.push({
        title:
          typeof candidate?.title === 'string' ? candidate.title.slice(0, 240) : url.slice(0, 240),
        url,
        source: typeof candidate?.source === 'string' ? candidate.source.slice(0, 240) : null,
        tool:
          candidate?.tool === 'web_page_read'
            ? 'web_page_read'
            : candidate?.tool === 'web_browse'
              ? 'web_browse'
              : candidate?.tool === 'connected_system_read'
                ? 'connected_system_read'
                : 'web_search',
        evidence_level: candidate?.evidence_level === 'page_content' ? 'page_content' : 'discovery',
      })
      if (store.webSources.length > MAX_WEB_SOURCE_REFERENCES) store.webSources.shift()
    }

    for (const item of Array.isArray(record.workspace_sources) ? record.workspace_sources : []) {
      const source = normalizeWorkspaceSource(item)
      if (source) pushWorkspaceSource(store.workspaceSources, source)
    }

    const latestEvidence = objectRecord(record.latest_evidence_research)
    if (!latestEvidence || typeof latestEvidence.title !== 'string') continue
    const sources = (Array.isArray(latestEvidence.sources) ? latestEvidence.sources : [])
      .map(normalizeWorkspaceSource)
      .filter((source): source is CanonicalAgentWorkspaceSourceReference => Boolean(source))
      .slice(0, MAX_PERSISTED_EVIDENCE_SOURCES)
    store.latestEvidenceResearch = {
      title: latestEvidence.title.slice(0, 180),
      report_markdown:
        typeof latestEvidence.report_markdown === 'string'
          ? latestEvidence.report_markdown
          : undefined,
      short_conclusion:
        typeof latestEvidence.short_conclusion === 'string'
          ? latestEvidence.short_conclusion.slice(0, 1_000)
          : undefined,
      sources,
    }
  }
}

export function scopedReference(
  refsById: Map<string, string>,
  idsByRef: Map<string, string>,
  id: string,
  prefix: string
): string {
  const existing = refsById.get(id)
  if (existing) return existing
  const ref = `${prefix}_${refsById.size + 1}`
  refsById.set(id, ref)
  idsByRef.set(ref, id)
  return ref
}

export function calendarEventRef(input: CanonicalAgentExecutorInput, eventId: string): string {
  const store = getReferenceStore(input)
  if (input.runtime) {
    store.currentCalendarReads ??= new Map()
    store.currentCalendarReads.set(eventId, input.runtime.chatTurnId + ':' + input.runtime.runId)
  }
  return scopedReference(store.calendarEventRefsById, store.calendarEventIdsByRef, eventId, 'event')
}

export function calendarRef(input: CanonicalAgentExecutorInput, calendarId: string): string {
  const store = getReferenceStore(input)
  return scopedReference(store.calendarRefsById, store.calendarIdsByRef, calendarId, 'calendar')
}

export function calendarSeriesRef(
  input: CanonicalAgentExecutorInput,
  seriesKey: string | null | undefined
): string | null {
  if (!seriesKey) return null
  const store = getReferenceStore(input)
  return scopedReference(
    store.calendarSeriesRefsByKey,
    store.calendarSeriesKeysByRef,
    seriesKey,
    'series'
  )
}

export function resolveCalendarEventId(
  input: CanonicalAgentExecutorInput,
  value: string
): string | null {
  const store = getReferenceStore(input)
  return store.calendarEventIdsByRef.get(value) ?? null
}

export function resolveCalendarIds(
  input: CanonicalAgentExecutorInput,
  refs: string[] | undefined
): string[] {
  if (!refs?.length) return []
  const store = getReferenceStore(input)
  return refs
    .map((ref) => store.calendarIdsByRef.get(ref))
    .filter((id): id is string => Boolean(id))
}
