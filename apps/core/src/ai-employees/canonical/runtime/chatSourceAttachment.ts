import { unlinkedChatSourceNames, chatSourceOmissionLabel, recordChatSourceOmission } from '../../../services/chat/chatSemanticMessages'
import { detectCurrentMessageLanguage } from '../promptContext'
import { isTestMarker } from '../../../services/lagebild/semantics'
import { MAIL_INDEX_ABSENCE_INSTRUCTION } from '../../../toolbroker/ReadCoverageModelView'
import type { ChatSourceOmission } from '../../../coreengine/types'
import type { CanonicalAgentToolReferenceStore } from '../tools/executor'
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { agentSessionScope, listRunningToolArtifactSourcesPage } from '../../../db/repositories/agentSession'
import { readableChatMemoryMessages, readableChatMemoryThreads } from '../../../db/repositories/atomicUnitContext'
import { backgroundSourceObjectHref, readBackgroundSourceObject } from '../../../services/read-adapters/BackgroundWorkReadAdapter'
import { readCurrentChatSourceTitles } from '../../../services/chat/ChatSourceTitleReadService'
import { isChatThreadTenantVisible } from '../tools/executor/shared'
import { currentMailAccessRefusal } from '../tools/executor/principalMailExposure'
import { workspaceReadRecordSources } from '../tools/executor/workspaceReadSources'
import { RECORD_CHANGE_REFERENCES_SCHEMA } from '../tools/executor/recordChangeReferences'
import { normalizeLegacyToolName } from '@sara/contracts'
import { snapshotReadSummarySource, snapshotReadSummarySourceBatch } from './readWorkingSummary'
import { getPublicAppUrl } from '../../../utils/publicUrls'
import { searchContent } from './searchContent'
import type { CanonicalAgentWorkspaceSourceReference } from '../tools/executor/references'

/** New-run tail guidance, deliberately outside the frozen system/owner/tool prefix. */
export const CHAT_REPLY_CITATION_CONTRACT = [
  "Native workspace reply citations: inline source label on every read-based fact: actual returned mail subject/sender+supplied source date or document/note title. Non-document facts from one exact source may share a clearly attached label. DOCUMENT: pair EVERY concrete fact/table row with its own supplying segment page(s); shared citations cover ALL labeled facts. Never borrow totals/adjacent-section pages. Repeat attached page citations at EVERY concrete-fact occurrence, including opening summaries; later citations never cover earlier occurrences. Only summaries without concrete document facts may omit pages. Omit rather than guess pages. Stand/observed_at/global source cards never replace inline attribution.",
  "chat_message_create.sources=[{\"ref\":\"<exact returned source_ref>\"}]: exact used originals. IDs resolve authorized source cards; never print internal IDs in content/details. Structured source metadata differs from visible citation labels.",
  "Use row.source_citations first. Legacy/fully reopened knowledge: source_index via read_adapter_meta.knowledge_citations.sources. Atomic Units: window-local source_refs labels via read_adapter_meta.atomic_window.sources. Direct workspace records use returned provenance-bound record refs.",
  "suggested_sources lists connector resources, NOT native evidence, and may be empty. Use returned source tables above, including records from earlier turns in this thread. When a record handle is issued, cite that exact handle. Never use overview/contact proxies for indexed original mail/documents.",
  "Cite only statement-supporting evidence actually used. Secondary-note-only support must name that note, never imply reading its mail. Use supplied source metadata: projection-update/assertion-observation dates are not mail dates. Scope/read-limit disclosures belong in details, never replace statement evidence. Never invent sources/senders/dates/links.",
  "Citations: label actually read sources by real sender/date/subject/filename; readable links require real URLs. Missing metadata stays unknown. Internal refs/entity IDs/source_refs/UUIDs are tool addresses, never visible labels/code spans/footers. Preserve them for calls and preserve literal source/user quotations.",
  MAIL_INDEX_ABSENCE_INSTRUCTION,
].join(' ')

/** Cite the server-loaded availability of this run without inventing a provider/tool read. */
export function chatReplyCitationContract(
  store: CanonicalAgentToolReferenceStore,
  runId: string,
  controlledWritesReady: unknown,
  connections: readonly { id: string; display_name: string;
    write_access?: { enabled: boolean | null; revision: number | null } | null }[] = []
): string {
  const connectionFacts = connections.map(connection => ({
    connection_id: connection.id,
    connection_name: connection.display_name,
    write_access_enabled: typeof connection.write_access?.enabled === 'boolean'
      ? connection.write_access.enabled : null,
    write_access_revision: connection.write_access?.revision ?? null,
  }))
  const hasDisabledConnection = connectionFacts.some(connection => connection.write_access_enabled === false)
  if ((controlledWritesReady !== false && !hasDisabledConnection) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(runId)) {
    return CHAT_REPLY_CITATION_CONTRACT
  }
  const ref = `agent_session_run:${runId}`
  // One connection table per run and request. A second emission (the same run is rendered
  // again from the persisted checkpoint) would repeat identical bytes and no fact, so it
  // keeps the static guide and drops the repeated table.
  if (store.currentTurnWorkspaceSources.some(source =>
    source.tool === 'runtime_context' && source.entity_id === runId)) {
    return CHAT_REPLY_CITATION_CONTRACT
  }
  store.currentTurnWorkspaceSources.push({
    title: 'Freigaben dieses Gesprächs',
    url: '/connectors',
    kind: 'runtime_configuration',
    entity_type: 'agent_session_run',
    entity_id: runId,
    evidence_ids: [ref],
    description: 'Für diese Gesprächsrunde geladene Verfügbarkeit externer Änderungen und gespeicherte Verbindungsfreigaben; keine Anbieter-Aktion ausgeführt.',
    tool: 'runtime_context',
    purpose: 'source',
  })
  const configuration = {
    type: 'runtime_configuration',
    source_ref: ref,
    controlled_writes_ready: typeof controlledWritesReady === 'boolean' ? controlledWritesReady : null,
    connections: {
      columns: ['connection_id', 'connection_name', 'write_access_enabled', 'write_access_revision'],
      rows: connectionFacts.map(connection => [connection.connection_id, connection.connection_name,
        connection.write_access_enabled, connection.write_access_revision]),
    },
    enable_path: { label: 'Settings → Connections / Einstellungen → Verbindungen', url: '/connectors' },
    semantics: "false=off(owner may enable at enable_path); null=unknown; true≠approval/execution. Unready≠off; enabling≠available operation. Server run configuration, not provider/operation read. Cite source_ref in chat_message_create.sources; user-language explanation, no internal diagnostics/unstarted-action claims.",
  }
  return CHAT_REPLY_CITATION_CONTRACT + '\n' + JSON.stringify(configuration)
}

type ChatSourcePayload = {
  as_of?: string | null
  read_receipt?: string
  title: string
  url?: string
  citation?: string
  kind?: string
  entity_type?: string
  entity_id?: string
  evidence_ids?: string[]
  description?: string
  tool?: string
}

function buildAutoWebSourcesForChat(store: CanonicalAgentToolReferenceStore): ChatSourcePayload[] {
  const candidates = store.currentTurnWebSources
  const seen = new Set<string>()
  const sources: ChatSourcePayload[] = []
  for (const source of candidates) {
    if (seen.has(source.url)) continue
    seen.add(source.url)
    sources.push({
      title: source.title || source.source || source.url,
      url: source.url,
    })
  }
  return sources
}

const SOURCE_UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu
const RECORD_HANDLE = /^record_[a-z_]+_[1-9][0-9]*$/u

function identityType(type: string): string {
  if (type === 'email' || type === 'mail') return 'email_message'
  if (['document', 'file', 'pdf'].includes(type)) return 'asset'
  return type
}

function typedIdentity(value: string) {
  const match = /^([a-z][a-z0-9_-]*):(.+)$/u.exec(value)
  if (!match) return null
  return { type: identityType(match[1]!), id: match[2]! }
}

function workspaceIdentity(source: { entity_id?: string; entity_type?: string; kind?: string }) {
  const { entity_id: id } = source
  if (!id) return null
  const typed = typedIdentity(id)
  const type = source.entity_type ?? source.kind
  if (!type) return typed
  return typed ?? { type: identityType(type), id }
}

function identityRef(identity: { type: string; id: string }): string {
  return `${identity.type}:${SOURCE_UUID.test(identity.id) ? identity.id.toLowerCase() : identity.id}`
}

function workspaceSourcePayload(source: CanonicalAgentWorkspaceSourceReference): ChatSourcePayload {
  const citationHref = source.kind === 'chat_message'
    ? source.citation?.match(/^\[[^\]\r\n]+\]\(([^\s]+)\)$/u)?.[1] : undefined
  return {
    title: source.title,
    ...(source.read_receipt ? { read_receipt: source.read_receipt } : {}),
    ...(source.as_of ? { as_of: source.as_of } : {}),
    url: source.url ?? citationHref,
    kind: source.kind,
    entity_type: source.entity_type,
    entity_id: source.entity_id,
    evidence_ids: source.evidence_ids,
    description: source.description,
    tool: source.tool,
    ...(source.citation ? { citation: source.citation } : {}),
  }
}

type ChatCitationCandidate = {
  source: ChatSourcePayload
  representations: ChatSourcePayload[]
  identity: ReturnType<typeof workspaceIdentity>
  testTask: boolean
}

function groupCitationCandidates(sources: ChatSourcePayload[]): Map<string, ChatCitationCandidate> {
  const grouped = new Map<string, ChatCitationCandidate>()
  for (const source of sources) {
    const identity = workspaceIdentity(source)
    const key = identity ? identityRef(identity) : source.url ? `url:${source.url}`
      : JSON.stringify([source.kind, source.entity_id, source.title, source.evidence_ids])
    const existing = grouped.get(key)
    const testTask = identity?.type === 'task' && isTestMarker(source.title)
    if (!existing) {
      grouped.set(key, { source, representations: [source], identity, testTask })
      continue
    }
    existing.testTask ||= testTask
    existing.representations.push(source)
    // A repeat read supersedes its carried receipt only when it supplies a newer observation.
    const preferred = source.as_of && (!existing.source.as_of || Date.parse(source.as_of) > Date.parse(existing.source.as_of))
      ? source : existing.source
    existing.source = {
      ...preferred,
      url: preferred.url ?? source.url,
      citation: preferred.citation ?? source.citation,
      description: preferred.description ?? source.description,
      evidence_ids: [...new Set([...(preferred.evidence_ids ?? []), ...(source.evidence_ids ?? [])])],
    }
  }
  return grouped
}

function requestedChatSources(payload: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(payload.sources) ? payload.sources.filter((value): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value)) : []
}

function citationRef(reference: Record<string, unknown>) {
  const canonical = typeof reference.ref === 'string' && reference.ref ? reference.ref : null
  const alias = typeof reference.reference === 'string' && reference.reference ? reference.reference : null
  return { canonical, alias, ref: canonical ?? alias, conflict: canonical !== null && alias !== null && canonical !== alias }
}

function candidateMatches(candidate: ChatCitationCandidate, reference: Record<string, unknown>,
  refs: readonly string[], privateTest: boolean): boolean {
  const { canonical } = citationRef(reference)
  if (candidate.testTask) {
    return privateTest && canonical !== null &&
      candidate.representations.some(row => row.evidence_ids?.includes(canonical) === true)
  }
  const exactIdentity = (value: string) => {
    const typed = typedIdentity(value)
    return candidate.identity !== null && (typed
      ? identityRef(typed) === identityRef(candidate.identity)
      : value === candidate.identity.id)
  }
  if (refs.length) return refs.some(ref => exactIdentity(ref) || candidate.representations.some(source =>
    source.entity_id === ref || source.url === ref || source.evidence_ids?.includes(ref) === true))
  if (typeof reference.entity_id === 'string' && reference.entity_id) {
    const entityId = reference.entity_id
    const type = typeof reference.entity_type === 'string' ? identityType(reference.entity_type) : undefined
    return (exactIdentity(entityId) || candidate.representations.some(source => entityId === source.entity_id)) &&
      (reference.entity_type === undefined || candidate.identity?.type === type)
  }
  return candidate.representations.some(source => typeof reference.url === 'string' && reference.url
    ? source.url === reference.url : typeof reference.title === 'string' && source.title === reference.title)
}

export type ChatCitationScope = {
  tenantId: string
  userId: string
  sessionId: string
  threadId: string
  runId: string
  turnId: string
}

type PriorChatCitations = {
  sources: ChatSourcePayload[]
  recordRefs: Map<string, Set<string>>
}

function citationIdentities(ref: string | null, store: CanonicalAgentToolReferenceStore,
  scope?: ChatCitationScope, prior?: PriorChatCitations): string[] {
  if (!ref) return []
  if (!RECORD_HANDLE.test(ref)) return [ref]
  const binding = store.recordChangeReferences?.get(ref)
  // Revision staleness fences writes. Only the exact reader's existing source can
  // be cited, and this binding never leaves the citation path.
  const current = scope && binding?.read && binding.tenantId === scope.tenantId && binding.actorId === scope.userId &&
    binding.runId === scope.runId && binding.turnId === scope.turnId ? binding.canonical_ref : null
  return current ? [current] : [...(prior?.recordRefs.get(ref) ?? [ref])]
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

async function readPriorCitationAccess(db: Kysely<Database>, scope: ChatCitationScope,
  store: CanonicalAgentToolReferenceStore, sources: ChatSourcePayload[]): Promise<ChatSourcePayload[]> {
  const identities = new Map<string, ChatSourcePayload[]>()
  const web: ChatSourcePayload[] = []
  for (const source of sources) {
    const identity = workspaceIdentity(source)
    if (!identity) {
      if (source.url?.startsWith('https://') || source.url?.startsWith('http://')) web.push(source)
      continue
    }
    const ref = identityRef(identity)
    identities.set(ref, [...(identities.get(ref) ?? []), source])
  }
  if (!identities.size) return web
  const refs = [...identities.keys()]
  const mailUnavailable = (await currentMailAccessRefusal({ ...scope, agentId: '', toolName: 'chat_message_create',
    payload: {}, referenceStore: store })) !== null ||
    await isChatThreadTenantVisible({ db, input: { tenantId: scope.tenantId, runtime: { chatThreadId: scope.threadId } } })
  const titleRefs = refs.filter(ref => /^(email_message|chat_message):/u.test(ref))
    .filter(ref => !mailUnavailable || !ref.startsWith('email_message:'))
  const mediaAndRecords = refs.filter(ref => !/^(email_message|email_thread|email_attachment|chat_message):/u.test(ref))
    .filter(ref => !mailUnavailable || !/^(asset|asset_version|knowledge_record|atomic_unit):/u.test(ref))
  const [titles, snapshots] = await Promise.all([
    readCurrentChatSourceTitles({ ...scope, db, timeZone: 'Europe/Vienna', sources: titleRefs.map(ref => ({
      ref, kind: ref.split(':', 1)[0]!, title: identities.get(ref)![0]!.title,
    })) }),
    snapshotReadSummarySourceBatch(db, scope, mediaAndRecords),
  ])
  const titleByRef = new Map(titles.filter(title => title.availability !== 'unavailable').map(title => [title.ref, title.title]))
  const authorized = [...web]
  for (const [ref, rows] of identities) {
    if (ref.startsWith('email_message:') || ref.startsWith('chat_message:')) {
      const title = titleByRef.get(ref)
      if (title) authorized.push(...rows.map(source => ({ ...source, title })))
      continue
    }
    if (mailUnavailable && /^(email_thread|email_attachment|asset_version|knowledge_record|atomic_unit):/u.test(ref)) continue
    const backer = snapshots.has(ref) ? snapshots.get(ref)
      : mailUnavailable && ref.startsWith('asset:')
        ? await readBackgroundSourceObject(db, scope, ref, { mailAccessUnavailable: true })
        : await snapshotReadSummarySource(db, scope, ref) ?? await readBackgroundSourceObject(db, scope, ref, { mailAccessUnavailable: mailUnavailable })
    if (backer) authorized.push(...rows)
  }
  return authorized
}

function priorWebSources(tool: string, output: Record<string, unknown>): ChatSourcePayload[] {
  const web = tool === 'web_search' && Array.isArray(output.results) ? output.results
    : ['web_page_read', 'web_browse'].includes(tool) && output.status === 'ok'
      ? [{ title: output.title, url: output.final_url }] : []
  return web.flatMap(value => {
    const { url, title } = record(value)
    return typeof url === 'string' && /^https?:\/\//u.test(url)
      ? [{ url, title: typeof title === 'string' && title ? title : url }] : []
  })
}

/** Search the existing scoped, paginated read receipts only when a citation needs history.
 * A restored reference ring or an identifier supplied by a model is never a read grant. */
export async function loadPriorChatCitations(db: Kysely<Database>, payload: Record<string, unknown>,
  store: CanonicalAgentToolReferenceStore, scope: ChatCitationScope, startedAt: Date): Promise<PriorChatCitations> {
  const requested = requestedChatSources(payload)
  const recordRefs = new Map<string, Set<string>>()
  if (!requested.length) return { sources: [], recordRefs }
  const current = groupCitationCandidates([
    ...store.currentTurnWorkspaceSources.map(workspaceSourcePayload),
    ...buildAutoWebSourcesForChat(store),
  ])
  const unresolved = requested.filter(reference => {
    const { ref, conflict } = citationRef(reference)
    if (conflict) return false
    const refs = citationIdentities(ref, store, scope)
    const exact = refs.some(value => SOURCE_UUID.test(typedIdentity(value)?.id ?? ''))
    return !exact || ![...current.values()].some(candidate => candidateMatches(candidate, reference, refs, false))
  })
  const quotes = [...new Set(unresolved.flatMap(reference => {
    const { ref } = citationRef(reference)
    const exact = ref ? citationIdentities(ref, store, scope) : [reference.entity_id ?? reference.url ?? reference.title]
    return exact.flatMap(value => {
      if (typeof value !== 'string' || !value) return []
      const id = typedIdentity(value)?.id
      const token = id && SOURCE_UUID.test(id) ? id : value
      return [token, JSON.stringify(token).slice(1, -1)]
    })
  }))]
  if (!quotes.length) return { sources: [], recordRefs }

  const rows: Awaited<ReturnType<typeof listRunningToolArtifactSourcesPage>>['rows'] = []
  const repositoryScope = agentSessionScope(scope.tenantId, db)
  let after: string | null = null
  do {
    const page = await listRunningToolArtifactSourcesPage(repositoryScope, scope, quotes,
      { createdAt: startedAt, startedAt, stepIndex: 0 }, 'history', { after })
    rows.push(...page.rows)
    after = page.next
  } while (after)
  const replyIds = [...new Set(rows.flatMap(step => step.final_message_id ? [step.final_message_id] : []))]
  const messages = replyIds.length ? await readableChatMemoryMessages(db, scope, replyIds)
    .where('thread.id', '=', scope.threadId).select('message.id').execute() : []
  const permittedReplies = new Set(messages.map(message => message.id))
  const sources: ChatSourcePayload[] = []
  for (const step of rows) {
    if (step.final_message_id && !permittedReplies.has(step.final_message_id)) continue
    const raw = step.result_json?.tool_result
    let output: Record<string, unknown>
    try { output = record(typeof raw === 'string' ? JSON.parse(raw) : raw) }
    catch { continue }
    const tool = normalizeLegacyToolName(step.tool_key)
    const fromWorkspace = tool === 'workspace_read' || tool === 'connected_system_read' || tool === 'connected_result_read'
    const readSources = fromWorkspace ? workspaceReadRecordSources(output, 'Europe/Vienna').map(workspaceSourcePayload)
      : priorWebSources(tool, output)
    const candidates = [...groupCitationCandidates(readSources).values()]
    const marker = record(output.record_change_references)
    const bindings = marker.schema === RECORD_CHANGE_REFERENCES_SCHEMA && Array.isArray(marker.bindings) ? marker.bindings : []
    for (const reference of unresolved) {
      const { ref } = citationRef(reference)
      const aliases = [...citationIdentities(ref, store, scope)]
      for (const value of bindings) {
        const binding = record(value)
        if (!ref || !RECORD_HANDLE.test(ref) || binding.handle !== ref || binding.read !== true ||
          binding.tenantId !== scope.tenantId || binding.actorId !== scope.userId || binding.runId !== step.run_id ||
          binding.turnId !== step.turn_id || typeof binding.canonical_ref !== 'string') continue
        aliases.push(binding.canonical_ref)
      }
      for (const candidate of candidates) {
        // Historical TEST tasks still go through the private-thread citation rule in the writer.
        if (!candidateMatches(candidate, reference, aliases, true)) continue
        sources.push(...candidate.representations)
        if (!ref || !RECORD_HANDLE.test(ref) || !candidate.identity) continue
        const destination = identityRef(candidate.identity)
        if (aliases.includes(destination)) {
          const refs = recordRefs.get(ref) ?? new Set<string>()
          refs.add(destination)
          recordRefs.set(ref, refs)
        }
      }
    }
  }
  // Document reads may identify a version while the reply cites the original upload.
  // Bind the requested asset to a readable message before checking current asset access.
  const ids = new Set<string>()
  const filenames = new Set<string>()
  for (const reference of unresolved) {
    const ref = citationRef(reference).ref ?? reference.entity_id ?? reference.title
    if (typeof ref !== 'string' || !ref || RECORD_HANDLE.test(ref)) continue
    const typed = typedIdentity(ref)
    if (typed && typed.type !== 'asset') continue
    const key = typed?.id ?? ref
    if (SOURCE_UUID.test(key)) {
      if (!sources.some(source => workspaceIdentity(source)?.id === key)) ids.add(key)
    } else if (!typed && !ref.startsWith('/')) filenames.add(ref)
  }
  if (ids.size || filenames.size) {
    const attachments = await readableChatMemoryThreads(db, scope)
      .innerJoin('chat_messages as message', 'message.thread_id', 'thread.id')
      .innerJoin('chat_message_attachments as attachment', 'attachment.message_id', 'message.id')
      .innerJoin('assets as asset', 'asset.id', 'attachment.ref_id')
      .where('thread.id', '=', scope.threadId)
      .where('message.ai_context_enabled', '=', true).where('message.deleted_at', 'is', null)
      .where('message.superseded_by_message_id', 'is', null).where('message.created_at', '<=', startedAt)
      .where('attachment.tenant_id', '=', scope.tenantId).where('attachment.type', '=', 'asset')
      .where('attachment.created_at', '<=', startedAt)
      .where('asset.tenant_id', '=', scope.tenantId).where('asset.deleted_at', 'is', null)
      .where('asset.no_ai_usage', '=', false)
      .where(eb => eb.or([
        ...(ids.size ? [eb('attachment.ref_id', 'in', [...ids])] : []),
        ...(filenames.size ? [eb('asset.original_filename', 'in', [...filenames]),
          eb('attachment.filename_snapshot', 'in', [...filenames])] : []),
      ]))
      .select(['asset.id', 'asset.title', 'asset.original_filename', 'attachment.filename_snapshot']).execute()
    for (const row of attachments) {
      const ref = 'asset:' + row.id
      const names = [row.original_filename, row.filename_snapshot].filter((name): name is string =>
        !!name && filenames.has(name))
      sources.push({ entity_type: 'asset', kind: 'asset', entity_id: ref,
        title: row.title?.trim() || row.original_filename, evidence_ids: [ref, ...names] })
    }
  }
  return { sources: await readPriorCitationAccess(db, scope, store, sources), recordRefs }
}

function sourceWithLink(candidate: ChatCitationCandidate): ChatSourcePayload {
  const { source, identity } = candidate
  // A chat message link carries its reader-issued conversation as well as a message ID.
  if (source.url || !identity || identity.type === 'chat_message' || !SOURCE_UUID.test(identity.id)) return source
  const href = backgroundSourceObjectHref(identityRef(identity))
  return href ? { ...source, url: new URL(href, getPublicAppUrl()).href } : source
}

function sourceFamily(ref: unknown, entityType?: unknown): string {
  if (typeof ref === 'string') {
    if (/^(?:\/|[a-z][a-z+.-]*:\/\/|mailto:)/iu.test(ref)) return 'url'
    const handleKind = /^record_([a-z_]+)_[1-9][0-9]*$/u.exec(ref)
    if (handleKind) return handleKind[1]!
    const typed = /^([a-z][a-z0-9_-]*):/iu.exec(ref)
    if (typed) return typed[1]!
  }
  if (typeof entityType === 'string' && /^[a-z][a-z0-9_-]*$/iu.test(entityType)) return entityType
  return typeof ref === 'string' && SOURCE_UUID.test(ref) ? 'uuid' : 'ordinal'
}

// A plain string selection travels as a ref. Show only its human label in the
// omission notice, after resolution has failed. It cannot grant a source card.
function unlinkedSelectionLabel(ref: string | null): string | undefined {
  if (!ref?.includes(' ') || searchContent(ref) !== ref) return
  // Reader-issued knowledge titles contain seconds, and observations may carry milliseconds.
  if (/^(?:Reported fix|Reported issue|Agent report|Observation|Knowledge entry|Development record) · \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{3})? Vienna$/u.test(ref)) return ref
  const label = ref.replace(/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+ · /u, '')
  if (/^[\p{L}][\p{L}\p{M}\p{N} ,.'’()·–—-]*(?::[0-9]{2}(?: [A-Z]+)?)?$/u.test(label)) return label
}

type ChatSourceAttachmentPayload = Record<string, unknown> & {
  source_omissions?: ChatSourceOmission[]
  source_omission_names?: string[] | null
}

export function attachAutoSourcesToChatPayload(
  payload: ChatSourceAttachmentPayload,
  store: CanonicalAgentToolReferenceStore,
  requestLanguage?: string,
  verifiedPrivateTestThread = false,
  scope?: ChatCitationScope,
  prior?: PriorChatCitations,
): ChatSourceAttachmentPayload {
  const candidates = groupCitationCandidates([
    ...store.currentTurnWorkspaceSources.map(workspaceSourcePayload),
    ...buildAutoWebSourcesForChat(store),
    ...(prior?.sources ?? []),
  ])
  const omissions: ChatSourceOmission[] = []
  const labels = new Map<ChatSourceOmission, string>()
  const language = typeof payload.response_language === 'string' ? payload.response_language
    : typeof payload.content === 'string' ? detectCurrentMessageLanguage(payload.content) ?? requestLanguage : requestLanguage
  const cited = new Map<string, ChatSourcePayload>()
  for (const reference of requestedChatSources(payload)) {
    const { canonical, alias, ref, conflict } = citationRef(reference)
    const resolved = citationIdentities(ref, store, scope, prior)
    const matches = conflict ? [] : [...candidates].filter(([, candidate]) =>
      candidateMatches(candidate, reference, resolved, verifiedPrivateTestThread))
    if (matches.length === 1) {
      const [key, candidate] = matches[0]!
      cited.set(key, sourceWithLink(candidate))
      continue
    }
    const entityId = typeof reference.entity_id === 'string' && reference.entity_id ? reference.entity_id : null
    const family = !ref && !entityId && typeof reference.url === 'string' && reference.url
      ? 'url' : sourceFamily(ref ?? entityId, reference.entity_type)
    const destination = conflict ? [canonical!, alias!].sort() : ref ?? (entityId
      ? typeof reference.entity_type === 'string' ? reference.entity_type + ':' + entityId : entityId
      : typeof reference.url === 'string' && reference.url ? reference.url
        : typeof reference.title === 'string' ? ['title', reference.title] : undefined)
    const reason = conflict ? 'alias_conflict' : matches.length ? 'ambiguous'
      : ref && /^datei_[1-9][0-9]*$/u.test(ref) ? 'document_handle_unavailable' : 'no_match'
    const omission = recordChatSourceOmission(family, reason, destination)
    omissions.push(omission)
    if (typeof payload.content === 'string') {
      // The candidates already carry titles and mail/chat dates from the authorized reader.
      const selection = reason === 'no_match' && family === 'ordinal' ? unlinkedSelectionLabel(ref) : undefined
      const label = chatSourceOmissionLabel(reference.title ?? selection, reason === 'document_handle_unavailable' ? 'document' : family,
        language, matches.flatMap(([, candidate]) => candidate.representations.map(source => source.title)))
      if (label) labels.set(omission, label)
    }
  }
  const sources = [...cited.values()]
  if (omissions.length) {
    const names = unlinkedChatSourceNames(language, { omissions, labels,
      previous: { names: payload.source_omission_names, omissions: payload.source_omissions ?? [] } })
    payload = { ...payload, source_omissions: [...(payload.source_omissions ?? []), ...omissions], source_omission_names: names }
  }
  if (sources.length === 0) {
    if (!('sources' in payload)) return payload
    const payloadWithoutSources = { ...payload }
    delete payloadWithoutSources.sources
    return payloadWithoutSources
  }
  // The model has already selected these exact authorized sources. Preserve its prose and
  // render missing reader-issued citations as source metadata, without another model round.
  const content = payload.content
  const citations = typeof content === 'string'
    ? sources.flatMap(source => source.kind === 'chat_message' && source.citation &&
      !content.includes(source.citation) ? [source.citation] : [])
    : []
  return {
    ...payload,
    ...(citations.length ? { content: [content, ...citations].join('\n\n') } : {}),
    sources,
  }
}
