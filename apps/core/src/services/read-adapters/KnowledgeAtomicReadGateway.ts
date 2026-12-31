import { SARA_OWNER_TENANT_ID } from '../../config/ownerTenant'
import { isDevelopmentOwner } from './developmentOwner'
export { isDevelopmentOwner } from './developmentOwner'
import { setImmediate as yieldToWorker } from 'node:timers/promises'
import { pendingKnowledgeRefs, readKnowledgeRemainders, prepareKnowledgeSearchOrder, readRankedKnowledgePage, reportKnowledgeEpochMismatch, type KnowledgeSearchPosition, type KnowledgePosition, type KnowledgeSelectors } from '../../db/repositories/knowledgeCandidateRead'
import { readKnowledgePageBundle } from '../../db/repositories/knowledgePageBundle'
import { knowledgePostingDigest, refreshKnowledgeReadKeys, type KnowledgeReadScope } from './KnowledgeReadProjection'
import { readAtomicRepresentationCoverage } from '../../db/repositories/atomicUnitRetrieval'
import { RuntimeProfileResolver } from '../../ai-runtime/profiles/RuntimeProfileResolver'
import { setPageVisibility, restoreVisibility, withKnowledgeReadMode, withPointVisibility, type VisibilitySettings } from '../../db/repositories/knowledgeRead'
import { readKnowledgeDeliveryIndex } from './KnowledgeDeliveryIndex'
import { developmentChangeScan, readDevelopmentBindingRanks, readKnowledgeMailThreads, readKnowledgeCandidates, readSystemCKnowledgeCandidates, readKnowledgeLineagePage, readKnowledgeNoticeEvidence, readKnowledgeCorrectionLinks, readKnowledgePayloads, readDevelopmentActionRefs, readKnowledgeLinkedUnits, developmentSubjectRefQuery, knowledgeSearchMatch, knowledgeSearchTerms, knowledgeLiveSources, deletedMailMessage, deletedMailThread, knowledgeDecryptedSearchVectors, readKnowledgeSearchWordCounts, readDevelopmentMatchWords, developmentKnowledgeSearchMatches, developmentKnowledgeSearchDocument, pageDevelopmentCandidates, knowledgeEntityNameUnits, type DevelopmentCandidatePage, type DecryptedKnowledgeSearchRow } from '../../db/repositories/atomicUnitKnowledge'
import { readDirectPredecessors, resolveCurrentUnits } from '../../db/repositories/atomicUnitCurrentResolution'
import { activeAtomicChatWorkingStateUnit, activeAtomicMemoryUnit, admitAtomicMemoryChatScope,
  atomicChatWorkingStateLabels, collectCurrentAtomicContextPages, readableChatMemoryThreads,
  storedAtomicHeadCoverageScope } from '../../db/repositories/atomicUnitContext'
import { readSaraHiddenUnitIds } from '../../db/repositories/atomicUnitSaraVisibility'
import { excludeWithheldNotes } from '../../db/operations/derivedNotes'
import { connectorContactAiVisibilityPredicate, connectorSourceObjectVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'
import { ordinaryChatThreadVisibility } from '../ProactivePrivacy'
import { sql, type Kysely, type Transaction } from 'kysely'
import { DEFAULT_TIME_ZONE, type ObjectWikiChatReadObjectType, type WikiSectionKey } from '@sara/contracts'
import { ATOMIC_UNIT_SUBJECT_LINK_ROLES, getDatabase, type Database } from '../../config/database'
import { createDbStatementCounterScope } from '../../config/db-statement-counter'
import { withIndependentDatabaseConnectionScope } from '../../config/database-connection-scope'
import { executeReadOnlyDatabaseTransaction, isPostgresTransactionTimeout, readInDatabaseTransaction } from '../../config/database-query-access'
import { getEvidenceResearchStatementTimeoutMs } from '../../config/searchTimeouts'
import { AtomicUnitObjectLinkStore } from '../atomic-units/AtomicUnitObjectLinkStore'
import { AtomicUnitPayloadRowCodec } from '../atomic-units/AtomicUnitPayloadRowCodec'
import { AtomicUnitPayloadCipherAdapter } from '../atomic-units/AtomicUnitPayloadCipherAdapter'
import { isDevelopmentSubjectType, type DevelopmentSubjectType } from '../atomic-units/AtomicUnitTypes'
import { atomicUnitSourceState, canonicalJson, servedSourceState, stableHash, TENANT_WORKSPACE_KEY, type AtomicSourceReadState } from '../atomic-units/AtomicUnitStoreDomain'
import { emailMessageCorrespondencePredicate } from '../MailIdentityService'
import type { SemanticSourceAdmissionReadResult } from '../semantic-memory/admission/SemanticSourceAdmissionReadContracts'
import { createKyselySemanticSourceAdmissionReadRepository, type AdmissionObjectRow } from '../semantic-memory/admission/KyselySemanticSourceAdmissionReadRepository'
import { objectReferenceDecisions, SemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import { sectionForUnit } from '../semantic-memory/wiki/ObjectWikiSectionMap'
import {isWikiThirdPartyUnit,readWikiAboutSubject,normalizeWikiAddress} from '../semantic-memory/wiki/ObjectWikiAboutSubject'
import { PreparedRetrievalBranchProvider, type AdmittedAtomicRankUnit } from '../retrieval/RetrievalGatewayService'
import { isAssetPreparedObjectType, isEmailDerivedPreparedObjectType, preparedObjectMailboxAccessPredicate, resolvePreparedObjectMailboxAccess } from '../prepared-metadata/PreparedObjectReadService'
import { mailboxReadAccountPredicate, mailboxReadSourcePredicate } from '../MailboxReadAccess'
import { readChatSenderCutoff } from '../chat/ChatMessageSender'
import { TEST_MATERIAL_NOTE } from '../retrieval/ChatReadGatewayService'
import { chatInContext } from '../../ai-employees/canonical/start/liveInput'
import { TenantAccessService } from '../TenantAccessService'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { recordKnowledgeReadDeadline, timeStepAwait, recordStepTiming } from '../../ai-employees/canonical/runtime/stepTimings'
import { markChatTurn } from '../../observability/logolytics'
import { formatLocalTimeLabel } from '../../ai-employees/canonical/tools/executor/localTimeFields'
import { knowledgeReadReuse, type PendingKnowledgeRead } from './knowledgeReadReuse'
import { words, rankTerms, scoreQuestionUnits, questionTerms, displayValue, nameWords, type QuestionUnit } from '../chat/ChatQuestionContextPackage'
import { compareDevelopmentRelevance, developmentKnowledgeClassifier, developmentKnowledgeFields, developmentKnowledgeKind, developmentMechanical, developmentRoleMatches, developmentExactAction, developmentLotseSelection, type DevelopmentActionTarget, type DevelopmentActionObject, type DevelopmentRelevanceRole } from './developmentKnowledgeRelevance'
import { classifyDevelopmentQuestion, developmentNamedObjects, namesDevelopmentScope, DEVELOPMENT_SIMILARITY_FLOOR, developmentCardToken, developmentFileBasename, developmentIdentifierMatches, developmentSentenceWords, fuseDevelopmentSentenceRanks, rankDevelopmentIdentifiers } from './developmentQueryRoute'
import { readAdapterDeadline, openReadCursor, sealReadCursor, readCursorBinding, readCursorStaleError, openServerReadCheckpoint, serverReadCheckpoint, ReadAdapterRequestError, type ServerReadPage, type ServerReadCheckpoint } from './ReadAdapter'
import { developmentLiteralBasisRevision, isDevelopmentLiteralSearchQuestion, readDevelopmentLiteralPage as readDevelopmentLiteralPageBasis } from './DevelopmentLiteralPage'
import { getDevelopmentLiteralBasisCache, type DevelopmentLiteralBasisCacheKey, type DevelopmentLiteralBasisSnapshot } from './DevelopmentLiteralBasisCache'
import { readKnowledgeRevision } from '../../db/repositories/knowledgeReadIndex'
import { isDevelopmentHistoryLabel } from '../atomic-units/AtomicLabelRegistry'

export type ExactKnowledgeSubject = { type: 'chat_thread' | 'task' | 'initiative' | 'company' | 'contact' | 'user'; id: string }

export interface KnowledgeAtomicReadInput {
  tenantId: string
  userId: string
  objectType?: ObjectWikiChatReadObjectType | 'user' | DevelopmentSubjectType
  category?: 'dev'
  sourceState?: 'auto' | 'active' | 'inactive'
  objectId?: string
  /** Internal address selector resolved from readable sender headers, never a synthetic contact. */
  mailPersonAddress?: string
  /** Runtime gather questions use existing complete-population ranking instead of literal filtering. */
  rankQuestion?: true
  /** Internal question package only. Keep the admitted vector ranks separate for three-channel fusion. */
  includeVectorRanks?: true
  questionReference?: string
  referenceScope?: string
  memoryReceiver?: 'owner' | 'test' | 'planner'
  memoryThreadId?: string
  question?: string
  section?: WikiSectionKey
  signal?: AbortSignal
  /** System C consumes the complete subject result in one snapshot. */
  bulkSubjectLineage?: true
  /** Server-side inventory of an exact development subject's active heads and occurrences. */
  developmentUnitIds?: readonly string[]
  /** Server-side pre-action projection from an already authorized development receiver. */
  developmentRelevance?: DevelopmentRelevanceRole | { role: string; objects: readonly DevelopmentActionObject[] }
  /** Explicit meaning-only continuation of a development question. */
  developmentSimilar?: true
  /** A miss reports how many admitted Units the meaning list would hold, counted over the
   * same distance set instead of a second full read. */
  developmentSimilarCountOnMiss?: true
  developmentPage?: DevelopmentCandidatePage
  /** Transport pages count the complete admitted order, including distinct IDs with identical text. */
  developmentBatch?: boolean
  pendingRefs?: readonly string[]
  /** Which delivered page of a development text search gets its payloads read. */
  knowledgePage?: { offset: number; size: number; position?: KnowledgeSearchPosition }
  onSearchOrder?: (position: KnowledgeSearchPosition, revision: string) => void
  /** Chat packs the fully ranked selection after source admission. */
  developmentChatPage?: (ordered: Row[], startRef: string) => {
    records: Row[]; nextRef?: string; omitted: { refs: string[]; fullTextRefs: string[] }
  }
  /** Exact carried refs to re-admit on replay, independently of the current selection. */
  developmentReplayRefs?: readonly string[]
  /** Server-confirmed open-work bundle scope, not an external read parameter. */
  openWorkChatThreadId?: string
  /** Explicit server change capture, never a semantic query inferred from prose. */
  recentChanges?: { from?: string; to?: string; cursor?: string; count?: number; unitRefs?: string[]; exclusiveEnd?: true; development?: true
    /** Order dated development entries by their event instead of by their storage. */
    eventClock?: true
    /** Names every entry of the window instead of opening some, for a page that counts them by where they come from. */
    census?: true }
}

export type SystemCKnowledgeSubject = { objectType: ObjectWikiChatReadObjectType | 'user'; objectId: string }

export interface KnowledgeAtomicReadResult {
  searchPosition?: KnowledgeSearchPosition
  rankedWindow?: { offset: number; total: number; searched: number; withoutVector: number }
  /** S25: units changed after the build cut, shown in front of the ranked page. */
  freshBlock?: { keys: number; shown: number; without_words: number; from_order: number }
  validateQuestionOrder?: () => Promise<void>
  questionOrder?: import('../../db/repositories/knowledgeCandidateRead').QuestionOrder
  requiredRecords?: Array<Record<string, unknown>>
  nextRankedPage?: () => Promise<KnowledgeAtomicReadResult>
  vectorRanks?: ReadonlyMap<string, number>
  referenceVectorRanks?: ReadonlyMap<string, number>
  server_checkpoint?: ServerReadCheckpoint | null
  queryRoute?: 'object'
  records: Array<Record<string, unknown>>
  revision: string
  examinedCount: number
  omittedCount: number
  developmentSimilarCount?: number | null
  developmentInactiveMatching?: number
  developmentBindingUnrelated?: { count: number; afterRef: string }
  developmentChatOmitted?: { refs: string[]; fullTextRefs: string[] }
  developmentPage?: {
    total?: number
    orderedRefs?: string[]
    contextRefs?: string[]
    remaining: number; nextRef?: string; oversizedRef?: string; mechanicalCount?: number
    uncounted_stages?: readonly ['structure', 'text']
  }
  sourceState?: {
    served: 'active' | 'inactive'
    inactive_matching: number
    inactive_total: number | null
    inactive_total_status?: 'not_computed'
  }
  aboutMeExclusions?: {
    inactiveSourceCount: number
    activeSourceCount: number
    lifecycleNoticeCount: number
    successorContextCount: number
  }
  excludedChatNoteCount?: number
  participation: { considered: number; without_units: number; unresolved: number }
  originalSourceCandidates?: Array<{ ref: string; domain: 'email'; read_mode: 'thread'; thread_ref: string; subject: string | null }>
  embeddingCoverage?: { status: 'known' | 'unknown'; eligible: number | null; indexed: number | null; missing: number | null; reason?: string }
  ranking?: { semanticAvailable: boolean; indexedCount: number; eligibleCount: number; limitations: string[] }
  /** Full-snapshot notice counts for a page-first search; detail is windowed. */
  searchNoticeCounts?: { retracted: number; superseded: number }
  textFilter?: {
    text: string
    anyWord?: true
    directMatchCount: number
    objectMatchCount?: number
    linkedEvidenceCount: number
    contestedContextCount: number
    excludedCount: number
    unassessedCount: number
    preTextAdmissionFailuresByReason: {
      incomplete_assertion: number
      unavailable_required_reference: number
      source_policy_or_lineage: number
      incomplete_conflict: number
    }
    reason?: 'NO_ADMITTED_TEXT_MATCH'
  }
  changesPage?: {
    has_more: boolean
    cursor: string | null
    examined_count: number
    candidate_count?: number
    excluded_development_count?: number
    window_ids?: string[]
    /** Stored in the window, dated before it. Counted on the first page of an event-ordered read. */
    backdated_count?: number
    /** Digest scan only: entries counted by category before each listed unit, and after the last one. */
    skipped?: NonNullable<KnowledgeCandidates['skippedChanges']>
  }
  exactSubject?: { complete: boolean; limitations: string[] }
}

/** DB-PERF SLICE A: complete admitted order/count basis for Development literal search.
 * It applies the existing head/lifecycle/source-admission/contested/order rules and
 * returns no object links, delivered payloads, lineage/reference output, revision or
 * grouping for all matches; the page-first adapter reads detail only for the delivered
 * window. The admission verdict still evaluates the existing source policy rows. */
export type KnowledgeDevelopmentLiteralBasis = {
  /** Final delivered order, every admitted match once, deterministic. */
  orderedRefs: string[]
  total: number
  examined: number
  omitted: number
  textFilter: KnowledgeAtomicReadResult['textFilter']
  query: string
  sourceState: KnowledgeAtomicReadResult['sourceState']
  /** [ref, head_id|null, head_version|null, exposure_state|null], ordered by orderedRefs. */
  heads: Array<[string, string | null, number | null, string | null]>
  /** Admission failure counts keyed by reason, sorted by reason. */
  admissionFailures: Record<string, number>
  /** Compact sorted refs rejected by admission (explicit accounting, no silent drop). */
  rejectedRefs: string[]
}
type DevelopmentLiteralBasisSink = {
  orderedRefs?: string[]
  heads?: KnowledgeDevelopmentLiteralBasis['heads']
  admissionFailures?: Record<string, number>
  rejectedRefs?: string[]
  /** Lead/Chat page-first: also compute full-snapshot grouping/annotation metadata. */
  grouping?: true
  textMatches?: Record<string, unknown>
  alsoRecordedAs?: Record<string, Array<{ ref: string; observed_at: unknown }>>
  currentRefs?: string[]
  retractedNoticeCount?: number
  supersededNoticeCount?: number
}

/** DB-PERF SLICE A + Lead/Chat Plan B: one page of the admitted literal order.
 * The basis is computed once per read; only `records` is hydrated for the
 * requested admitted window (lineage, references, object links, payload). */
export type KnowledgeDevelopmentLiteralPage = {
  basis: KnowledgeDevelopmentLiteralBasis
  revision: string
  offset: number
  size: number
  records: Array<Record<string, unknown>>
  total: number
  nextOffset: number | null
  remaining: number
  rejected: string[]
  ranking?: KnowledgeAtomicReadResult['ranking']
  /** Full-snapshot notice accounting (not the delivered window). */
  noticeCounts?: { retracted: number; superseded: number }
}

function textFilterRankingCoverage(query: string, textFilter: NonNullable<KnowledgeAtomicReadResult['textFilter']>,
  eligibleCount: number, prioritizeLiveSources: boolean,
  hybrid?: { semanticAvailable: boolean; indexedCount: number; limitations: readonly string[] }):
  NonNullable<KnowledgeAtomicReadResult['ranking']> {
  return {
    semanticAvailable: hybrid?.semanticAvailable ?? false, indexedCount: hybrid?.indexedCount ?? 0, eligibleCount,
    limitations: [
      `Applied literal text filter ${JSON.stringify(query)} requiring ${textFilter.anyWord ? 'at least one' : 'each'} case-insensitive simple query token to match a full stored lexeme or a literal part of one in the label, value or qualifiers. ${textFilter.directMatchCount} admitted direct matches; ${textFilter.linkedEvidenceCount} additional admitted correction evidence units; ${textFilter.contestedContextCount} additional contested context units. No stemming, synonym or spelling expansion, semantic threshold or unrelated fallback was used.`,
      ...(textFilter.objectMatchCount ? [`${textFilter.objectMatchCount} admitted object matches are ordered first, followed by the remaining literal search results.`] : []),
      'Within comparable relevance positions, exact all-token matches precede part matches, followed by word relevance and recorded-date ordering. Matching correction/evidence groups are placed first; contested groups retain their complete admitted membership and owner-conflict order. All selected records remain reachable through the existing continuation, including groups too large for one page.',
      ...(prioritizeLiveSources ? ['Within eligible list positions, supported assertions with a living original source precede earlier SARA chat notes. Each class keeps its relative order, and all other positions stay fixed.'] : []),
      'A stored-token match can be in suppressed retired payload. Lifecycle notices disclose no retired value and are never current instructions. Linked evidence and contested context are identified separately from direct token matches.',
      `Text was not assessed for ${textFilter.unassessedCount} admitted encrypted retired units; their payloads were not decrypted. Text exclusions are separate from source-admission gaps. No absence claim about unreadable, unimported, hidden or excluded-state knowledge is established.`,
      ...(textFilter.reason ? ['NO_ADMITTED_TEXT_MATCH: zero assessed matches for the applied text predicate in the admitted stored scope. Original sources outside this read and units with unknown match status remain open.'] : []),
      ...(hybrid ? [
        hybrid.semanticAvailable
          ? 'Literal selection and semantic ordering are separate: a semantic query embedding ranked the complete admitted literal-match population by mean RRF k=60 over word and unit-representation channels when available. It added, removed and widened no match: the literal filter above alone decides membership, and semantic similarity is only an ordering signal.'
          : 'Semantic query embedding was unavailable for this read; the complete admitted literal-match population retains word/recorded-date ordering. It added, removed and widened no match: the literal filter above alone decides membership.',
        ...hybrid.limitations,
      ] : []),
    ],
  }
}

type Row = Record<string, any>
const hex = (value: unknown): string => Buffer.isBuffer(value) ? value.toString('hex') : String(value).toLowerCase()
const iso = (value: unknown): string | null => value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : null
const retiredDevelopmentStates = new Set(['superseded', 'invalidated', 'expired', 'archived', 'retracted'])

function developmentIssueStates(
  developmentPopulation: Array<Record<string, unknown>>, now: number,
  fieldsFor: (record: Record<string, unknown>) => Record<string, unknown>,
) {
  const issueStates = new Map<string, { closed: boolean; at: string }>()
  for (const record of developmentPopulation) {
    if (record.label_key !== 'dev.issue') continue
    const fields = fieldsFor(record)
    if (typeof fields.issue_id !== 'string' || (fields.kind !== 'issue' && fields.kind !== 'fix')) continue
    if (record.valid_from && Date.parse(String(record.valid_from)) > now) continue
    const closed = fields.kind === 'fix' || record.lifecycle_notice === true ||
      (typeof record.valid_until === 'string' && Date.parse(record.valid_until) <= now)
    const at = iso(record.observed_at) ?? ''
    const previous = issueStates.get(fields.issue_id)
    if (!previous || at > previous.at || (at === previous.at && !closed)) {
      issueStates.set(fields.issue_id, { closed, at })
    }
  }
  return issueStates
}

const originalAssertionSourceTypes = new Set([
  'chat_message', 'email_message', 'email_thread', 'asset', 'asset_version', 'document', 'contact', 'company', 'calendar_event',
])

type KnowledgeCandidates = Awaited<ReturnType<typeof readKnowledgeCandidates>>

type KnowledgeCandidate = KnowledgeCandidates['rows'][number]
export type KnowledgeProjectionRow = {
  candidate: KnowledgeCandidate
  record: Row
  status: string
  sources: unknown[]
  inactive?: boolean
}
type AdmissionFailure = 'incomplete_assertion' | 'unavailable_required_reference' | 'source_policy_or_lineage'
type UnitVersionRead = {
  questionPackage?: true
  unitRefs: string[]
  includeHistory?: true
  issuedSearchNotices?: { category?: 'dev' }
}

async function readVersionChain(trx: Transaction<Database>, tenantId: string, startId: string) {
  const resolved = await resolveCurrentUnits(trx, { tenantId, unitIds: [startId], includePath: true })
  const path = resolved.get(startId)?.path
  if (!path) throw new Error('ATOMIC_VERSION_CHAIN_UNAVAILABLE')
  // Seed the whole forward path, including any visible link to a withheld destination.
  // Then walk backwards so opening a middle or terminal version still reaches older stages.
  const positions = new Map(path.map((id, index) => [id, index]))
  let frontier = path
  while (frontier.length) {
    const predecessors = await readDirectPredecessors(trx, { tenantId, unitIds: frontier })
    const pending: string[] = []
    for (const [id, direct] of predecessors) {
      for (const predecessor of direct) {
        if (positions.has(predecessor)) continue
        positions.set(predecessor, positions.get(id)! - 1)
        pending.push(predecessor)
      }
    }
    frontier = pending
  }
  return positions
}

// Same sentence order as the chat memory item (ChatMemoryRuleContext); an object without a
// statement or value carries no readable text for a pair.
export const unitValueText = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  const record = value as Record<string, unknown>
  const fields = record.fields && typeof record.fields === 'object' && !Array.isArray(record.fields)
    ? record.fields as Record<string, unknown> : undefined
  const candidate = fields?.statement ?? fields?.value ?? record.value
  if (candidate === undefined || candidate === null) return ''
  return typeof candidate === 'object' ? JSON.stringify(candidate) : String(candidate)
}

const supportedHistoryReasons = new Set(['missing_successor', 'retracted', 'inactive', 'expired'])

function supportedValue(record: Record<string, unknown>) {
  const value = record.value as { type?: unknown; value?: unknown } | undefined
  return { ref: record.ref, value: value?.type === 'string' ? value.value : record.value ?? null,
    observed_at: record.observed_at, sources: record.sources }
}

// Two lines of the validity mark; the same wording the chat memory block uses.
const renderValidityMark = (newStage: Record<string, unknown>, oldStage: Record<string, unknown>) => {
  const newText = unitValueText(newStage.value)
  const oldText = unitValueText(oldStage.value)
  if (!newText || !oldText || oldText === newText) return undefined
  const newAt = formatLocalTimeLabel(String(newStage.observed_at ?? ''), DEFAULT_TIME_ZONE, false) ?? 'unknown'
  const oldAt = formatLocalTimeLabel(String(oldStage.observed_at ?? ''), DEFAULT_TIME_ZONE, false) ?? 'unknown'
  return [`gilt (Stand ${newAt}): ${newText}`,
    `  überholt (Stand ${oldAt}): ${oldText}. Ersetzt durch den Stand ${newAt}.`]
}

async function unitsWithLiveSource(trx: Transaction<Database>, input: KnowledgeAtomicReadInput, unitIds: string[]) {
  if (!unitIds.length) return new Set<string>()
  const result = await timeStepAwait('knowledge.atomic.live_sources_ms', () =>
    knowledgeLiveSources(input, sql`source.unit_id = ANY(${unitIds}::uuid[])`).execute(trx))
  return new Set(result.rows.map(row => row.unit_id))
}

// Subject links keep the object's own role (company, project) next to the
// historical `about` rows; all of them are subject evidence for the object page.
const SUBJECT_LINK_ROLES = ATOMIC_UNIT_SUBJECT_LINK_ROLES

async function readSubjectLinks(trx: Transaction<Database>, input: KnowledgeAtomicReadInput, unitIds: readonly string[]) {
  const links = unitIds.length ? await timeStepAwait('knowledge.atomic.object_links_ms', () =>
    new AtomicUnitObjectLinkStore(trx).objectsForUnits({ tenantId: input.tenantId,
      workspaceKey: TENANT_WORKSPACE_KEY, unitIds, roles: [...SUBJECT_LINK_ROLES], objectRefsOnly: true, rlsEnforced: true })) : []
  const aboutLinksByUnit = new Map<string, typeof links>()
  for (const link of links) {
    if (!link.object_ref_id || !SUBJECT_LINK_ROLES.includes(link.role as typeof SUBJECT_LINK_ROLES[number])) continue
    const unitLinks = aboutLinksByUnit.get(link.unit_id) ?? []
    unitLinks.push(link)
    aboutLinksByUnit.set(link.unit_id, unitLinks)
  }
  return aboutLinksByUnit
}

async function readLineage(
  trx: Transaction<Database>, input: KnowledgeAtomicReadInput, unitIds: readonly string[], querySearch: boolean,
  includeObjectLinks = true, namedLineage = false,
) {
  const aboutLinksByUnit = await readSubjectLinks(trx, input, includeObjectLinks ? unitIds : [])
  const lineage = await timeStepAwait('knowledge.atomic.lineage_ms', () =>
    readKnowledgeLineagePage(trx, input.tenantId, unitIds, (querySearch && !input.recentChanges) || input.bulkSubjectLineage === true, namedLineage))
  return { aboutLinksByUnit, lineage }
}

type KnowledgeLineage = Awaited<ReturnType<typeof readLineage>>
type OriginReader = typeof import('../../ai-employees/canonical/sources/chat/ChatMemoryRuleContext').readChatMemoryOrigins
type ExactReferencePage = { ids: string[]; rows?: Row[] }
const CHANGE_PAGE_SIZE = 25

function projectionReferenceIds(subjectRefs: readonly string[], rows: KnowledgeCandidates['rows'], lineage: KnowledgeLineage['lineage']) {
  return [...new Set<string>([...subjectRefs, ...rows.flatMap(row => [row.subject_object_ref_id,
    row.primary_scope_object_ref_id, row.value_object_ref_id].filter((id): id is string => !!id)),
    ...lineage.flatMap(row => row.source_object_ref_id ?? row.evidence_object_ref_id ?? [])])]
}

// The receiver and transaction are fixed by the caller. A shared lookup never
// contributes another position's policies to the current revision or cursor.
function sourcePage(trx: Transaction<Database>, tenantId: string, lineage: KnowledgeLineage['lineage'],
  objectRefIds = [...new Set(lineage.flatMap(row => row.source_object_ref_id ?? row.evidence_object_ref_id ?? []))]) {
  const repository = createKyselySemanticSourceAdmissionReadRepository(trx, {
    tenantId,
    objectRefIds,
    programLineage: lineage.flatMap(row => row.policy_snapshot_json?.chat_program ? [row.policy_snapshot_json.chat_program] : []),
  })
  return { repository, decisions: new Map<string, ReturnType<SemanticSourceAdmissionService['read']>>() }
}


/** Statement budget for one knowledge read transaction.
 *
 * `force_custom_plan` no longer rides in this head; forcing it for the whole
 * transaction made every knowledge read statement plan anew (41 % planning share of database time
 * in the 24 h window to 11.12.2026 12:15 Vienna). The exact-subject `object_ref` lookup opts into
 * plan reuse through its `named_plan:knowledge_subject_ref_v1` marker instead.
 */
async function configureKnowledgeRead(trx: Transaction<Database>, statementTimeoutMs: number, transactionTimeoutMs?: number) {
  if (transactionTimeoutMs === undefined) {
    await sql`SELECT set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`.execute(trx)
  } else {
    await sql`SELECT set_config('transaction_timeout', ${String(transactionTimeoutMs)}, true),
                     set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`.execute(trx)
  }
}

export { withPointVisibility } from '../../db/repositories/knowledgeRead'

type RankedPage = Awaited<ReturnType<typeof readRankedKnowledgePage>>
type RankedShape = 'chat' | 'search' | 'hook' | 'action'

// A mismatch blocks only the epoch state it was read from (1.119), not the
// query shape: a later ready epoch is read again. Never cache an identity, row
// or authorization.
export function reportKnowledgeShadowMismatch(shape: RankedShape, scope: KnowledgeReadScope) {
  const epoch = reportKnowledgeEpochMismatch(scope)
  console.warn('knowledge_rank_shadow_mismatch', { shape, epoch, reader: 'canonical' })
}

function isEpochMismatch(error: unknown) {
  return error instanceof Error && ['KNOWLEDGE_BINDING_MISMATCH', 'KNOWLEDGE_ORDER_INCOMPLETE'].includes(error.message)
}

function canonicalReturn(shape: RankedShape, reason: string) {
  if (reason === 'KNOWLEDGE_VIEW_UNAVAILABLE' || reason === 'KNOWLEDGE_READ_REVISION_UNAVAILABLE')
    recordStepTiming('knowledge.rank_question.cold_read', 1)
  recordStepTiming('knowledge.atomic.canonical_return', 1)
  // The reason travels with the turn so worker-*.json shows why the epoch missed.
  markChatTurn('epochMiss', reason)
  console.warn('knowledge_rank_return', { shape, reason, mark: 'epochMiss', reader: 'canonical',
    cold_read: reason === 'KNOWLEDGE_VIEW_UNAVAILABLE' || reason === 'KNOWLEDGE_READ_REVISION_UNAVAILABLE' })
}

/** Current assertions, without generating or persisting a wiki projection. */
export class KnowledgeAtomicReadGateway {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async readExactSubject(input: { tenantId: string; userId: string; subject?: ExactKnowledgeSubject;
    label?: string; signal?: AbortSignal; sourceState?: KnowledgeAtomicReadInput['sourceState'] }): Promise<KnowledgeAtomicReadResult | null> {
    const { ATOMIC_LABEL_KEYS } = await import('../atomic-units/AtomicLabelRegistry')
    if (input.label && !ATOMIC_LABEL_KEYS.includes(input.label))
      throw new ReadAdapterRequestError('invalid_request', 'Use a registered Atomic Unit label.')
    const subject = input.subject ?? (input.label === 'sara.working_note' ? { type: 'tenant', id: input.tenantId } : null)
    if (!subject || (subject.type === 'user' && subject.id.toLowerCase() !== input.userId.toLowerCase())) return null
    const actor = await new TenantAccessService({ db: this.db }).resolveTenantContextForRead({
      requestedTenantId: input.tenantId, userId: input.userId,
    })
    if (actor.tenantId !== input.tenantId || !actor.tenantRole ||
        !actor.memberships.some(member => member.tenant_id === input.tenantId)) return null
    input.signal?.throwIfAborted()
    const { getAtomicUnitProductionRuntime } = await import('../atomic-units/AtomicUnitProductionRuntime')
    return executeReadOnlyDatabaseTransaction(this.db, async trx => {
      const missingOwnedThread = subject.type === 'chat_thread' && !await readableChatMemoryThreads(trx, input)
        .select('thread.id').where('thread.id', '=', subject.id).executeTakeFirst()
      if (missingOwnedThread && input.label === 'sara.chat_note') return null
      let query = trx.selectFrom('object_ref').select('id')
        .modifyFront(sql`/* named_plan:knowledge_subject_ref_v1 */`)
        .where('tenant_id', '=', input.tenantId).where('object_type', '=', subject.type)
        .where('object_id', '=', subject.id).where('deleted_at', 'is', null).where('no_ai_usage', '=', false)
        .where('visibility_scope', 'in', ['tenant', 'scope'])
      if (missingOwnedThread) {
        query = query.where('owner_user_id', '=', input.userId)
          .where(sql<boolean>`object_ref.ai_context_enabled IS DISTINCT FROM false
            AND NOT EXISTS (SELECT 1 FROM chat_threads existing
              WHERE existing.tenant_id = object_ref.tenant_id AND existing.id = object_ref.object_id)`)
      }
      if (subject.type === 'contact') {
        query = query.where(sql<boolean>`exists (select 1 from public.contact source
          where source.tenant_id = object_ref.tenant_id and source.id = object_ref.object_id and source.deleted_at is null
          and ${connectorContactAiVisibilityPredicate({tenantIdColumn:'source.tenant_id',contactIdColumn:'source.id'})})`)
      }
      const ref = await query.executeTakeFirst()
      if (!ref) return null
      const reader = getAtomicUnitProductionRuntime(trx, undefined, { ignoreHistoryWindow: true }).contextRead
      const readPages = (state: 'active' | 'inactive') => collectCurrentAtomicContextPages(async after => {
        input.signal?.throwIfAborted()
        const { context } = await reader.execute({
          tenant_id: input.tenantId, user_id: input.userId, object_ref_id: ref.id, profile: 'current', source_state: state, limit: 100,
          ...(input.label ? { label_keys: [input.label] } : {}), ...(after ? { after } : {}),
        }, { coverageScope: storedAtomicHeadCoverageScope(input) })
        return context
      }, 'KNOWLEDGE_EXACT_SUBJECT', true)
      const now = Date.now()
      const hideSaraHidden = async (pages: Awaited<ReturnType<typeof readPages>>) => {
        const hidden = await readSaraHiddenUnitIds(trx, input.tenantId,
          pages.units.map(unit => unit.assertion.unit_id))
        if (hidden.size) pages.units = pages.units.filter(unit => !hidden.has(unit.assertion.unit_id))
        return pages
      }
      const currentUnits = (pages: Awaited<ReturnType<typeof readPages>>) => pages.units.filter(unit =>
        Object.hasOwn(atomicChatWorkingStateLabels, unit.assertion.label_key)
          ? activeAtomicChatWorkingStateUnit(unit, now) : activeAtomicMemoryUnit(unit, now))
      const activePages = await hideSaraHidden(await readPages('active'))
      const active = currentUnits(activePages)
      const admittedActive = await admitAtomicMemoryChatScope(trx, input, active)
      const served = servedSourceState(input.sourceState ?? 'active', admittedActive.length > 0, activePages.inactiveCount)
      const pages = served === 'inactive' ? await hideSaraHidden(await readPages('inactive')) : activePages
      const current = served === 'inactive' ? currentUnits(pages) : active
      const admitted = served === 'inactive' ? await admitAtomicMemoryChatScope(trx, input, current) : admittedActive
      const omittedCount = pages.omittedCount + current.length - admitted.length
      const sourceState = { served, inactive_matching: activePages.inactiveCount, inactive_total: activePages.inactiveCount }
      const subjectRef = `${subject.type}:${subject.id}`
      const records = admitted.sort((a, b) => b.assertion.observed_at.localeCompare(a.assertion.observed_at) ||
        a.assertion.unit_id.localeCompare(b.assertion.unit_id)).map(({ assertion, head, contradiction_group_id }) => {
        const { unit_id, lineage, assessment, ...value } = assertion
        const sources = [...lineage.sources, ...lineage.evidence_refs].map(source => ({
          source_ref: `${source.object_type}:${source.object_id}`, role: source.role, observed_at: source.observed_at,
          source_state: source.source_state,
          ...(source.source_origin ? { source_origin: source.source_origin } : {}),
        }))
        return { ...value, ref: `atomic_unit:${unit_id}`, subject_ref: subjectRef, status: head.exposure_state,
          ...(head.exposure_state === 'contested' ? { contested: true, contradiction_group_id } : {}),
          ...(assertion.source_state === 'inactive' ? { limitations: ['SOURCE_NO_LONGER_AVAILABLE'] } : {}),
          authority_class: assessment.authority_class, confirmation_state: assessment.confirmation_state, sources }
      })
      return { records, revision: stableHash('knowledge-exact-subject-v1', [records, sourceState, omittedCount, [...pages.limitations].sort()]),
        examinedCount: pages.units.length, omittedCount, sourceState, participation: { considered: 0, without_units: 0, unresolved: 0 },
        exactSubject: { complete: pages.complete && omittedCount === 0, limitations: [...pages.limitations] } }
    }, 'repeatable read')
  }

  async resolveDevObject(input: { tenantId: string; userId: string; question: string; signal?: AbortSignal }) {
    const actor = await new TenantAccessService({ db: this.db }).resolveTenantContextForRead({
      requestedTenantId: input.tenantId, userId: input.userId,
    })
    if (actor.tenantId !== input.tenantId || !actor.tenantRole ||
        !actor.memberships.some(member => member.tenant_id === input.tenantId)) throw new Error('ATOMIC_QUERY_WORKSPACE_ACCESS_DENIED')
    input.signal?.throwIfAborted()
    const matches = await executeReadOnlyDatabaseTransaction(this.db, async trx =>
      trx.selectFrom('object_ref').select(['object_type', 'source_external_id'])
        .where('tenant_id', '=', input.tenantId).where('object_type', 'in', ['dev_topic', 'dev_card'])
        .where('deleted_at', 'is', null).where('no_ai_usage', '=', false)
        .where('visibility_scope', 'in', ['tenant', 'scope'])
        .where(sql<boolean>`lower(source_external_id) = lower(${input.question.trim()})`)
        .execute(), 'read committed')
    input.signal?.throwIfAborted()
    const identities = new Map(matches.map(row => [`${row.object_type}:${row.source_external_id}`, row]))
    if (identities.size > 1) throw new Error('DEV_OBJECT_IDENTITY_AMBIGUOUS')
    return [...identities.values()][0] ?? null
  }

  /** A sender name comes only from its own readable From header, never the owner's To field. */
  async resolveMailPerson(input: { tenantId: string; userId: string; name: string; signal?: AbortSignal }) {
    const address = normalizeWikiAddress(input.name)
    const words = [...new Set(input.name.normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean))]
    if (!address && !words.length) return []
    const actor = await new TenantAccessService({ db: this.db }).resolveTenantContextForRead({
      requestedTenantId: input.tenantId, userId: input.userId,
    })
    if (actor.tenantId !== input.tenantId || !actor.tenantRole ||
        !actor.memberships.some(member => member.tenant_id === input.tenantId)) throw new Error('MAIL_PERSON_WORKSPACE_ACCESS_DENIED')
    input.signal?.throwIfAborted()
    return timeStepAwait('read_source.knowledge.mail_person', () => executeReadOnlyDatabaseTransaction(this.db, async trx => {
      await sql`SELECT set_config('statement_timeout', ${String(getEvidenceResearchStatementTimeoutMs())}, true)`.execute(trx)
      const result = await sql<{ address: string; display_name: string }>`
        SELECT DISTINCT ON (message.from_email_norm) message.from_email_norm AS address,
          COALESCE(NULLIF(trim(message.from_name), ''), message.from_email_norm) AS display_name
        FROM email_message message
        WHERE message.tenant_id = ${input.tenantId}::uuid AND message.deleted_at IS NULL
          AND message.from_email_norm IS NOT NULL
          AND ${address ? sql`message.from_email_norm = ${address}` : sql`regexp_split_to_array(lower(message.from_name), '[^[:alnum:]]+') @> ${words}::text[]`}
          AND ${mailboxReadSourcePredicate({tenantId:'message.tenant_id',ownerUserId:'message.user_id',sourceAccountId:'message.source_account_id'}, input.userId)}
          AND EXISTS (SELECT 1 FROM thread_participant participant
            WHERE participant.thread_id = message.thread_id AND participant.email_norm = message.from_email_norm)
          AND NOT EXISTS (SELECT 1 FROM object_ref withheld
            WHERE withheld.tenant_id = message.tenant_id AND withheld.object_type = 'email_message'
              AND withheld.object_id = message.id AND (withheld.no_ai_usage = true OR withheld.deleted_at IS NOT NULL))
          AND EXISTS (SELECT 1 FROM email_thread thread
            WHERE thread.id = message.thread_id AND thread.tenant_id = message.tenant_id AND thread.deleted_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM object_ref withheld
                WHERE withheld.tenant_id = thread.tenant_id AND withheld.object_type = 'email_thread'
                  AND withheld.object_id = thread.id AND (withheld.no_ai_usage = true OR withheld.deleted_at IS NOT NULL)))
        ORDER BY message.from_email_norm, COALESCE(message.received_at, message.sent_at, message.ingested_at) DESC, message.id DESC
      `.execute(trx)
      input.signal?.throwIfAborted()
      return result.rows
    }, 'read committed'))
  }

  private async knowledgeModel(input: KnowledgeAtomicReadInput) {
    const { profile } = await new RuntimeProfileResolver(this.db, { initializeDefaults: false }).resolveEmbedding({
      tenantId: input.tenantId, userId: input.userId,
      runtimeKey: 'prepared.embedding.query', sourceType: 'prepared-retrieval',
    })
    // No query vector is requested for a lexical hook. Its view still binds
    // the configured coverage profile and never claims a vector dimension.
    return { provider: profile.provider, model: profile.model, dimensions: 0 }
  }

  /** The prewarm job has already verified the live member and thread. No query
   * embedding or model invocation is needed to prepare the admitted views. */
  async prewarmKnowledge(input: { tenantId: string; userId: string; threadId: string }) {
    const { readChatMemoryReceiver } = await import('../../ai-employees/canonical/sources/chat/ChatMemoryRuleContext')
    const receiver = await readChatMemoryReceiver(this.db, input)
    if (!receiver) throw new Error('CHAT_CONTEXT_PREWARM_THREAD_UNAVAILABLE')
    const profile = await this.knowledgeModel(input)
    const dimensions = await sql<{ dimensions: number }>`
      SELECT DISTINCT embedding_dimensions AS dimensions
      FROM public.atomic_unit_representation_binding
      WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${TENANT_WORKSPACE_KEY}::uuid
        AND embedding_provider=${profile.provider} AND embedding_model=${profile.model}
        AND exposure_state='active' AND embedding_dimensions IS NOT NULL`.execute(this.db)
    const actor = { tenantId: input.tenantId, userId: input.userId }
    const warm = async (scope: KnowledgeReadScope) => {
      const progress = { blocks: 0 }
      const startedAt = Date.now()
      const epoch = await refreshKnowledgeReadKeys(this.db, scope, undefined, progress)
      if (!epoch) console.warn('knowledge_epoch_lost', { stage: 'prewarm', mode: scope.mode,
        reason: 'prewarm_unfinished', expected_source_revision: null, expected_policy_revision: null,
        source_revision: null, policy_revision: null, build_ms: Date.now() - startedAt, blocks: progress.blocks })
    }
    for (const { dimensions: size } of dimensions.rows.length ? dimensions.rows : [{ dimensions: 0 }]) {
      const model = { ...profile, dimensions: size }
      const chat = { ...actor, mode: 'chat', receiver, threadId: input.threadId,
        sourceState: 'active', model, question: '' } as const
      await warm(chat)
      if (receiver !== 'planner' && isDevelopmentOwner(actor))
        await warm({ ...chat, referenceScope: 'development' })
      await warm({ ...actor, mode: 'search', sourceState: 'auto', model })
    }
  }

  /** Jev pulls the next page only after completing the previous one. */
  async readQuestionPage(input: KnowledgeAtomicReadInput) {
    if (!input.rankQuestion || !input.includeVectorRanks || !input.memoryReceiver || !input.memoryThreadId
      || input.category || input.developmentRelevance) throw new Error('QUESTION_KNOWLEDGE_SCOPE_REQUIRED')
    return this.read({ ...input, knowledgePage: { offset: 0, size: 50 } })
  }

  /** DB-PERF SLICE A: admitted order/count basis for Development literal search.
   * Only the identifier/literal development route is supported; the sentence route
   * keeps its complete old path and is refused here. */
  async readDevelopmentLiteralBasis(input: KnowledgeAtomicReadInput): Promise<KnowledgeDevelopmentLiteralBasis> {
    if (input.category !== 'dev' || input.objectType || input.objectId || input.mailPersonAddress !== undefined
      || input.developmentSimilar || input.developmentRelevance || input.recentChanges || input.rankQuestion)
      throw new Error('DEVELOPMENT_LITERAL_BASIS_ROUTE_REQUIRED')
    if (input.question?.trim()) {
      const subject = await this.resolveDevObject({ ...input, question: input.question })
      if (subject?.source_external_id && isDevelopmentSubjectType(subject.object_type))
        throw new Error('DEVELOPMENT_LITERAL_BASIS_ROUTE_REQUIRED')
    }
    const snapshot = input.knowledgePage && this.db.isTransaction ? this.db as Transaction<Database> : undefined
    return (await this.prepareRead(input, undefined, snapshot)).readDevelopmentLiteralBasis()
  }

  /** Lead/Chat Plan B: admitted basis + only the requested page hydrated.
   * Returns null for every route that is not the Development literal/KW search
   * (sentence, object, before-action, recent, version, ranked) so the caller
   * keeps the unchanged old path. Old cursors are rejected by the new revision. */
  async readDevelopmentLiteralPage(input: KnowledgeAtomicReadInput, offset: number, size: number):
    Promise<KnowledgeDevelopmentLiteralPage | null> {
    if (input.category !== 'dev' || input.objectType || input.objectId || input.mailPersonAddress !== undefined
      || input.developmentSimilar || input.developmentRelevance || input.recentChanges || input.rankQuestion)
      return null
    const question = input.question?.trim() ?? ''
    // Cheap route gate BEFORE prepareRead: a sentence/meaning question must not
    // start the embedding/ranking promise only to be declined and repeated later.
    if (!isDevelopmentLiteralSearchQuestion(question) || input.sourceState === 'inactive'
      || input.section === 'sources' || input.openWorkChatThreadId || input.developmentReplayRefs?.length
      || input.developmentPage || input.developmentChatPage || input.developmentBatch
      || input.pendingRefs?.length || input.developmentFastPath === false)
      return null
    {
      const subject = await this.resolveDevObject({ ...input, question: input.question })
      if (subject?.source_external_id && isDevelopmentSubjectType(subject.object_type)) return null
    }
    const snapshot = input.knowledgePage && this.db.isTransaction ? this.db as Transaction<Database> : undefined
    try {
      return await (await this.prepareRead(input, undefined, snapshot)).readDevelopmentLiteralPage(offset, size)
    } catch (error) {
      if (error instanceof Error && error.message === 'DEVELOPMENT_LITERAL_BASIS_ROUTE_REQUIRED') return null
      throw error
    }
  }

  /** A digest can consume several source pages. Bind its window and actor
   * once, and discard the scan at the end of this one response. The next
   * external continuation must re-open and recheck the full window. */
  async withDevelopmentChangeScan<T>(
    scope: { tenantId: string; userId: string; dateRange: { from: string; to: string }; count: number; signal?: AbortSignal },
    consume: (readPage: (cursor?: string) => Promise<KnowledgeAtomicReadResult | null>) => Promise<T>,
  ): Promise<T> {
    const { tenantId, userId, dateRange: { from, to }, count, signal } = scope
    signal?.throwIfAborted()
    return executeReadOnlyDatabaseTransaction(this.db, async trx => {
      await configureKnowledgeRead(trx, Math.min(getEvidenceResearchStatementTimeoutMs(), 30_000))
      const scan = developmentChangeScan(trx)
      let next: string | null | undefined
      return consume(async cursor => {
        signal?.throwIfAborted()
        if (next !== undefined && (!next || cursor !== next)) throw readCursorStaleError('knowledge_cursor', 'revision_changed')
        // Only a completed page can authorize the next FETCH, never a concurrent or failed one.
        next = null
        const input: KnowledgeAtomicReadInput = { tenantId, userId, section: 'recent_changes', signal,
          recentChanges: { from, to, count, cursor, exclusiveEnd: true, development: true, eventClock: true } }
        const result = await (await this.prepareRead(input, undefined, trx, undefined, undefined, scan)).execute()
        next = result?.changesPage?.cursor ?? null
        return result
      })
    }, 'repeatable read')
  }

  async read(input: KnowledgeAtomicReadInput, serverPage?: ServerReadPage): Promise<KnowledgeAtomicReadResult | null> {
    if (typeof input.developmentRelevance === 'object' && (input.category !== 'dev' || !isDevelopmentOwner(input))) return null
    const executeRead = async () => {
      if (input.category === 'dev' && !input.developmentSimilar && !input.objectType && !input.objectId && input.mailPersonAddress === undefined
        && !input.developmentRelevance && !input.recentChanges && input.question?.trim()) {
        const subject = await this.resolveDevObject({ ...input, question: input.question })
        if (subject?.source_external_id && isDevelopmentSubjectType(subject.object_type)) {
          const result = await this.read({ ...input, question: undefined,
            objectType: subject.object_type, objectId: subject.source_external_id })
          return result && { ...result, queryRoute: 'object' as const }
        }
      }
      // The automatic planner block already owns a repeatable-read, actor-bound snapshot.
      const developmentSubject = input.category === 'dev' && isDevelopmentSubjectType(input.objectType)
      const snapshot = (developmentSubject || input.developmentRelevance || input.knowledgePage) && this.db.isTransaction ? this.db as Transaction<Database> : undefined
      return (await this.prepareRead(input, serverPage, snapshot)).execute()
    }

    const reads = knowledgeReadReuse.getStore()?.reads
    if (!reads || input.memoryReceiver || input.category === 'dev' || input.recentChanges || input.developmentRelevance || serverPage) return executeRead()

    input.signal?.throwIfAborted()
    const key = JSON.stringify([
      input.tenantId, input.userId, input.question, input.questionReference, input.referenceScope, input.category, input.sourceState, input.rankQuestion, input.includeVectorRanks, input.memoryReceiver, input.memoryThreadId,
      input.openWorkChatThreadId, input.objectType, input.objectId, input.section, input.mailPersonAddress, input.developmentSimilar,
      input.developmentSimilarCountOnMiss, input.knowledgePage,
    ])
    const existing = reads.get(key)
    if (existing) {
      if (input.onSearchOrder) {
        if (existing.order) input.onSearchOrder(...existing.order)
        else existing.listeners.push(input.onSearchOrder)
      }
      const result = await existing.result
      input.signal?.throwIfAborted()
      return result
    }

    const listeners = input.onSearchOrder ? [input.onSearchOrder] : []
    if (input.onSearchOrder) input = { ...input, onSearchOrder: (...order) => {
      pending.order = order
      for (const listener of listeners) listener(...order)
    } }
    const read = executeRead()
    const pending: PendingKnowledgeRead = { result: read, listeners }
    reads.set(key, pending)
    // Coalesce concurrent positions only. A later page needs a fresh snapshot.
    const release = () => { if (reads.get(key) === pending) reads.delete(key) }
    void read.then(release, release)
    return read
  }

  async readUnitVersions({
    unitRefs, includeHistory, issuedSearchNotices, questionPackage, ...input
  }: Pick<KnowledgeAtomicReadInput, 'tenantId' | 'userId' | 'signal' | 'openWorkChatThreadId' | 'memoryReceiver' | 'memoryThreadId'> & UnitVersionRead) {
    if (!unitRefs.length) return null
    const snapshot = this.db.isTransaction ? this.db as Transaction<Database> : undefined
    // Issued search pages can contain lifecycle notices whose retired values are absent
    // from changes reads. Reuse the search disclosure projection on exactly the issued IDs.
    if (issuedSearchNotices) {
      return (await this.prepareRead({ ...input, category: issuedSearchNotices.category }, undefined, snapshot,
        { unitRefs, issuedSearchNotices })).execute()
    }
    return (await this.prepareRead({ ...input, section: 'recent_changes', recentChanges: { unitRefs } },
      undefined, snapshot, { unitRefs, includeHistory, questionPackage })).execute()
  }

  /** Exact source checks need the revision of each individual read, never the
   * revision of a combined changes page. Share only the data underneath it. */
  async readExactUnitRevisions(
    { tenantId, userId }: Pick<KnowledgeAtomicReadInput, 'tenantId' | 'userId'>,
    refs: readonly string[],
  ): Promise<Map<string, string | null>> {
    const revisions = new Map<string, string | null>(refs.map(ref => [ref, null]))
    if (!revisions.size) return revisions
    const distinct = [...revisions.keys()]
    return timeStepAwait('read_source.knowledge.atomic_read', () => readInDatabaseTransaction(this.db, async (trx, owned) => {
      if (owned) await configureKnowledgeRead(trx, Math.min(getEvidenceResearchStatementTimeoutMs(), 30_000))
      const previous = await setPageVisibility(trx, 'scalar')
      try {
        for (let offset = 0; offset < distinct.length; offset += CHANGE_PAGE_SIZE) {
          const unitRefs = distinct.slice(offset, offset + CHANGE_PAGE_SIZE)
          const input: KnowledgeAtomicReadInput = { tenantId, userId, section: 'recent_changes', recentChanges: { unitRefs } }
          const read = await this.prepareRead(input, undefined, trx)
          const subject = await read.resolveSubject(trx)
          if (!subject) continue
          const candidates = await timeStepAwait('knowledge.atomic.heads_ms', () =>
            readKnowledgeCandidates(trx, subject.candidateQuery))
          const predecessors = await readDirectPredecessors(trx, { tenantId, unitIds: candidates.rows.map(row => row.id) })
          const prepared = []
          const units = new Set<string>()
          for (const ref of unitRefs) {
            const rows = candidates.rows.filter(row => ref === 'atomic_unit:' + row.id)
            if (!rows.length) continue
            const projection = await read.prepareProjection(trx, { rows, next: null }, false, false, predecessors)
            for (const id of projection.unitIds) units.add(id)
            prepared.push({ ref, projection })
          }
          if (!units.size) continue
          const shared = await readLineage(trx, input, [...units], true)
          const sources = sourcePage(trx, tenantId, shared.lineage)
          const referenceIds = new Set<string>()
          const pages = prepared.map(({ ref, projection }) => {
            const lineage = shared.lineage.filter(row => projection.unitIds.has(row.unit_id))
            // A notebook may admit non-private chat references. Never grant
            // that exception to any other projection, including its neighbours.
            const notebook = projection.rows.some(row => row.label_key === 'sara.chat_note')
            if (!notebook) {
              for (const id of projectionReferenceIds(subject.subjectRefs, projection.rows, lineage)) referenceIds.add(id)
            }
            return { ref, projection, lineage, notebook }
          })
          const references: ExactReferencePage = { ids: [...referenceIds] }
          let cutoff: Promise<Date | null> | undefined
          const readCutoff = () => cutoff ??= readChatSenderCutoff(trx)
          // Only admitted, independent units can share the origin read. A
          // notebook, predecessor or replacement can have a different scope.
          const pending: Array<{
            ref: string; steps: ReturnType<typeof read.projectSteps>; units: Parameters<OriginReader>[2]
          }> = []
          for (const { ref, projection, lineage, notebook } of pages) {
            const steps = read.projectSteps(trx, subject, projection, {
              lineage, sources, aboutLinksByUnit: shared.aboutLinksByUnit,
              references: notebook ? undefined : references,
            }, undefined, readCutoff)
            const step = await steps.next()
            if (!step.done) pending.push({ ref, steps, units: step.value })
            else if (step.value.page.records.some(record => record.ref === ref)) revisions.set(ref, step.value.page.revision)
          }
          if (pending.length) {
            const { readChatMemoryOrigins } = await import('../../ai-employees/canonical/sources/chat/ChatMemoryRuleContext')
            const guests = new Map<string, string>()
            const origins = await timeStepAwait('knowledge.atomic.chat_origins_ms', () =>
              readChatMemoryOrigins(trx, input, pending.flatMap(item => item.units), readCutoff, guests))
            for (const { ref, steps } of pending) {
              const step = await steps.next({ origins, guests })
              if (!step.done) throw new Error('KNOWLEDGE_ORIGIN_ALREADY_RESOLVED')
              const { page } = step.value
              if (page.records.some(record => record.ref === ref)) revisions.set(ref, page.revision)
            }
          }
        }
        return revisions
      } finally {
        if (!owned) await restoreVisibility(trx, previous)
      }
    }, 'repeatable read'))
  }

  async readSystemCSubjects(
    { tenantId, userId }: Pick<KnowledgeAtomicReadInput, 'tenantId' | 'userId'>,
    subjects: readonly SystemCKnowledgeSubject[],
  ): Promise<Array<KnowledgeAtomicReadResult | null>> {
    const actor = getDatabaseTenantContext()
    if (actor?.tenantId !== tenantId || actor.userId !== userId) throw new Error('TODAY_USER_CONTEXT_REQUIRED')
    if (!subjects.length) return []
    const scope = { tenantId, userId }

    return timeStepAwait('read_source.knowledge.atomic_read', () => executeReadOnlyDatabaseTransaction(this.db, async trx => {
      await configureKnowledgeRead(trx, Math.min(getEvidenceResearchStatementTimeoutMs(), 30_000))
      await setPageVisibility(trx, 'bulk')
      const results: Array<KnowledgeAtomicReadResult | null> = subjects.map(() => null)
      type Read = Awaited<ReturnType<KnowledgeAtomicReadGateway['prepareRead']>>
      type Resolved = NonNullable<Awaited<ReturnType<Read['resolveSubject']>>>
      const pending: Array<{ position: number; read: Read; resolved: Resolved; context: Resolved['candidateQuery'] }> = []
      let mailboxAccess: ReturnType<typeof resolvePreparedObjectMailboxAccess> | undefined
      const getMailboxAccess = () => mailboxAccess ??= resolvePreparedObjectMailboxAccess(trx, { ...scope, use: 'reading' })
      for (const [position, { objectType, objectId }] of subjects.entries()) {
        const input = { ...scope, objectType, objectId, bulkSubjectLineage: true as const }
        const read = await this.prepareRead(input, undefined, trx)
        const resolved = await read.resolveSubject(trx, getMailboxAccess)
        if (resolved) pending.push({ position, read, resolved, context: resolved.candidateQuery })
      }
      const { prepared, shared } = await withKnowledgeReadMode(trx, 'system_c', async () => {
        const candidates = await timeStepAwait('knowledge.atomic.heads_ms', () =>
          readSystemCKnowledgeCandidates(trx, scope, pending))
        const prepared = []
        const unitIds = new Set<string>()
        for (const subject of pending) {
          const projection = await subject.read.prepareProjection(trx, candidates.get(subject.position) ?? { rows: [], next: null })
          for (const id of projection.unitIds) unitIds.add(id)
          prepared.push({ ...subject, projection })
        }
        const shared = unitIds.size
          ? await readLineage(trx, { ...scope, bulkSubjectLineage: true }, [...unitIds], false)
          : undefined
        return { prepared, shared }
      })
      const sources = shared && sourcePage(trx, tenantId, shared.lineage)
      for (const { position, read, resolved, projection } of prepared) {
        const subjectLineage = shared && {
          sources,
          aboutLinksByUnit: new Map([...shared.aboutLinksByUnit].filter(([id]) => projection.unitIds.has(id))),
          // A stable subset of the union keeps the original source/evidence sequence for this subject.
          lineage: shared.lineage.filter(row => projection.unitIds.has(row.unit_id)),
        }
        const { page } = await read.project(trx, resolved, projection, subjectLineage)
        results[position] = page
      }
      return results
    }, 'repeatable read'))
  }

  /** Background admission only. The caller owns a repeatable-read actor snapshot.
   * Do not pass an actual question to ranking or open a second source path. */
  async projectEpoch(trx: Transaction<Database>, input: KnowledgeAtomicReadInput, ids?: readonly string[]) {
    if (input.category === 'dev' && !isDevelopmentOwner(input)) throw new Error('DEVELOPMENT_OWNER_REQUIRED')
    const admitted: KnowledgeProjectionRow[] = []
    const previous = await setPageVisibility(trx, 'bulk')
    try {
      // Explicit ids (fresh overlay / delta rebuild) select that exact set; the
      // narrow text population requires a question and would return nothing.
      const read = await this.prepareRead(ids ? { ...input, rankQuestion: true } : input,
        undefined, trx, undefined, admitted)
      const subject = await read.resolveSubject(trx)
      if (!subject) throw new Error('KNOWLEDGE_PROJECTION_SCOPE_UNAVAILABLE')
      const context = subject.candidateQuery
      const candidates = await readKnowledgeCandidates(trx, { ...context, query: '',
        input: ids ? { ...context.input, developmentReplayRefs: ids.map(id => 'atomic_unit:' + id) } : context.input })
      const projection = await read.prepareProjection(trx, candidates, false, true)
      const { page } = await read.project(trx, subject, projection)
      if (typeof input.developmentRelevance === 'object') {
        const now = Date.now()
        const fieldsByRecord = new Map(admitted.map(({ record, candidate }) =>
          [record, developmentKnowledgeFields(record.qualifiers ?? candidate.qualifiers_json)]))
        const states = developmentIssueStates(admitted.map(row => row.record), now, record => fieldsByRecord.get(record)!)
        for (const row of admitted) {
          const record = row.record
          const fields = fieldsByRecord.get(record)!
          const kind = developmentKnowledgeKind(String(record.label_key), fields)
          row.inactive = Boolean(record.lifecycle_notice || row.status !== 'active' || fields.withdrawn === true ||
            retiredDevelopmentStates.has(String(record.lifecycle_state)) || kind === 'fix' ||
            (typeof record.valid_until === 'string' && Date.parse(record.valid_until) <= now) ||
            ((kind === 'attempt' || kind === 'issue') && typeof fields.issue_id === 'string' && states.get(fields.issue_id)?.closed))
        }
      }
      return { admitted, examined: page.examinedCount, omitted: page.omittedCount, page }
    } finally {
      await restoreVisibility(trx, previous)
    }
  }

  /** S25 fresh overlay: the units recorded in changed_ids since the build are
   * admitted live under the same point checks (tenant/RLS, NoAI, privacy,
   * deleted, withdrawn mailbox) and in front of the ranked order. Only entries
   * with a word relation to the question are shown; the rest is an exact count
   * with the read path, never an inferred absence. */
  private async freshKnowledgeOverlay(trx: Transaction<Database>, input: KnowledgeAtomicReadInput,
    ids: readonly string[]) {
    const started = performance.now()
    const projected = await withPointVisibility(trx, () => this.projectEpoch(trx, input, ids))
    const terms = [...new Set([...words(input.question ?? ''), ...rankTerms(input.question ?? '')])]
      .filter(term => term.length > 1).map(term => term.toLowerCase())
    const text = (record: Row) => [record.label_key, record.label,
      typeof record.value === 'string' ? record.value : record.value ? JSON.stringify(record.value) : '',
      typeof record.qualifiers === 'string' ? record.qualifiers
        : record.qualifiers ? JSON.stringify(record.qualifiers) : ''].join(' ').toLowerCase()
    const matched = projected.page.records
      .filter(record => { const body = text(record); return terms.some(term => body.includes(term)) })
      .sort((a, b) => String(b.observed_at ?? '').localeCompare(String(a.observed_at ?? '')))
    recordStepTiming('knowledge.rank_question.fresh_ms', performance.now() - started)
    recordStepTiming('knowledge.rank_question.fresh_keys', matched.length)
    const byId = new Map(matched.map(record => [String(record.ref).slice('atomic_unit:'.length), record]))
    return { records: matched, byId, withoutWords: projected.page.records.length - matched.length }
  }

  private async prepareRead(
    input: KnowledgeAtomicReadInput,
    serverPage?: ServerReadPage,
    snapshot?: Transaction<Database>,
    unitVersions?: UnitVersionRead,
    epochRows?: KnowledgeProjectionRow[],
    developmentScan?: ReturnType<typeof developmentChangeScan>,
  ) {
    input.signal?.throwIfAborted()
    const aboutMe = input.objectType === 'user'
    const devObjectType = isDevelopmentSubjectType(input.objectType) ? input.objectType : undefined
    const devObject = devObjectType !== undefined
    const subjectUnits = aboutMe || devObject
    const developmentInventory = devObject && input.developmentUnitIds !== undefined
    const developmentSelector = input.developmentRelevance
    const beforeAction = typeof developmentSelector === 'object' ? developmentSelector : undefined
    const developmentAction = beforeAction && developmentExactAction(beforeAction.objects)
    // The adapter has already added files and steps mentioned in the question.
    // Pure topics and explicit ID replays retain their own visibility plans.
    const actionPoint = input.category === 'dev' && Boolean(developmentAction && (
      developmentAction.files.keys.length || developmentAction.steps.length ||
      developmentAction.targets.some(target => target.type !== 'dev_topic')
    ))
    const pageRequest = beforeAction ? input.developmentPage : undefined
    const remainderCursor = 'development:remaining'
    const unrelatedCursor = 'development:binding-unrelated'
    const cursor = pageRequest?.afterRef
    const lotseCursor = developmentAction && cursor?.match(/^development:lotse3:(\d+)(?::(atomic_unit:[0-9a-f-]{36}))?$/u)
    // Keep the age ordering stable across explicit pages while rechecking today's admission.
    const actionRankTime = lotseCursor ? Number(lotseCursor[1]) : Date.now()
    const readUnrelated = !developmentAction && (cursor === unrelatedCursor || cursor?.startsWith(`${unrelatedCursor}:`))
    const requestedDevelopmentPage = pageRequest && {
      ...pageRequest,
      afterRef: lotseCursor ? lotseCursor[2] : cursor === remainderCursor || (readUnrelated && cursor === unrelatedCursor)
        ? undefined : readUnrelated ? cursor!.slice(unrelatedCursor.length + 1) : cursor,
    }
    const developmentPage = requestedDevelopmentPage
    const classifyDevelopment = developmentSelector ? developmentKnowledgeClassifier(developmentAction ? '' : input.question ?? '',
      typeof developmentSelector === 'string' ? developmentSelector : developmentSelector.role, beforeAction?.objects) : undefined
    const developmentReplayRefs = new Set(input.developmentReplayRefs)
    const recentChanges = input.recentChanges
    const issuedSearchNoticeIds = unitVersions?.issuedSearchNotices
      ? unitVersions.unitRefs.map(ref => ref.slice('atomic_unit:'.length)) : undefined
    // A change window lists current sources. A read of named units may ask for those whose source is gone.
    const requestedSourceState = recentChanges && !recentChanges.unitRefs ? 'active' : input.sourceState ?? 'active'
    const emptySourceState = { served: servedSourceState(requestedSourceState, false, 0), inactive_matching: 0, inactive_total: 0 }
    const changeCount = recentChanges?.count ?? CHANGE_PAGE_SIZE
    if (recentChanges && !unitVersions && (input.section !== 'recent_changes' || input.objectType || input.objectId || input.mailPersonAddress || input.question ||
        !Number.isInteger(changeCount) || changeCount < 1 || changeCount > CHANGE_PAGE_SIZE ||
        (recentChanges.unitRefs ? (!recentChanges.unitRefs.length || recentChanges.unitRefs.length > CHANGE_PAGE_SIZE ||
          recentChanges.unitRefs.some(ref => !/^atomic_unit:[0-9a-f-]{36}$/i.test(ref)) || recentChanges.from || recentChanges.to || recentChanges.cursor)
          : (!recentChanges.from || !recentChanges.to || !Number.isFinite(Date.parse(recentChanges.from)) ||
            !Number.isFinite(Date.parse(recentChanges.to)) || Date.parse(recentChanges.from) > Date.parse(recentChanges.to)))))
      throw new Error('ATOMIC_CHANGE_WINDOW_INVALID')
    const changeClaims = { scope: { tenantId: input.tenantId, actorId: input.userId }, adapter: 'knowledge' as const,
      shape: 'knowledge.recent_changes', binding: readCursorBinding([
        recentChanges?.from ?? null, recentChanges?.to ?? null, ...(recentChanges?.exclusiveEnd ? ['exclusive'] : []),
        ...(recentChanges?.development ? ['development'] : []),
        ...(recentChanges?.eventClock ? ['event'] : []),
      ]) }
    if (serverPage && (serverPage.kind !== 'durable_source_page' || !recentChanges || recentChanges.unitRefs || recentChanges.cursor)) throw new Error('ATOMIC_SERVER_PAGE_INVALID')
    const changePosition = (serverPage?.resume ? openServerReadCheckpoint(changeClaims,serverPage.resume,'knowledge_cursor') : recentChanges?.cursor ? openReadCursor({ ...changeClaims, token: recentChanges.cursor, field: 'knowledge_cursor' }) : null) as {at:string;id:string} | null
    if (changePosition && (!Number.isFinite(Date.parse(changePosition.at)) || !/^[0-9a-f-]{36}$/i.test(changePosition.id)))
      throw readCursorStaleError('knowledge_cursor', 'malformed')
    const mailPerson = input.mailPersonAddress !== undefined
    const mailAddress = normalizeWikiAddress(input.mailPersonAddress)
    if (mailPerson && (!mailAddress || input.objectType || input.objectId)) throw new Error('MAIL_PERSON_ADDRESS_REQUIRED')
    const querySearch = !input.objectType && !input.objectId && !mailPerson
    if (!epochRows && querySearch && !recentChanges && !issuedSearchNoticeIds && !classifyDevelopment && !input.question?.trim()) throw new Error('ATOMIC_QUERY_REQUIRED')
    if (!querySearch && !mailPerson && (!input.objectType || !input.objectId)) throw new Error('ATOMIC_SUBJECT_REQUIRED')
    const developmentQuestion = !epochRows && input.category === 'dev' && querySearch && !recentChanges && !issuedSearchNoticeIds
      && !developmentSelector && input.question?.trim() ? classifyDevelopmentQuestion(input.question) : undefined
    const questionProjection = Boolean(querySearch && input.rankQuestion && input.includeVectorRanks &&
      input.memoryThreadId && !input.category && !recentChanges && !input.section && !input.openWorkChatThreadId)
    const developmentPackage = Boolean(input.memoryThreadId && (input.memoryReceiver === 'owner' || input.memoryReceiver === 'test')
      && (unitVersions?.questionPackage || (querySearch && input.rankQuestion && input.includeVectorRanks
        && !input.category && (namesDevelopmentScope(input.question ?? '') || namesDevelopmentScope(input.referenceScope ?? '')))) && isDevelopmentOwner(input))
    const named = developmentPackage && questionProjection ? developmentNamedObjects(input.question ?? '') : []
    const packageAction = developmentPackage && questionProjection
      ? developmentExactAction(named.some(object => object.type !== 'step') ? named
        : [...named, ...developmentNamedObjects(input.referenceScope ?? '').filter(object => object.type !== 'step')]) : undefined
    const actionScope = developmentAction ?? packageAction
    const identifiers = developmentQuestion?.route === 'identifier' ? developmentIdentifierMatches(developmentQuestion.tokens) : undefined
    const developmentSentence = developmentQuestion?.route === 'sentence'
    const developmentSimilar = input.developmentSimilar && input.category === 'dev' && querySearch
    const developmentSemantic = developmentSentence || developmentSimilar
    const openTopic = developmentQuestion?.openTopic && !developmentSimilar
    const countTopicWords = openTopic && !developmentSemantic
    // The adapter and direct door share late payload reads. Their lexical
    // ranking differs. Identifier reads retain the literal cut from S37.
    const developmentTextPage = input.knowledgePage && !input.rankQuestion && requestedSourceState === 'auto' && querySearch && input.category === 'dev'
      && !developmentSelector && developmentSentence ? input.knowledgePage : undefined
    const directSentence = developmentSentence && !developmentTextPage && !input.openWorkChatThreadId && !unitVersions
    let memberRole: string | undefined
    if (subjectUnits || querySearch || mailPerson) {
      if (aboutMe && input.objectId !== input.userId) throw new Error('ABOUT_ME_ACTOR_REQUIRED')
      const tenantAccess = new TenantAccessService({ db: snapshot ?? this.db })
      const accessInput = { requestedTenantId: input.tenantId, userId: input.userId }
      const context = snapshot ? await tenantAccess.resolveTenantContextFresh(accessInput)
        : await tenantAccess.resolveTenantContextForRead(accessInput)
      memberRole = context.memberships.find(member => member.tenant_id === input.tenantId)?.role
      if (context.tenantId !== input.tenantId || !context.tenantRole ||
          !context.memberships.some(member => member.tenant_id === input.tenantId)) {
        throw new Error(aboutMe ? 'ABOUT_ME_WORKSPACE_ACCESS_DENIED' : 'ATOMIC_QUERY_WORKSPACE_ACCESS_DENIED')
      }
    }
    // Server gather questions rank complete admitted knowledge rather than literal search terms.
    const textSearch = querySearch && !recentChanges && !issuedSearchNoticeIds && !input.openWorkChatThreadId
      && (!input.rankQuestion || developmentQuestion !== undefined)
    // Module loading does not need a database connection or the read snapshot.
    const wikiRuntime = subjectUnits || querySearch || mailPerson ? null : await import('../atomic-units/ObjectWikiProjectionRuntime')
    // Start egress alongside admission, but only use the vector after admission has completed.
    // Capture rejection immediately: the transaction may fail or return before ranking is needed.
    const prepareRankingOn = (db: Kysely<Database>) => new PreparedRetrievalBranchProvider(db).prepareAtomicQuestionRanking({
      tenantId: input.tenantId, userId: input.userId, question: input.question!, signal: input.signal,
    })
    const prepareRanking = () => prepareRankingOn(this.db)
    // Question embedding is provider egress, and its attempt ledger writes. A READ ONLY
    // snapshot pins one transaction connection, so egress must run on the root pool in its
    // own connection scope; never on the pinned READ ONLY transaction.
    const prepareRankingOutsideSnapshot = () => withIndependentDatabaseConnectionScope(() =>
      prepareRankingOn(this.db.isTransaction ? getDatabase() : this.db))
    const referenceRanking = !epochRows && questionProjection && input.questionReference
      ? new PreparedRetrievalBranchProvider(this.db).prepareAtomicQuestionRanking({
          tenantId: input.tenantId, userId: input.userId, question: input.questionReference, signal: input.signal,
        }) : undefined
    const resume = input.knowledgePage?.position
    // The door ranks its candidates like the F-L12 winner: EXACTF and prefix
    // BM25 fuse with an exact cosine rank, so it needs its question embedding.
    // Development literal/KW searches keep the literal membership filter and use the
    // same prepared ranking only to order that complete admitted literal-match
    // population. Without a query embedding they keep word/recorded-date order
    // with an explicit unavailable reason; the literal filter never widens.
    const developmentLiteralHybrid = Boolean(!classifyDevelopment && input.category === 'dev'
      && developmentQuestion && !developmentSemantic && textSearch && !identifiers?.eventOrder.size
      && input.sourceState !== 'inactive' && !recentChanges && !input.openWorkChatThreadId)
    const rankingPromise = !resume && !epochRows && input.question?.trim() && (developmentSemantic ||
        developmentLiteralHybrid ||
        (beforeAction && !developmentAction) ||
        (!classifyDevelopment && !developmentQuestion && !textSearch && !subjectUnits && !['sources', 'recent_changes'].includes(input.section ?? '')))
      ? timeStepAwait('knowledge.atomic.embedding_ms', developmentSemantic || developmentLiteralHybrid || (beforeAction && !developmentAction)
          ? prepareRankingOutsideSnapshot
          : prepareRanking).then(value => ({ value }), error => ({ error })) : null
    const getRanking = async () => {
      if (!rankingPromise) return null
      // Ranking can still be in flight while the read-only transaction holds its
      // snapshot. Stop waiting as soon as the adapter expires so Kysely rolls
      // that transaction back instead of retaining its connection for egress.
      const signal = input.signal
      const result = signal ? await new Promise<Awaited<typeof rankingPromise>>((resolve, reject) => {
        const onAbort = () => { signal.removeEventListener('abort', onAbort); reject(signal.reason) }
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
        rankingPromise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
      }) : await rankingPromise
      if ('error' in result) throw result.error
      input.signal?.throwIfAborted()
      return result.value
    }
    const deadline = querySearch && !recentChanges ? readAdapterDeadline(input.signal) : undefined
    const expiredBeforeRead = deadline === undefined ? undefined
      : new DOMException('Knowledge read deadline exceeded', 'TimeoutError')
    const counter = input.rankQuestion ? createDbStatementCounterScope('knowledge.rank_question') : null
    let stage = 'setup', stageStarted = performance.now(), stageStatements = 0
    const nextStage = (next: string) => {
      if (!counter) return
      const now = performance.now(), statements = counter.wireQueries()
      recordStepTiming(`knowledge.rank_question.${stage}_ms`, now - stageStarted)
      recordStepTiming(`knowledge.rank_question.${stage}_statements`, statements - stageStatements)
      stage = next; stageStarted = now; stageStatements = statements
    }
    const resolveSubject = async (
      trx: Transaction<Database>,
      getMailboxAccess = () => resolvePreparedObjectMailboxAccess(trx, { ...input, use: 'reading' }),
    ) => {
      // Own-user identity comes solely from the authenticated actor. No contact/participant fan-in.
      const ownSubject = aboutMe ? await trx.selectFrom('object_ref').select(['id'])
        .where('tenant_id', '=', input.tenantId).where('object_type', '=', 'user')
        .where('object_id', '=', input.userId).where('deleted_at', 'is', null)
        .where('no_ai_usage', '=', false).where('visibility_scope', 'in', ['tenant', 'scope'])
        .executeTakeFirst() : null
      const resolvedSubject = wikiRuntime ? await new wikiRuntime.KyselyObjectWikiSubjectResolver(trx).resolve({ ...input,
        objectType: input.objectType as ObjectWikiChatReadObjectType, objectId: input.objectId! }) : null
      const devSubject = devObjectType ? await developmentSubjectRefQuery(trx, input.tenantId, devObjectType)
        .select('id').where('source_external_id', '=', input.objectId!)
        .orderBy('created_at', 'desc').orderBy('id', 'desc').executeTakeFirst() : null
      const subject = devObjectType ? (devSubject && { object_ref_id: devSubject.id, display_name: input.objectId! }) : aboutMe
        ? ownSubject && { object_ref_id: ownSubject.id, display_name: 'Authenticated user' }
        : resolvedSubject
      if (!subject && !querySearch && !mailPerson) return null
      // The exact development inventory uses the above admitted development ObjectRef.
      const readableSubject = developmentInventory ? devSubject : subject ? await trx.selectFrom('object_ref').select('id')
        .where('tenant_id','=',input.tenantId).where('id','=',subject.object_ref_id)
        .where('deleted_at','is',null).where('no_ai_usage','=',false)
        .where('visibility_scope','in',['tenant','scope']).executeTakeFirst() : null
      if (!querySearch && !mailPerson && !readableSubject) return null
      const participantResolver=wikiRuntime ? new wikiRuntime.KyselyObjectWikiParticipantThreadResolver(trx) : null
      const access = await getMailboxAccess()
      const mailThreads = mailPerson ? await readKnowledgeMailThreads(trx, input, mailAddress) : null
      const participation = mailPerson ? {
        refs: mailThreads!.rows.flatMap(row => row.id && row.has_units ? [row.id] : []),
        excluded: [
          {reason:'participant_thread_without_units',ids:mailThreads!.rows.flatMap(row => row.id && !row.has_units ? [row.id] : [])},
          {reason:'participant_thread_unresolved',ids:mailThreads!.rows.flatMap(row => !row.id ? [row.thread_id] : [])},
        ],
      } : subjectUnits || querySearch ? { refs: [], excluded: [] } : await participantResolver!.resolveThreadRefs({
        tenantId: input.tenantId, subject: resolvedSubject!,
      })
      const originalSources = mailPerson || input.objectType === 'company' || input.objectType === 'contact'
        ? await this.readOriginalSourceCandidates(trx, input, participation)
        : { candidates: [], revision: 'not-requested' }
      const subjectIdentity=mailPerson ? {object_ref_id:'',addresses:new Set([mailAddress!])} : subject ? {object_ref_id:subject.object_ref_id,addresses:new Set(subjectUnits ? [] : await participantResolver!.resolveSubjectAddresses({
        tenantId:input.tenantId,subject:resolvedSubject!,
      }))} : null
      input.signal?.throwIfAborted()
      const subjectRefs = subject ? [subject.object_ref_id, ...participation.refs] : participation.refs
      const linkedUnitIds = new Set<string>()
      const actionRefs = new Map<string, DevelopmentActionTarget>()
      const actionLinks = new Map<string, DevelopmentActionTarget[]>()
      const identifierRefs = new Set<string>()
      const identifierLinks = new Set<string>()
      const resolvedIdentifierTokens = new Set<string>()
      if (identifiers && developmentQuestion) {
        const cards = [...new Set(developmentQuestion.tokens.filter(token => developmentCardToken.test(token)))]
        const basenameTokens = developmentQuestion.tokens.map(token => [token, developmentFileBasename(token)] as const)
          .filter(([token, basename]) => basename.includes('.') && !developmentCardToken.test(token))
        const basenames = [...new Set(basenameTokens.map(([, basename]) => basename))]
        if (cards.length) {
          const matches = await developmentSubjectRefQuery(trx, input.tenantId, 'dev_card')
            .select(['id', 'source_external_id']).where('source_external_id', 'in', cards).execute()
          for (const match of matches) {
            identifierRefs.add(match.id)
            if (match.source_external_id) resolvedIdentifierTokens.add(match.source_external_id)
          }
        }
        if (basenames.length) {
          const basename = sql<string>`regexp_replace(source_external_id, '^.*/', '')`
          const matches = await developmentSubjectRefQuery(trx, input.tenantId, 'dev_file')
            .select(['id', basename.as('basename')]).where('source_provider', '=', 'knowledge-door')
            .where(basename, 'in', basenames).execute()
          const matchedBasenames = new Set(matches.map(match => match.basename))
          for (const { id } of matches) identifierRefs.add(id)
          for (const [token, name] of basenameTokens) if (matchedBasenames.has(name)) resolvedIdentifierTokens.add(token)
        }
        for (const { unit_id } of await readKnowledgeLinkedUnits(trx, input.tenantId, [...identifierRefs], true)) {
          identifierLinks.add(unit_id)
        }
      }
      if (actionScope) {
        const { objectType, keys } = actionScope.files
        if (keys.length) {
          const files = await developmentSubjectRefQuery(trx, input.tenantId, objectType)
            .select(['id', 'source_external_id']).where('source_provider', '=', 'knowledge-door')
            .where('source_external_id', 'in', keys).execute()
          for (const file of files) {
            subjectRefs.push(file.id)
            actionRefs.set(file.id, { type: objectType, key: file.source_external_id! })
          }
        }
        for (const { id, ...target } of await readDevelopmentActionRefs(trx, input, actionScope.targets)) {
          subjectRefs.push(id)
          actionRefs.set(id, target)
        }
        for (const { unit_id, object_ref_id } of await readKnowledgeLinkedUnits(trx, input.tenantId, subjectRefs, true, actionPoint)) {
          linkedUnitIds.add(unit_id)
          const targets = actionLinks.get(unit_id) ?? []
          targets.push(actionRefs.get(object_ref_id)!)
          actionLinks.set(unit_id, targets)
        }
        for (const id of actionScope.atomicUnitIds) linkedUnitIds.add(id)
        for (const ref of developmentReplayRefs) {
          if (/^atomic_unit:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(ref)) {
            linkedUnitIds.add(ref.slice('atomic_unit:'.length))
          }
        }
      } else if (!querySearch && !recentChanges && !developmentInventory) {
        // Every subject read consumes the complete linked set, independent of the delivery window,
        // so one statement reads it. Ordinary lineage and source admission follow.
        for (const { unit_id } of await readKnowledgeLinkedUnits(trx, input.tenantId, subjectRefs)) linkedUnitIds.add(unit_id)
      }
      const query = epochRows || developmentAction ? '' : beforeAction
        ? developmentSentenceWords(classifyDevelopmentQuestion(input.question ?? '').tokens)
        : developmentQuestion?.route === 'sentence'
        ? developmentSentenceWords(developmentQuestion.tokens) : input.question?.trim() ?? ''
      // A literal development search answers only from direct, object, lane and
      // correction matches; the meaning routes still rank the complete admitted population.
      // A rule key's lane never contains '/'. Event ids keep the complete read.
      const lanes = [...new Set(developmentQuestion?.tokens.map(token => token.replace(/^lane:/u, ''))
        .filter(lane => lane && !lane.includes('/')) ?? [])]
      const developmentLiteral = identifiers && developmentQuestion && !developmentSimilar && !identifiers.eventOrder.size
        && requestedSourceState !== 'inactive' && !unitVersions && !issuedSearchNoticeIds && !recentChanges
        && !input.openWorkChatThreadId && input.section !== 'sources'
        ? { openTopic: developmentQuestion.openTopic, lanes, subjectRefs: [...identifierRefs], unitIds: [...identifierLinks] } : undefined
      // Subject reads retain words as ranking signals. Text searches select possible
      // output candidates before source admission, retaining encrypted and contextual rows.
      // Global search needs only the latest lifecycle row; its unique non-null sequence also
      // distinguishes legacy heads without transitions without a second transition scan.
      return { access, participation, originalSources, subjectIdentity, subjectRefs, linkedUnitIds, actionRefs, actionLinks,
        identifierRefs, identifierLinks, resolvedIdentifierTokens,
        candidateQuery: { input: developmentQuestion && input.rankQuestion ? { ...input, rankQuestion: undefined } : input,
          developmentPackage, questionProjection, aboutMe: subjectUnits, querySearch, mailPerson, subject, subjectRefs,
          linkedUnitIds: [...linkedUnitIds], query, changePosition, developmentScan, explicitIds: Boolean(exact), actionPoint,
          forceInactiveCensus: requestedSourceState === 'inactive',
          ...(developmentAction ? { developmentActionScoped: developmentAction.files.keys.length ? 'file' as const : 'linked' as const } : {}),
          ...(developmentLiteral ? { developmentLiteral } : {}),
          ...(issuedSearchNoticeIds ? { issuedSearchNoticeIds } : unitVersions ? { exactVersions: true as const } : {}) } }
    }

    const classifyRow = (row: KnowledgeCandidate) => {
      if (!row.development_subject_key || !row.development_subject_type || !row.development_subject_object_id) return
      return classifyDevelopment?.({ ref: `atomic_unit:${row.id}`, label: String(row.label_key),
        subjectType: row.development_subject_type, subjectKey: row.development_subject_key,
        subjectObjectId: row.development_subject_object_id, subjectRefId: row.subject_object_ref_id,
        qualifiers: row.topic_fields ? { fields: row.topic_fields } : row.qualifiers_json,
        value: row.topic_pin_header ? { value: row.topic_pin_header } : row.value_json,
        score: Number(row.lexical_score) || 0, observedAt: iso(row.observed_at) })
    }

    const rankTopicPrefix = async (trx: Transaction<Database>, rows: KnowledgeCandidate[], query: string) => {
      // A prefix only needs binding scores. A batch also orders all text hits,
      // but baseline rows are counted separately and never sorted by score.
      // Mirror the SQL subject join for the language dictionary, even when
      // an incomplete external key prevents delivery of that particular row.
      const eligible = rows.filter(row => row.development_subject_type)
      const targets = eligible.filter(row => {
        if (row.encrypted || row.value_ciphertext || row.qualifiers_ciphertext) return true
        if (!beforeAction || !developmentRoleMatches(row.topic_fields ?? developmentKnowledgeFields(row.qualifiers_json), beforeAction.role)) return false
        if (input.developmentBatch) return classifyRow(row)?.stage !== 'baseline'
        return !row.topic_prefix_match || classifyRow(row)?.stage === 'binding'
      })
      const ranks = new Map((await readDevelopmentBindingRanks(trx, input.tenantId, query,
        [...new Set(eligible.map(row => row.id))], [...new Set(targets.map(row => row.id))],
        targets.some(row => !row.topic_prefix_match)))
        .map(row => [row.id, row]))
      for (const row of targets) {
        const rank = ranks.get(row.id)
        if (!rank) throw new Error('KNOWLEDGE_BINDING_RANK_MISSING')
        Object.assign(row, rank)
      }
    }

    const prepareProjection = async (
      trx: Transaction<Database>, result: KnowledgeCandidates, developmentPrefixOnly = false, admitAllCandidates = false,
      sharedPredecessors?: Awaited<ReturnType<typeof readDirectPredecessors>>,
    ) => {
      const changesHasMore = Boolean(recentChanges && result.next !== null)
      const changeCounts = {
        ...(result.candidateCount === undefined ? {} : { candidate_count: result.candidateCount }),
        ...(result.excludedDevelopmentCount === undefined ? {} : { excluded_development_count: result.excludedDevelopmentCount }),
        ...(result.windowIds === undefined ? {} : { window_ids: result.windowIds }),
        ...(result.backdatedCount === undefined ? {} : { backdated_count: result.backdatedCount }),
        ...(result.skippedChanges === undefined ? {} : { skipped: result.skippedChanges }),
      }
      const developmentCandidates = new Map<string, KnowledgeCandidates['rows'][number]>()
      if (classifyDevelopment) {
        const issueCandidates: Array<[string, KnowledgeCandidates['rows'][number]]> = []
        const selectedIssues = new Set<string>()
        let encryptedIssueLink = false
        for (const row of result.rows) {
          if (!row.development_subject_key || !row.development_subject_type || !row.development_subject_object_id) continue
          const ref = `atomic_unit:${row.id}`
          const encrypted = Boolean(row.value_ciphertext || row.qualifiers_ciphertext)
          const fields = beforeAction ? row.topic_fields ?? developmentKnowledgeFields(row.qualifiers_json) : {}
          const kind = beforeAction ? developmentKnowledgeKind(String(row.label_key), fields) : undefined
          if (developmentAction) {
            developmentCandidates.set(ref, row)
            continue
          }
          if (beforeAction) {
            if (row.label_key === 'dev.issue') issueCandidates.push([ref, row])
            if (!kind && !row.qualifiers_ciphertext) continue
          }
          if (admitAllCandidates || developmentReplayRefs.has(ref) || encrypted ||
            (row.topic_prefix_match && beforeAction && developmentRoleMatches(fields, beforeAction.role)) || classifyRow(row)) {
            developmentCandidates.set(ref, row)
            if ((kind === 'attempt' || kind === 'issue') && typeof fields.issue_id === 'string') selectedIssues.add(fields.issue_id)
            encryptedIssueLink ||= Boolean(beforeAction && (row.label_key === 'dev.finding' || row.label_key === 'dev.issue') && row.qualifiers_ciphertext)
          }
        }
        // A linked issue can be resolved on another card and still governs the attempt.
        // Its state enters the selection only after the same subject and source admission.
        for (const [ref, row] of issueCandidates) {
          const issue = (row.topic_fields ?? developmentKnowledgeFields(row.qualifiers_json)).issue_id
          if (encryptedIssueLink || row.qualifiers_ciphertext || (typeof issue === 'string' && selectedIssues.has(issue))) {
            developmentCandidates.set(ref, row)
          }
        }
      }
      const rows = classifyDevelopment ? [...developmentCandidates.values()]
        : recentChanges && !unitVersions ? result.rows.slice(0, changeCount) : [...result.rows]
      // Broad candidate reads intentionally leave the derived-note predicate out.
      // Withhold those notes here, before resolution/context expansion can use them
      // to pull predecessors or correction links into the page.
      await excludeWithheldNotes(trx, input.tenantId, rows)
      const lastChange = changesHasMore ? rows.at(-1) : undefined
      const nextChange = lastChange ? { at: lastChange.change_cursor_at, id: String(lastChange.id) } : null
      const originalRowCount = rows.length
      const originalIds = new Set(rows.map(row => row.id))
      // A discarded notice is still in the population, so a context edge must not reopen it.
      for (const id of result.textPopulation?.discardedNoticeIds ?? []) originalIds.add(id)
      const supersededIds = new Set(rows.filter(row => row.lifecycle_state === 'superseded'
        || row.retirement_state === 'superseded').map(row => row.id))
      for (const id of result.textPopulation?.supersededNoticeIds ?? []) supersededIds.add(id)
      const now = Date.now()
      const currentIds = new Set(rows.filter(row => !row.is_retracted_notice && !supersededIds.has(row.id)
        && (row.exposure_state === 'active' || (devObject && !row.head_id && row.lifecycle_state === 'active'))
        && !['superseded', 'invalidated', 'expired', 'archived'].includes(row.lifecycle_state ?? '')
        && !['user_retract', 'user_forget', 'retracted'].includes(row.transition_type ?? '')
        && (!row.valid_from || new Date(row.valid_from).getTime() <= now)
        && (!row.valid_until || new Date(row.valid_until).getTime() > now)).map(row => row.id))
      const resolutionIds = unitVersions && !unitVersions.includeHistory && !issuedSearchNoticeIds
        ? [...new Set([...originalIds, ...supersededIds])] : [...supersededIds]
      const { resolutions, predecessors } = await timeStepAwait('knowledge.atomic.resolution_ms', async () => {
        const resolutions = await resolveCurrentUnits(trx, { tenantId: input.tenantId, unitIds: resolutionIds, includePath: true, actionPoint })
        const predecessors = sharedPredecessors
          ? new Map([...sharedPredecessors].filter(([id]) => currentIds.has(id)))
          : await readDirectPredecessors(trx, { tenantId: input.tenantId, unitIds: [...currentIds], actionPoint })
        return { resolutions, predecessors }
      })
      const endpointIds = new Set([...resolutions.values()].flatMap(resolution =>
        resolution.state === 'current' ? [resolution.current_unit_id]
          : resolution.state === 'contested' ? resolution.contested_unit_ids : []))
      const historyIds = new Set([...resolutions.values()].flatMap(resolution =>
        resolution.state === 'none' && supportedHistoryReasons.has(resolution.reason) ? resolution.path ?? [] : []))
      // Resolutions copy an endpoint's value and author into a notice before
      // the delivered page is known. A notice itself must never be decoded.
      if (directSentence) await attachCandidatePayloads(trx, rows.filter(row => row.payload_omitted
        && !row.is_retracted_notice && (endpointIds.has(row.id) || historyIds.has(row.id))))
      const chainContextIds = new Set([...endpointIds, ...historyIds, ...[...predecessors.values()].flat()])
      const contextOnly = new Set([...chainContextIds].filter(id => !originalIds.has(id)))
      if (contextOnly.size) {
        // Related units are admitted through the same pipeline, independent of the result's cursor.
        const related = await readKnowledgeCandidates(trx, {
          input: { tenantId: input.tenantId, userId: input.userId,
            ...(unitVersions ? { recentChanges: { unitRefs: [...contextOnly].map(id => `atomic_unit:${id}`) } } : {}) },
          aboutMe: !unitVersions, querySearch: false, mailPerson: false, subject: { object_ref_id: TENANT_WORKSPACE_KEY },
          subjectRefs: [], linkedUnitIds: [...contextOnly], query: '', changePosition: null,
          ...(unitVersions ? { exactVersions: true } : {}),
        })
        for (const row of related.rows) {
          if (!contextOnly.has(row.id)) continue
          if (historyIds.has(row.id) && !endpointIds.has(row.id)) {
            // Keep the candidate reader's notice boundary, including withdrawn destinations.
            if (row.lifecycle_state === 'superseded' && !['user_retract', 'user_forget', 'retracted'].includes(row.transition_type ?? ''))
              rows.push(row)
            continue
          }
          rows.push(endpointIds.has(row.id) ? row : { ...row, is_retracted_notice: true, retirement_state: 'superseded' })
        }
        await excludeWithheldNotes(trx, input.tenantId, rows, contextOnly)
      }
      return { rows, unitIds: new Set(rows.map(row => row.id)), resolutions, predecessors, currentIds,
        endpointIds, historyIds, chainContextIds, contextOnly, changesHasMore, changeCounts, nextChange, developmentCandidates, developmentPrefixOnly,
        textPopulation: result.textPopulation,
        developmentPopulationCount: result.developmentPopulationCount,
        examinedCount: result.textPopulation ? result.textPopulation.count + rows.length - originalRowCount
          : result.developmentPopulationCount ?? (classifyDevelopment ? result.rows.length : rows.length) }
    }

    // Bound to this prepareRead invocation, including a census extension within
    // the same transaction. No authorization is carried to another invocation.
    const pageDecisions = new Map<string, ReturnType<SemanticSourceAdmissionService['read']>>()
    let rules: ReturnType<ReturnType<typeof createKyselySemanticSourceAdmissionReadRepository>['readCurrentRules']> | undefined
    let developmentRankMs = 0
    let developmentPageBuildMs = 0
    type Origins = { origins: Awaited<ReturnType<OriginReader>>; guests: Map<string, string> }
    // A group of exact checks can pause at the one boundary between source
    // admission and origin annotation. Ordinary reads run straight through.
    const projectSteps = async function* (this: KnowledgeAtomicReadGateway,
      trx: Transaction<Database>,
      resolved: NonNullable<Awaited<ReturnType<typeof resolveSubject>>>,
      projection: Awaited<ReturnType<typeof prepareProjection>>,
      sharedLineage?: KnowledgeLineage & { sources?: ReturnType<typeof sourcePage>; references?: ExactReferencePage },
      versionChain?: Map<string, number>,
      readSharedCutoff?: () => Promise<Date | null>,
      includePartialTextMatches = false,
      topic = false,
      ranked?: RankedPage & { selectActions?: boolean; mandatory?: ReadonlyMap<string, number> },
      literalBasis?: DevelopmentLiteralBasisSink,
      literalPageRefs?: readonly string[],
      literalPageTextMatches?: ReadonlyMap<string, unknown>,
      literalPageAlsoRecordedAs?: ReadonlyMap<string, readonly { ref: string; observed_at: unknown }[]>,
      literalPageCurrentRefs?: ReadonlySet<string>,
    ): AsyncGenerator<Parameters<OriginReader>[2], {
      page: KnowledgeAtomicReadResult
      admittedIds: ReadonlySet<string>
      wordMatchScope?: {
        admittedIds: ReadonlySet<string>
        decryptedRows: readonly DecryptedKnowledgeSearchRow[]
        excludedWordMatches: boolean
      }
    }, Origins> {
      // An ordinal page has already consumed its predecessor. Apply the actual
      // character budget to this window, without seeking that ref a second time.
      const developmentPage = ranked && !developmentAction ? undefined : requestedDevelopmentPage
      const literalBasisMode = literalBasis !== undefined
      const literalPageMode = literalPageRefs !== undefined
      const { access, participation, originalSources, subjectIdentity, subjectRefs, linkedUnitIds, actionRefs, actionLinks,
        identifierRefs, identifierLinks, resolvedIdentifierTokens,
        candidateQuery: { query, subject } } = resolved
      const { rows, unitIds, resolutions, predecessors, currentIds, endpointIds, historyIds, chainContextIds, contextOnly,
        changesHasMore, changeCounts, nextChange, textPopulation, developmentPopulationCount, examinedCount,
        developmentCandidates, developmentPrefixOnly } = projection
      const uncountedStages = developmentPrefixOnly && !readUnrelated
        && (query || beforeAction?.objects.some(object => object.type !== 'card' && object.type !== 'file'))
        ? ['structure', 'text'] as const : undefined
      recordStepTiming('knowledge.atomic.head_count', rows.length)
      const admissionFailures = {
        incomplete_assertion: 0,
        unavailable_required_reference: 0,
        source_policy_or_lineage: 0,
        incomplete_conflict: 0,
      }
      if (examinedCount === 0 && developmentPage?.afterRef !== undefined && !developmentPrefixOnly)
        throw readCursorStaleError('after_ref', 'revision_changed')
      if (examinedCount === 0) {
        const developmentRanking = developmentSemantic ? await getRanking() : null
        return { admittedIds: new Set<string>(), page: {
          ...(developmentPrefixOnly && developmentPage && developmentPage.afterRef === undefined ? {
            developmentPage: { remaining: 0, ...(uncountedStages ? { nextRef: remainderCursor, uncounted_stages: uncountedStages } : {}) },
          } : {}),
          ...(input.category === 'dev' || devObject ? { embeddingCoverage:
            developmentPrefixOnly ? { status: 'unknown' as const, eligible: null, indexed: null, missing: null,
              reason: 'ADMITTED_POPULATION_CONTINUES_ON_NEXT_PAGE' }
              : { status: 'known' as const, eligible: 0, indexed: 0, missing: 0 } } : {}),
          records: [], revision: stableHash('atomic-direct-empty-v1', { subjectRefs, query, originalSources, mailAddress,
            textFilter: textSearch ? 'simple-all-tokens-v2' : null, sourceState: emptySourceState }),
          sourceState: emptySourceState,
          ...(textSearch && !developmentSemantic ? { textFilter: { text: query, directMatchCount: 0, linkedEvidenceCount: 0,
            contestedContextCount: 0, excludedCount: 0, unassessedCount: 0,
            preTextAdmissionFailuresByReason: admissionFailures, reason: 'NO_ADMITTED_TEXT_MATCH' as const } } : {}),
          examinedCount: 0, omittedCount: 0, participation: this.participation(participation),
          ...(developmentRanking ? {
            developmentSimilarCount: developmentRanking.semanticAvailable ? 0 : null,
            ranking: { semanticAvailable: developmentRanking.semanticAvailable, indexedCount: 0, eligibleCount: 0,
              limitations: developmentRanking.limitations },
          } : {}),
          ...(aboutMe ? { aboutMeExclusions: {
            inactiveSourceCount: 0, activeSourceCount: 0, lifecycleNoticeCount: 0, successorContextCount: 0,
          } } : {}),
          originalSourceCandidates: originalSources.candidates,
          ...(recentChanges ? { changesPage: { has_more: false, cursor: null, examined_count: 0, ...changeCounts } } : {}),
          ...(serverPage ? {server_checkpoint:null} : {}),
        } }
      }
      nextStage('sources_evidence')
      const narrowTextSearch = !literalPageMode && !ranked && textSearch && !classifyDevelopment && !developmentSemantic && input.section !== 'sources'
      const hasWordMatch = (row: KnowledgeCandidate) => row.lexical_word_match ?? (Number(row.lexical_score) > 0)
      const objectUnitIds = new Set(identifiers ? rows.filter(row => !row.is_retracted_notice
        && (identifierRefs.has(row.subject_object_ref_id) || identifierLinks.has(row.id))).map(row => row.id) : [])
      let candidateCorrections: Awaited<ReturnType<typeof readKnowledgeCorrectionLinks>>['rows'] | undefined
      let noticeEvidence: Awaited<ReturnType<typeof readKnowledgeNoticeEvidence>>['rows'] | undefined
      let excludedTextIds = new Set<string>()
      if (narrowTextSearch) {
        const possibleMatches = [...new Set(rows.filter(row => row.lexical_match === true || (openTopic && hasWordMatch(row))
          || row.encrypted || row.value_ciphertext || row.qualifiers_ciphertext).map(row => row.id))]
        const notices = rows.filter(row => row.is_retracted_notice)
        const matchingSubjects = new Set(rows.filter(row => hasWordMatch(row)
          || (textPopulation && !row.is_retracted_notice && (row.encrypted || row.value_ciphertext || row.qualifiers_ciphertext)))
          .map(row => row.subject_object_ref_id))
        const noticeIds: string[] = []
        const excludedNoticeIds = new Set<string>()
        for (const notice of notices) {
          if (input.category === 'dev' || hasWordMatch(notice) || matchingSubjects.has(notice.subject_object_ref_id)
            || notice.encrypted || notice.value_ciphertext || notice.qualifiers_ciphertext) noticeIds.push(notice.id)
          else excludedNoticeIds.add(notice.id)
        }
        // Partial word matches can make a lifecycle notice visible even if they fail the all-token filter.
        const outputIds = new Set([...possibleMatches, ...chainContextIds, ...noticeIds])
        for (const row of rows) {
          if (identifiers && !row.is_retracted_notice) {
            const fields = developmentKnowledgeFields(row.qualifiers_json)
            if (objectUnitIds.has(row.id) || identifiers.lane(fields) || identifiers.issueOrder(row.label_key, fields) !== Infinity) {
              outputIds.add(row.id)
            }
          }
          if (row.exposure_state === 'contested'
            || ((includePartialTextMatches || textPopulation?.hasNotices || notices.length) && hasWordMatch(row))) {
            outputIds.add(row.id)
          }
        }
        if (textPopulation) {
          excludedTextIds = new Set(rows.filter(row => row.has_live_source && !outputIds.has(row.id)
            && !excludedNoticeIds.has(row.id)).map(row => row.id))
        } else {
          excludedTextIds = await unitsWithLiveSource(trx, input,
            [...unitIds].filter(id => !outputIds.has(id) && !excludedNoticeIds.has(id)))
        }
        candidateCorrections = possibleMatches.length ? (await timeStepAwait('knowledge.atomic.candidate_corrections_ms', () =>
          readKnowledgeCorrectionLinks(trx, input, possibleMatches, textPopulation?.discardedNoticeIds.length
            ? new Set([...unitIds, ...textPopulation.discardedNoticeIds]) : unitIds))).rows : []
        noticeEvidence = noticeIds.length ? (await readKnowledgeNoticeEvidence(trx, input, noticeIds)).rows : []
        // Links nominate candidates for the same admission as direct hits, even if they have live sources.
        for (const link of candidateCorrections) {
          excludedTextIds.delete(link.evidence_id)
          excludedTextIds.delete(link.predecessor_id)
        }
        for (const link of noticeEvidence) excludedTextIds.delete(link.evidence_unit_id)
        for (const id of excludedNoticeIds) excludedTextIds.add(id)
      }
      const admissionRows = narrowTextSearch ? rows.filter(row => !excludedTextIds.has(row.id)) : rows
      if (narrowTextSearch) recordStepTiming('knowledge.atomic.text_candidates_count', admissionRows.length)
      // Source and actor admission always belong to this transaction, including warm topics.
      // Narrow text search carries notebook references even for notes outside its candidates.
      // Returned notes can also include resolution context added after candidate selection.
      const notebookRows = rows.filter(row => row.label_key === 'sara.chat_note')
      const notebookUnits = new Set(notebookRows.map(row => String(row.id)))
      const lineageIds = topic ? [...new Set(admissionRows.map(row => row.id))]
        : [...unitIds].filter(id => !excludedTextIds.has(id) || notebookUnits.has(id))
      // Sentence search ranks by assertion and authorized source identity. Subject
      // links are output details only here. Their RLS read stays in this snapshot
      // and covers the complete ranked selection before grouping and revision.
      const deferSentenceDetails = developmentTextPage && textSearch && !input.section && !sharedLineage
        && !classifyDevelopment && !ranked && !epochRows && !unitVersions && !literalBasisMode && !literalPageMode
        && !developmentPage && !questionProjection && !input.developmentChatPage
      const lineageBatch: KnowledgeLineage = sharedLineage ?? (lineageIds.length || !topic
        ? await readLineage(trx, input, lineageIds, querySearch, !deferSentenceDetails && !literalBasisMode && !developmentPage && !questionProjection, Boolean(exact) || actionPoint)
        : { aboutLinksByUnit: new Map(), lineage: [] })
      const { aboutLinksByUnit, lineage: candidateLineage } = lineageBatch
      const aboutLinks = (unitId: string) => aboutLinksByUnit.get(unitId) ?? []
      const subjectDetails = (links: ReturnType<typeof aboutLinks>) => links.some(link => link.role === 'about') ? {
        object_links: links.map(link => ({ object_ref_id: link.object_ref_id,
          role: link.role, origin: link.origin, created_at: iso(link.created_at) })),
        subject_resolved: true,
      } : {}
      const notebookRefs = [...new Set([...(textPopulation?.notebookRefs ?? []),
        ...notebookRows.flatMap(row => [row.subject_object_ref_id, row.primary_scope_object_ref_id]),
        ...candidateLineage.filter(row => notebookUnits.has(String(row.unit_id))).map(row => row.source_object_ref_id ?? row.evidence_object_ref_id)])]
      const lineage = narrowTextSearch ? candidateLineage.filter(row => !excludedTextIds.has(row.unit_id)) : candidateLineage

      const localIds = projectionReferenceIds(subjectRefs, admissionRows, lineage)
      const sharedReferences = sharedLineage?.references
      const ids = sharedReferences?.ids ?? localIds
      // Exact rechecks and global search both know their complete reference population.
      // Types select only the existing predicate's relevant arms. The references statement
      // still checks current authority and rejects a type changed since this selection.
      const referenceTypes = !sharedReferences?.rows && (!topic || ids.length) && (recentChanges?.unitRefs || recentChanges?.development || (querySearch && !recentChanges))
        ? await timeStepAwait('knowledge.atomic.reference_types_ms', () => trx.selectFrom('object_ref')
          .select('object_type').distinct().where('tenant_id', '=', input.tenantId)
          .where(sql<boolean>`id = ANY(${ids}::uuid[])`).execute())
        : undefined
      const knownObjectTypes = referenceTypes?.map(row => row.object_type)
      // The exact file reader also admits linked issues and their sources. Only omit
      // native joins when the complete type read contains development references alone.
      // The prepared predicate rechecks those types and connector access in this SELECT.
      const developmentRefsOnly = (developmentAction?.files.keys.length || developmentTextPage || recentChanges?.development) && knownObjectTypes?.every(
        type => isDevelopmentSubjectType(type) || type === 'dev_ledger_event')
      const preparedAccess = preparedObjectMailboxAccessPredicate({tenantId:'ref.tenant_id', objectType:'ref.object_type',
        objectId:'ref.object_id', objectRefId:'ref.id', sourceProvider:'ref.source_provider'},
        access, knownObjectTypes, { pointRead: true })
      const goneChat = sql`(ref.deleted_at IS NOT NULL OR chat.id IS NULL
        OR (ref.object_type = 'chat_message' AND (chat_message.id IS NULL OR chat_message.deleted_at IS NOT NULL)))`
      const goneMail = sql`(ref.deleted_at IS NOT NULL OR CASE ref.object_type
        WHEN 'email_message' THEN message.id IS NULL OR message.deleted
        WHEN 'email_thread' THEN thread.id IS NULL OR thread.deleted ELSE false END)`
      const storedMailbox = mailboxReadSourcePredicate({
        tenantId: 'ref.tenant_id', ownerUserId: 'ref.owner_user_id', sourceAccountId: 'ref.source_account_id',
      }, input.userId, false)
      const nativeMailbox = (alias: 'message' | 'thread') => mailboxReadSourcePredicate({
        tenantId: `${alias}.tenant_id`, ownerUserId: `${alias}.user_id`, sourceAccountId: `${alias}.source_account_id`,
      }, input.userId, false)
      // Only the measured subject read and two search shapes without
      // additional contact, calendar, mailbox or asset arms may reuse a plan.
      const measuredReferences = !questionProjection && !developmentRefsOnly && (
        (subjectUnits && !knownObjectTypes && !access.hasActiveMailbox) ||
        (querySearch && (knownObjectTypes?.length === 2 || knownObjectTypes?.length === 3) &&
          knownObjectTypes.every(type => type !== 'contact' && type !== 'calendar_event' && !isAssetPreparedObjectType(type) &&
            (!access.hasActiveMailbox || !isEmailDerivedPreparedObjectType(type))))
      )
      const referenceMarker = measuredReferences ? sql`/* named_plan:knowledge_references_v1 */ ` : sql``
      // Each reference and source lookup uses a unique key. Correlating those
      // one-row reads avoids scanning unrelated mail while retaining current checks.
      const references = sharedReferences?.rows ? { rows: sharedReferences.rows } : topic && !ids.length ? { rows: [] as Row[] }
        : await timeStepAwait('knowledge.atomic.references_ms', () => sql<Row>`${referenceMarker}SELECT ref.id, ref.object_type, ref.object_id,
          ref.source_provider, ref.work_capture_owner_id,
        ${developmentRefsOnly ? sql`
          ${developmentTextPage ? sql`ref.source_version, ref.source_hash, ref.visibility_scope, ref.deleted_at,
            ref.no_ai_usage, ref.owner_user_id, ref.source_account_id,
            ref.privacy_flags ->> 'ai_context_enabled' AS ai_context_enabled,` : sql``}
          false AS mail_native_missing, NULL AS mail_sent_at, NULL AS mail_subject,
          NULL AS chat_thread_id, NULL AS chat_title, NULL AS chat_created_at, NULL AS chat_visibility,
          false AS is_proactive, NULL AS chat_message_created_at
        FROM object_ref ref` : sql`
          ((ref.object_type = 'email_message' AND message.id IS NULL)
            OR (ref.object_type = 'email_thread' AND thread.id IS NULL)) AS mail_native_missing,
          message.sent_at AS mail_sent_at, coalesce(message.subject, thread.subject_canonical) AS mail_subject,
          chat.id AS chat_thread_id, chat.title AS chat_title, chat.created_at AS chat_created_at, chat.visibility AS chat_visibility,
          (chat.owner_user_id=${input.userId}::uuid AND NOT (${ordinaryChatThreadVisibility('chat')})) AS is_proactive,
          chat_message.created_at AS chat_message_created_at
        ${questionProjection ? sql`FROM object_ref ref` : sql`FROM unnest(${ids}::uuid[]) requested(id)
        CROSS JOIN LATERAL (
          SELECT stored_ref.* FROM object_ref stored_ref
          WHERE stored_ref.tenant_id = ${input.tenantId}::uuid AND stored_ref.id = requested.id
          LIMIT 1
        ) ref`}
        LEFT JOIN LATERAL (
          SELECT message.id, message.tenant_id, message.user_id, message.source_account_id, message.sent_at, message.subject,
            ${deletedMailMessage} AS deleted
          FROM email_message message
          WHERE ref.object_type = 'email_message' AND message.tenant_id = ref.tenant_id
            AND message.id = ref.object_id
          LIMIT 1
        ) message ON true
        LEFT JOIN LATERAL (
          SELECT thread.id, thread.tenant_id, thread.user_id, thread.source_account_id, thread.subject_canonical,
            ${deletedMailThread} AS deleted
          FROM email_thread thread
          WHERE ref.object_type = 'email_thread' AND thread.tenant_id = ref.tenant_id
            AND thread.id = ref.object_id
          LIMIT 1
        ) thread ON true
        LEFT JOIN LATERAL (
          SELECT m.id, m.thread_id, m.created_at, m.ai_context_enabled, m.superseded_by_message_id, m.deleted_at
          FROM chat_messages m
          WHERE m.id = ref.object_id AND ref.object_type = 'chat_message'
          LIMIT 1
        ) chat_message ON true
        LEFT JOIN LATERAL (
          SELECT t.id, t.tenant_id, t.assigned_agent_id, t.owner_user_id, t.visibility, t.title, t.created_at
          FROM chat_threads t
          WHERE t.tenant_id = ref.tenant_id AND ref.object_type IN ('chat_thread', 'chat_message')
            AND t.id = CASE ref.object_type
              WHEN 'chat_thread' THEN ref.object_id
              WHEN 'chat_message' THEN chat_message.thread_id
            END
          LIMIT 1
        ) chat ON true`}
        WHERE ref.tenant_id = ${input.tenantId}::uuid AND ref.id = ANY(${ids}::uuid[])
          AND ref.no_ai_usage = false AND ref.visibility_scope IN ('tenant', 'scope')
          ${developmentRefsOnly ? sql`AND ref.deleted_at IS NULL AND ${preparedAccess}` : sql`
          AND (ref.deleted_at IS NULL OR (ref.work_capture_owner_id IS NULL
            AND ref.object_type IN ('chat_message', 'chat_thread', 'email_message', 'email_thread')))
          AND CASE WHEN ref.object_type IN ('chat_message', 'chat_thread') AND ${goneChat} THEN
            ref.work_capture_owner_id IS NULL
            AND CASE WHEN chat.id IS NULL THEN ref.owner_user_id ELSE chat.owner_user_id END = ${input.userId}::uuid
            AND CASE WHEN ref.object_type = 'chat_message' AND chat_message.id IS NOT NULL
              THEN chat_message.ai_context_enabled AND chat_message.superseded_by_message_id IS NULL
              ELSE ref.ai_context_enabled IS DISTINCT FROM false END
            ELSE true END
          AND ${subjectUnits || querySearch ? sql`CASE ref.object_type
            WHEN 'user' THEN ref.object_id = ${input.userId}::uuid
            ${querySearch ? sql`WHEN 'chat_thread' THEN ${goneChat} OR chat.owner_user_id = ${input.userId}::uuid AND (chat.visibility = 'private' OR ref.id = ANY(${notebookRefs}::uuid[]))` : sql``}
            WHEN 'chat_message' THEN ${goneChat} OR chat.owner_user_id = ${input.userId}::uuid
              AND (chat.visibility = 'private' OR ref.id = ANY(${notebookRefs}::uuid[])) AND chat_message.ai_context_enabled = true
              AND chat_message.superseded_by_message_id IS NULL
            ELSE true END` : sql`true`}
          AND CASE ref.object_type
            WHEN 'asset' THEN EXISTS(SELECT 1 FROM assets live_asset
              WHERE live_asset.tenant_id=ref.tenant_id AND live_asset.id=ref.object_id
                AND live_asset.deleted_at IS NULL AND live_asset.status<>'deleted' AND live_asset.no_ai_usage=false)
            WHEN 'asset_version' THEN EXISTS(SELECT 1 FROM asset_versions live_version
              JOIN assets live_asset ON live_asset.id=live_version.asset_id AND live_asset.tenant_id=ref.tenant_id
              WHERE live_version.id=ref.object_id AND live_version.deleted_at IS NULL
                AND live_asset.deleted_at IS NULL AND live_asset.status<>'deleted' AND live_asset.no_ai_usage=false)
            ELSE true END
          AND CASE WHEN ref.object_type IN ('email_message', 'email_thread') AND ${goneMail} THEN
            ${knownObjectTypes ? sql`ref.object_type = ANY(${knownObjectTypes}::text[]) AND` : sql``}
            ref.work_capture_owner_id IS NULL AND ref.ai_context_enabled IS DISTINCT FROM false AND
            ${connectorSourceObjectVisibilityPredicate({objectRefIdColumn:'ref.id',
              sourceProviderColumn:'ref.source_provider', ownerUserId:access.mailboxOwnerUserId})}
            AND CASE ref.object_type
              WHEN 'email_message' THEN CASE WHEN message.id IS NULL THEN ${storedMailbox} ELSE ${nativeMailbox('message')} END
              WHEN 'email_thread' THEN CASE WHEN thread.id IS NULL THEN ${storedMailbox} ELSE ${nativeMailbox('thread')} END
              ELSE false END
            ELSE ${preparedAccess}
            END`}
      `.execute(trx))
      nextStage('admission_projection')
      if (sharedReferences) sharedReferences.rows = references.rows
      const local = sharedReferences ? new Set(localIds) : undefined
      const localRows = local ? references.rows.filter(row => local.has(String(row.id))) : references.rows
      const refs = new Map(localRows.map(row => [String(row.id), row]))
      // Request-local memoization only. Each new read rechecks source admission and grants.
      const repository = sharedLineage?.sources?.repository ?? sourcePage(trx, input.tenantId, lineage, [...refs.keys()]).repository
      const decisions = sharedLineage?.sources?.decisions ?? pageDecisions
      const policies = new Map<string, ReturnType<SemanticSourceAdmissionService['read']> | SemanticSourceAdmissionReadResult>()
      // Sentence search admits all development heads. Resolve plain object
      // policies once per snapshot instead of awaiting every lineage edge.
      const objectPolicies = developmentTextPage && developmentRefsOnly
        ? await timeStepAwait('knowledge.atomic.object_policies_ms', async () =>
          objectReferenceDecisions(references.rows as AdmissionObjectRow[]))
        : undefined
      const admission = new SemanticSourceAdmissionService({ ...repository,
        readCurrentRules: args => rules ??= repository.readCurrentRules(args),
      }, { ignoreHistoryWindow: true })
      let evaluatorMs = 0, evaluatorStatements = 0
      const admitted = (id: string, snapshot: Readonly<Record<string, unknown>> | undefined) => {
        // Current mail rules may need the individual lineage's saved mail date or sender.
        const key = snapshot ? JSON.stringify([id, snapshot.mail, Object.hasOwn(snapshot, 'chat_program'), snapshot.chat_program]) : id
        let policy = decisions.get(key)
        if (!policy) {
          const started = performance.now(), before = counter?.wireQueries() ?? 0
          const read = admission.read({tenantId:input.tenantId,objectRefId:id,userId:input.userId,policySnapshot:snapshot})
          policy = counter ? read.finally(() => {
              evaluatorMs += performance.now() - started
              evaluatorStatements += counter.wireQueries() - before
              recordStepTiming('knowledge.rank_question.evaluator_ms', evaluatorMs)
              recordStepTiming('knowledge.rank_question.evaluator_statements', evaluatorStatements)
          }) : read
          decisions.set(key, policy)
        }
        policies.set(key, policy)
        return policy
      }
      const byUnit = new Map<string, Row[]>()
      for (const source of lineage) {
        const entries = byUnit.get(String(source.unit_id)) ?? []
        entries.push(source); byUnit.set(String(source.unit_id), entries)
      }
      const records: Array<Record<string, unknown>> = []
      // The chat in front of the caller is named, without a path that reads it again.
      const here = chatInContext()
      const changeSourceNavigation = (ref: Row) => here && ref.chat_thread_id === here ? { domain:'chat', current_chat: true }
        : ['chat_message','chat_thread'].includes(ref.object_type)
        ? { domain:'chat',read_mode:'transcript',record_ref:`chat_thread:${ref.chat_thread_id}`,
          title:ref.is_proactive === true ? 'Proactive' : ref.chat_title ?? null,
          ...(ref.is_proactive === true ? {href:'/settings/sara/proactive'} : {}) }
        : ref.object_type === 'email_message'
          ? { domain:'email',read_mode:'detail',record_ref:`email_message:${ref.object_id}`,subject:ref.mail_subject ?? null }
          : ref.object_type === 'email_thread'
            ? { domain:'email',read_mode:'thread',thread_ref:`email_thread:${ref.object_id}`,subject:ref.mail_subject ?? null }
            : {}
      let excludedChatNoteCount = 0
      const decryptedSearchRows: DecryptedKnowledgeSearchRow[] = []
      let protectedCodec: AtomicUnitPayloadRowCodec | undefined
      const plainCodec = new AtomicUnitPayloadRowCodec()
      type SourceOrigins = Map<Row, NonNullable<SemanticSourceAdmissionReadResult['origin']> & { provider: string | null }>
      const candidateFailure = (row: KnowledgeCandidate, linked: Row[], originalSubject?: Row): AdmissionFailure | undefined => {
        input.signal?.throwIfAborted()
        if (unitVersions?.questionPackage && !developmentPackage && String(row.label_key).startsWith('dev.'))
          return 'source_policy_or_lineage'
        if (input.memoryReceiver === 'planner') {
          const scope = refs.get(String(row.primary_scope_object_ref_id))
          if (scope?.object_type !== 'chat_thread' || scope.object_id !== input.memoryThreadId) return 'source_policy_or_lineage'
        }
        // Additional object links do not turn another actor's personal knowledge into
        // contact/company knowledge readable by this actor.
        if ((unitVersions || linkedUnitIds.has(row.id) || chainContextIds.has(row.id)) && originalSubject?.object_type === 'user' &&
            originalSubject.object_id !== input.userId) {
          return 'source_policy_or_lineage'
        }
        if (!subjectUnits && !recentChanges && !row.is_retracted_notice && !row.assessment) {
          return 'incomplete_assertion'
        }
        if (!originalSubject || !refs.has(String(row.primary_scope_object_ref_id))
          || (row.value_object_ref_id && !refs.has(String(row.value_object_ref_id)))) {
          return 'unavailable_required_reference'
        }
        if (!linked.some(source => source.kind === 'source')) {
          return 'source_policy_or_lineage'
        }
      }
      // A text-match annotation copies the record but keeps its source array.
      // Key by that array so even two heads of one unit retain distinct details.
      const pendingDetails = deferSentenceDetails && developmentRefsOnly && !textPopulation
        ? new WeakMap<Row[], () => Row>() : undefined
      const projectRow = (row: KnowledgeCandidate, linked: Row[], originalSubject: Row, origins: SourceOrigins,
        summary: ReturnType<typeof atomicUnitSourceState>): AdmissionFailure | undefined => {
        if (summary.sourceState === 'withheld') {
          return 'source_policy_or_lineage'
        }
        if (unitVersions && summary.sourceState !== 'active') return
        const sourceFields = { source_state: summary.sourceState, sources_available: summary.sourcesAvailable,
          sources_total: summary.sourcesTotal,
          ...(summary.sourceState === 'inactive' ? { limitations: ['SOURCE_NO_LONGER_AVAILABLE'] } : {}) }
        // All lineage participates in admission. The before-action row only carries its first source.
        const outputSources = questionProjection ? [] : requestedDevelopmentPage ? linked.slice(0, 1) : linked
        const unavailableSource = (source: Row, ref: Row) => {
          const origin = origins.get(source)
          if (!origin) return null
          return { source_ref: `${ref.object_type}:${ref.object_id}`, source_state: 'no_longer_available',
            ...(beforeAction ? { source_version: source.source_version } : {}),
            role: source.source_role ?? source.consumption_role ?? source.evidence_role,
            observed_at: iso(source.observed_at), source_origin: { object_type: ref.object_type,
              occurred_at: ref.object_type.startsWith('chat_') ? iso(source.observed_at) : iso(origin.occurredAt),
              from: origin.sender, provider: origin.provider } }
        }
        // Open-mail bundles must use current sources rather than another chat's prior answer.
        // Retain the note in ordinary knowledge reads; apply this typed scope before payload
        // decryption, semantic ranking and adapter pagination, after current source admission.
        if (input.openWorkChatThreadId && row.label_key === 'sara.chat_note' &&
            (originalSubject?.object_type !== 'chat_thread' || originalSubject.object_id !== input.openWorkChatThreadId)) {
          excludedChatNoteCount++; return
        }
        const retracted = ['user_retract', 'user_forget', 'retracted'].includes(row.transition_type ?? '')
        const retirementState = row.retirement_state ?? row.lifecycle_state
        const devRetirement = (retirementState === 'superseded' || retirementState === 'expired') &&
          row.label_key?.startsWith('dev.')
          ? { retired_at: iso(row.retired_at ?? row.lifecycle_at),
              retired_recorded_at: iso(row.retired_recorded_at ?? row.lifecycle_recorded_at) }
          : null
        if (row.is_retracted_notice || (devObject && retracted)) {
          // Retirement is permission to disclose a lifecycle notice, not the retired payload.
          // In particular, neither decryptPayload nor source quote projection runs here.
          if (literalBasisMode) {
            records.push({ ref: `atomic_unit:${row.id}`, section: 'history', label_key: row.label_key,
              subject_ref: `${originalSubject!.object_type}:${originalSubject!.object_id}`,
              status: row.retirement_state === 'superseded' ? 'superseded' : 'retracted', lifecycle_notice: true, ...sourceFields,
              observed_at: iso(row.observed_at),
              superseding_unit_ref: row.superseding_unit_id ? `atomic_unit:${row.superseding_unit_id}` : null })
            return
          }
          records.push({ ref: `atomic_unit:${row.id}`, section: 'history', label_key: row.label_key,
            subject_ref: `${originalSubject!.object_type}:${originalSubject!.object_id}`,
            status: row.retirement_state === 'superseded' ? 'superseded' : 'retracted', lifecycle_notice: true, ...sourceFields,
            ...(beforeAction ? { lifecycle_state: row.retirement_state, valid_from: iso(row.valid_from), valid_until: iso(row.valid_until) } : {}),
            applicability: row.retirement_state === 'superseded'
              ? 'Nicht mehr gültig; durch eine Korrektur ersetzt. Nur Verlauf, keine aktuelle Regel oder Antwortanweisung.'
              : 'Nicht mehr gültig. Nur Verlauf; nicht als aktuelle Regel oder Antwortanweisung anwenden.',
            observed_at: iso(row.observed_at),
            ...(devRetirement ?? { retired_at: iso(devObject ? row.lifecycle_at : row.retired_at) }),
            superseding_unit_ref: row.superseding_unit_id ? `atomic_unit:${row.superseding_unit_id}` : null,
            sources: outputSources.map(source => { const ref = refs.get(String(source.source_object_ref_id ?? source.evidence_object_ref_id))!
              return unavailableSource(source, ref) ?? { source_ref: `${ref.object_type}:${ref.object_id}`, source_state: 'available', role: source.kind,
                source_version: source.source_version, ...changeSourceNavigation(ref) } }),
          })
          return
        }
        // Explicit history can show a formerly valid version after source admission. Changes
        // and search retain notices, and neither path opens retracted payloads.
        const historicalVersion = versionChain?.has(row.id) && row.lifecycle_state === 'superseded'
        const activeVersion = unitVersions && row.lifecycle_state === 'active'
          && (endpointIds.has(row.id) || String(row.label_key).startsWith('dev.') && !row.head_id)
        // Active development occurrences can be readable without a mutable head.
        const activeDevelopmentChange = recentChanges?.development && row.lifecycle_state === 'active' &&
          String(row.label_key).startsWith('dev.') && !row.head_id
        const versionReadable = historicalVersion || activeVersion || activeDevelopmentChange
        if (recentChanges && (!row.assessment || retracted || (!versionReadable &&
            (!['active','contested'].includes(row.exposure_state ?? '') ||
              ['superseded','invalidated','expired','archived','retracted'].includes(row.lifecycle_state ?? ''))))) {
          // A lifecycle notice is not permission to decrypt and disclose a retired value.
          records.push({ ref:`atomic_unit:${row.id}`, section:'recent_changes', label_key:row.label_key, lifecycle_notice:true, ...sourceFields,
            subject_ref:`${refs.get(String(row.subject_object_ref_id))!.object_type}:${refs.get(String(row.subject_object_ref_id))!.object_id}`,
            recorded_at: row.change_cursor_at, observed_at:iso(row.observed_at), ...devRetirement,
            ...(recentChanges.exclusiveEnd ? { valid_from: iso(row.valid_from), valid_until: iso(row.valid_until) } : {}),
            status:['user_retract','user_forget','retracted'].includes(row.transition_type ?? '') ? 'retracted' : row.lifecycle_state ?? 'unknown',
            superseding_unit_ref:row.superseding_unit_id ? `atomic_unit:${row.superseding_unit_id}` : null,
            support_state:row.assessment?.support_state ?? 'unknown', confirmation_state:row.assessment?.confirmation_state ?? 'unreviewed',
            sources: linked.map(source => { const ref=refs.get(String(source.source_object_ref_id ?? source.evidence_object_ref_id))!;
              return unavailableSource(source, ref) ?? {source_ref:`${ref.object_type}:${ref.object_id}`,source_state:'available',role:source.consumption_role ?? source.evidence_role,
                observed_at:iso(source.observed_at), ...changeSourceNavigation(ref)} }),
          })
          return
        }
        if (literalBasisMode) {
          // DB-PERF SLICE A: the standalone basis carries no delivered payload or
          // lineage output. Encrypted rows still decrypt to re-evaluate their stored
          // match like the full projection; plain rows touch only the compact
          // qualifier fields and value string the identifier ranker needs, never
          // the full payload. Page-first (grouping) attaches the full payload for
          // the snapshot so duplicate grouping and annotations match the old path.
          const basisRow = row as KnowledgeCandidate & {
            __basis_qualifier_fields?: Record<string, unknown> | null; __basis_value_text?: string | null
          }
          let basisQualifiers: unknown = { fields: basisRow.__basis_qualifier_fields ?? {} }
          let basisValue: unknown = { value: basisRow.__basis_value_text ?? '' }
          if (literalBasis?.grouping) {
            const codec = row.value_ciphertext || row.qualifiers_ciphertext
              ? protectedCodec ??= new AtomicUnitPayloadRowCodec(new AtomicUnitPayloadCipherAdapter()) : plainCodec
            const payload = codec.decodePayload({tenantId:input.tenantId,workspaceKey:TENANT_WORKSPACE_KEY,
              recordId:String(row.id),recordKind:'unit',schemaVersion:String(row.schema_version),
              qualifierSchemaVersion:String(row.qualifier_schema_version),valueType:String(row.value_type),
              sensitivity:String(row.sensitivity),hasObjectReference:Boolean(row.value_object_ref_id),row})
            basisQualifiers = payload.qualifiers
            basisValue = payload.value
            if ((query || topic) && (row.value_ciphertext || row.qualifiers_ciphertext)) decryptedSearchRows.push({
              id: String(row.id), label_key: String(row.label_key), value_json: payload.value ?? null,
              qualifiers_json: payload.qualifiers,
            })
          } else if (row.value_ciphertext || row.qualifiers_ciphertext) {
            const codec = protectedCodec ??= new AtomicUnitPayloadRowCodec(new AtomicUnitPayloadCipherAdapter())
            const payload = codec.decodePayload({tenantId:input.tenantId,workspaceKey:TENANT_WORKSPACE_KEY,
              recordId:String(row.id),recordKind:'unit',schemaVersion:String(row.schema_version),
              qualifierSchemaVersion:String(row.qualifier_schema_version),valueType:String(row.value_type),
              sensitivity:String(row.sensitivity),hasObjectReference:Boolean(row.value_object_ref_id),row})
            basisQualifiers = payload.qualifiers
            basisValue = payload.value
            if (query || topic) decryptedSearchRows.push({
              id: String(row.id), label_key: String(row.label_key), value_json: payload.value ?? null,
              qualifiers_json: payload.qualifiers,
            })
          }
          const section = sectionForUnit(String(row.unit_type), String(row.label_key))
          records.push({ ref: `atomic_unit:${row.id}`, section: input.section === 'recent_changes' ? 'recent_changes' : section,
            unit_type: row.unit_type, label_key: row.label_key,
            subject_ref: `${refs.get(String(row.subject_object_ref_id))!.object_type}:${refs.get(String(row.subject_object_ref_id))!.object_id}`,
            value: basisValue, qualifiers: basisQualifiers,
            observed_at: iso(row.observed_at), valid_from: iso(row.valid_from), valid_until: iso(row.valid_until),
            authority_class: row.assessment?.resolved_authority_class ?? 'unknown',
            support_state: row.assessment?.support_state ?? 'unknown',
            confirmation_state: row.assessment?.confirmation_state ?? 'unreviewed',
            ...(input.category === 'dev' && querySearch ? { status: 'active', lifecycle_state: 'active', superseding_unit_ref: null } : {}),
            ...(row.exposure_state === 'contested' ? { contested: true, contradiction_group_id: row.contradiction_group_id } : {}),
            ...sourceFields, sources: [],
          })
          return
        }
        const codec = row.value_ciphertext || row.qualifiers_ciphertext
          ? protectedCodec ??= new AtomicUnitPayloadRowCodec(new AtomicUnitPayloadCipherAdapter()) : plainCodec
        // Rank-only rows carry no payload; the delivered page gets it afterwards.
        const payload = row.payload_omitted ? { value: row.topic_pin_header ? { value: row.topic_pin_header } : undefined,
          qualifiers: row.topic_fields ? { fields: row.topic_fields } : {} } : codec.decodePayload({tenantId:input.tenantId,workspaceKey:TENANT_WORKSPACE_KEY,
          recordId:String(row.id),recordKind:'unit',schemaVersion:String(row.schema_version),
          qualifierSchemaVersion:String(row.qualifier_schema_version),valueType:String(row.value_type),
          sensitivity:String(row.sensitivity),hasObjectReference:Boolean(row.value_object_ref_id),row})
        if ((questionProjection || unitVersions?.questionPackage) && String(row.label_key).startsWith('dev.')) {
          const fields = developmentKnowledgeFields(payload.qualifiers)
          if (fields.withdrawn === true || !developmentRoleMatches(fields, input.memoryReceiver === 'planner' ? 'planner' : 'sara'))
            return 'source_policy_or_lineage'
        }
        if (!questionProjection && (query || topic) && (row.value_ciphertext || row.qualifiers_ciphertext) && (!developmentPrefixOnly ||
          (['dev.rule', 'dev.decision'].includes(String(row.label_key)) && developmentKnowledgeFields(payload.qualifiers).author_kind === 'owner'))) decryptedSearchRows.push({
          id: String(row.id), label_key: String(row.label_key), value_json: payload.value ?? null,
          qualifiers_json: payload.qualifiers,
        })
        const section=!querySearch && !devObject && isWikiThirdPartyUnit({label_key:String(row.label_key),
          about_subject:readWikiAboutSubject(payload.qualifiers, aboutLinks(String(row.id)).map(link => link.object_ref_id!))},subjectIdentity!)
          ?'environment':sectionForUnit(String(row.unit_type),String(row.label_key))
        const projectSources = () => outputSources.map(source => {
          const ref = refs.get(String(source.source_object_ref_id ?? source.evidence_object_ref_id))!
          const gone = unavailableSource(source, ref)
          if (gone) return gone
          const locatorCodec = source.locator_ciphertext
            ? protectedCodec ??= new AtomicUnitPayloadRowCodec(new AtomicUnitPayloadCipherAdapter()) : plainCodec
          return { source_state: 'available', ...(recentChanges && source.kind === 'evidence' ? { provenance: source.policy_snapshot_json?.provenance ?? null } : {}), source_ref:`${ref.object_type}:${ref.object_id}`, role:source.source_role ?? source.evidence_role,
            ...(beforeAction ? { source_version: source.source_version } : {}),
            ...(recentChanges ? { role:source.consumption_role ?? source.evidence_role, ...changeSourceNavigation(ref) } : {}),
            observed_at:iso(source.observed_at),
            ...(source.kind === 'evidence' ? {quote:here && ref.chat_thread_id === here ? null : source.quote_text ?? null,locator:locatorCodec.decodeEvidenceLocator({
              tenantId:input.tenantId,workspaceKey:TENANT_WORKSPACE_KEY,recordId:String(source.id),
              recordKind:'unit_evidence',schemaVersion:String(row.schema_version),sensitivity:String(source.sensitivity),row:source,
            })}:{}),
            ...(querySearch && row.label_key === 'sara.chat_note' ? {
              domain:'chat', read_mode:'transcript', answer_contract:'research',
              record_ref:`chat_thread:${refs.get(String(row.subject_object_ref_id))!.object_id}`,
              title:refs.get(String(row.subject_object_ref_id))!.is_proactive === true ? 'Proactive'
                : refs.get(String(row.subject_object_ref_id))!.chat_title ?? null,
              ...(refs.get(String(row.subject_object_ref_id))!.is_proactive === true ? {href:'/settings/sara/proactive'} : {}),
            } : querySearch && here && ref.chat_thread_id === here ? { domain:'chat', current_chat: true,
              occurred_at:iso(ref.chat_message_created_at ?? ref.chat_created_at),
            } : querySearch && ['chat_message','chat_thread'].includes(ref.object_type) ? {
              domain:'chat', read_mode:'transcript', answer_contract:'research', record_ref:`chat_thread:${ref.chat_thread_id}`,
              title:ref.is_proactive === true ? 'Proactive' : ref.chat_title ?? null,
              ...(ref.is_proactive === true ? {href:'/settings/sara/proactive'} : {}),
              occurred_at:iso(ref.chat_message_created_at ?? ref.chat_created_at),
            } : {}),
            ...(['email_message','email_thread'].includes(ref.object_type) ? {
              domain:'email',
              ...(ref.object_type === 'email_message'
                ? {read_mode:'detail',record_ref:`email_message:${ref.object_id}`}
                : {thread_ref:`email_thread:${ref.object_id}`,
                  ...(mailPerson ? {read_mode:'list',answer_contract:'fact',participants:[{email:mailAddress}]}
                    : input.objectType==='contact'?{read_mode:'list',answer_contract:'fact',
                    participants:[{name:subject!.display_name}]}:{participant_selector_required:true})}),
              sent_at:iso(ref.mail_sent_at), subject:ref.mail_subject ?? null,
            } : {}),
          }
        })
        // Keep locator validation and decryption on every admitted assertion.
        // Plain source addresses need presentation fields only for ranked rows.
        const sourceRecords = pendingDetails && !origins.size && !linked.some(source => source.kind === 'evidence')
          ? undefined : projectSources()
        const details = () => ({ ...(row.label_key === 'sara.chat_note' ? { kind: 'chat_note', author: 'sara', instruction_authority: false,
          evidence_label: `Earlier SARA answer from ${iso(row.observed_at) ?? 'an unknown date'}, not evidence. Verify against current sources; current sources take precedence.`,
          notebook_thread_ref: `chat_thread:${refs.get(String(row.subject_object_ref_id))!.object_id}` } : {}),ref:`atomic_unit:${row.id}`,section:input.section==='recent_changes'?'recent_changes':section,unit_type:row.unit_type,label_key:row.label_key,
          subject_ref:`${refs.get(String(row.subject_object_ref_id))!.object_type}:${refs.get(String(row.subject_object_ref_id))!.object_id}`,
          value:row.value_object_ref_id ? {type:'object_ref',ref:`${refs.get(String(row.value_object_ref_id))!.object_type}:${refs.get(String(row.value_object_ref_id))!.object_id}`} : payload.value,
          qualifiers:payload.qualifiers,
          ...(questionProjection || unitVersions?.questionPackage ? {
            question_version: [row.head_id, row.head_version, iso(row.valid_from), iso(row.valid_until),
              linked.filter(source => source.kind === 'source').map(source =>
                [source.source_object_ref_id, source.source_version, source.source_hash && hex(source.source_hash)]).sort()],
          } : {}),
          ...subjectDetails(aboutLinks(String(row.id))),
          observed_at:iso(row.observed_at),valid_from:iso(row.valid_from),valid_until:iso(row.valid_until),
          authority_class:row.assessment?.resolved_authority_class ?? 'unknown',
          support_state:row.assessment?.support_state ?? 'unknown',confirmation_state:row.assessment?.confirmation_state ?? 'unreviewed',
          ...(input.category === 'dev' && querySearch ? { status: 'active', lifecycle_state: 'active', superseding_unit_ref: null } : {}),
          ...(recentChanges ? { recorded_at:row.change_cursor_at, status:row.lifecycle_state ?? 'active',
            superseding_unit_ref:row.superseding_unit_id ? `atomic_unit:${row.superseding_unit_id}` : null } : {}),
          ...devRetirement,
          ...(versionChain ? { lifecycle_at: iso(row.lifecycle_at), lifecycle_recorded_at: iso(row.lifecycle_recorded_at),
            lifecycle_transition_type: row.transition_type ?? null, lifecycle_reason: row.reason_code ?? null } : {}),
          ...(subjectUnits ? { assessment_available: Boolean(row.assessment), lifecycle_state: row.lifecycle_state ?? 'unknown',
            lifecycle_at: iso(row.lifecycle_at), lifecycle_recorded_at: iso(row.lifecycle_recorded_at),
            lifecycle_transition_type: row.transition_type ?? null, lifecycle_reason: row.reason_code ?? null,
            status: ['user_retract', 'user_forget', 'retracted'].includes(row.transition_type ?? '') ? 'retracted' : !row.assessment ? 'unknown' : row.lifecycle_state === 'active' && (row.exposure_state === 'active' || (devObject && row.head_id == null))
              ? (row.valid_until && Date.parse(String(row.valid_until)) <= Date.now() ? 'expired'
                : row.valid_from && Date.parse(String(row.valid_from)) > Date.now() ? 'not_yet_valid' : 'active')
              : row.lifecycle_state === 'active' ? 'not_current' : row.lifecycle_state ?? 'unknown',
            superseding_unit_ref: row.superseding_unit_id ? `atomic_unit:${row.superseding_unit_id}` : null,
          } : {}),
          // The lifecycle stays as stored. Without a head, a dated record says nothing about today.
          ...(devObject && row.head_id == null && row.lifecycle_state === 'active'
            ? { current_validity: isDevelopmentHistoryLabel(String(row.label_key)) && row.observed_at != null
              ? 'unconfirmed' : 'withheld' } : {}),
          ...(row.exposure_state === 'contested' ? {contested:true,contradiction_group_id:row.contradiction_group_id} : {}),
          ...(row.payload_omitted && topic ? { topic_wording_length: row.topic_wording_length } : {}),
          ...sourceFields,sources:sourceRecords ?? projectSources(),
        })
        if (pendingDetails && row.payload_omitted && !row.encrypted && !row.value_ciphertext && !row.qualifiers_ciphertext
          && !chainContextIds.has(row.id) && !origins.size) {
          // Resolution endpoints are projected in full before notices can copy
          // their supported values. Each other head keeps its own ranking keys.
          const sources = sourceRecords ?? []
          const rankRecord: Pick<ReturnType<typeof details>, 'ref' | 'section' | 'label_key' | 'subject_ref' |
            'observed_at' | 'authority_class' | 'source_state' | 'sources' | 'contested' | 'contradiction_group_id'> = {
            ref: `atomic_unit:${row.id}`, section, label_key: row.label_key,
            subject_ref: `${originalSubject.object_type}:${originalSubject.object_id}`,
            observed_at: iso(row.observed_at), authority_class: row.assessment?.resolved_authority_class ?? 'unknown',
            source_state: summary.sourceState, sources,
            ...(row.exposure_state === 'contested' ? { contested: true, contradiction_group_id: row.contradiction_group_id } : {}),
          }
          pendingDetails.set(sources, details)
          records.push(rankRecord)
        } else records.push(details())
      }
      // Bind each admitted version before origin filtering compacts the records.
      const epochCandidates = epochRows || ranked ? new Map<Row, KnowledgeCandidate>() : undefined
      const rejectedRefs = literalBasisMode ? new Set<string>() : undefined
      await timeStepAwait('knowledge.atomic.admission_projection_ms', async () => {
        for (const row of admissionRows) {
          if (ranked) await yieldToWorker()
          const start = records.length
          const linked = byUnit.get(String(row.id)) ?? []
          const originalSubject = refs.get(String(row.subject_object_ref_id))
          let failure = candidateFailure(row, linked, originalSubject)
          if (!failure) {
            const states = new Map<string, AtomicSourceReadState>()
            const origins: SourceOrigins = new Map()
            for (const source of linked) {
              const id = String(source.source_object_ref_id ?? source.evidence_object_ref_id)
              const ref = refs.get(id)
              const objectPolicy = objectPolicies?.get(id)
              if (objectPolicy) policies.set(id, objectPolicy)
              const policy = objectPolicy ?? (ref && await admitted(id, ref.mail_native_missing || ref.object_type === 'chat_run'
                ? source.policy_snapshot_json : undefined))
              const state = policy && policy.object.sourceVersion === String(source.source_version) &&
                  policy.object.sourceHash.toLowerCase() === hex(source.source_hash) &&
                  !(querySearch && row.label_key !== 'sara.chat_note' && ref?.chat_visibility === 'tenant')
                ? policy.sourceState : 'blocked'
              const previous = states.get(id)
              states.set(id, previous && previous !== state ? 'blocked' : state)
              if (state === 'blocked') break
              if (state === 'no_longer_available' && policy) {
                origins.set(source, { occurredAt: policy.origin?.occurredAt ?? null,
                  sender: policy.origin?.sender ?? null, provider: policy.object.sourceProvider ?? null })
              }
            }
            failure = projectRow(row, linked, originalSubject!, origins, atomicUnitSourceState(states))
          }
          if (epochCandidates) for (let i = start; i < records.length; i++) epochCandidates.set(records[i]!, row)
          if (failure) {
            admissionFailures[failure]++
            rejectedRefs?.add(`atomic_unit:${row.id}`)
          }
        }
      })
      const idOf = (record: Record<string, unknown>) => String(record.ref).slice('atomic_unit:'.length)
      const admittedRecords = new Map(records.map(record => [idOf(record), record]))
      if (admittedRecords.size && input.category !== 'dev' && !recentChanges?.development && !input.bulkSubjectLineage) {
        const units = [...admittedRecords].map(([unit_id, record]) => ({
          unit_id,
          label_key: String(record.label_key),
          lineage: {
            sources: (byUnit.get(unit_id) ?? []).flatMap(source => {
              const ref = refs.get(String(source.source_object_ref_id ?? source.evidence_object_ref_id))
              return ref?.object_type === 'chat_message' || ref?.object_type === 'chat_run' ? [{
                object_type: ref.object_type, object_id: String(ref.object_id),
                role: source.consumption_role ?? source.source_role ?? source.evidence_role,
              }] : []
            }),
          },
        }))
        const shared = sharedLineage?.references && unitIds.size === 1 ? yield units : undefined
        const guests = shared?.guests ?? new Map<string, string>()
        const origins = shared?.origins ?? await timeStepAwait('knowledge.atomic.chat_origins_ms', async () => {
          const { readChatMemoryOrigins } = await import('../../ai-employees/canonical/sources/chat/ChatMemoryRuleContext')
          return readChatMemoryOrigins(trx, input, units, readSharedCutoff, guests)
        })
        if (input.memoryReceiver === 'owner') {
          let kept = 0
          for (const record of records) {
            const id = idOf(record)
            const origin = origins.get(id)
            if (origin === 'owner' || (developmentPackage && origin === 'development')) records[kept++] = record
            else {
              admittedRecords.delete(id)
              admissionFailures.source_policy_or_lineage++
            }
          }
          records.length = kept
        }
        for (const record of records) {
          if (origins.get(idOf(record)) === 'test') {
            record.origin = 'test'
            record.origin_note = TEST_MATERIAL_NOTE
          } else if (guests.has(idOf(record))) {
            record.origin = 'guest'
            record.origin_note = `Said by the guest ${guests.get(idOf(record))}; not the owner's statement.`
          }
        }
      }
      const population = records.filter(record => !contextOnly.has(idOf(record)))
      recordStepTiming('knowledge.atomic.admitted_count', population.length)
      const contestedCounts = new Map<string, { active: Set<unknown>; inactive: Set<unknown> }>()
      for (const record of population) {
        if (!record.contested) continue
        const id = String(record.contradiction_group_id)
        const members = contestedCounts.get(id) ?? { active: new Set(), inactive: new Set() }
        const state = record.source_state === 'inactive' ? 'inactive' : 'active'
        members[state].add(record.ref)
        contestedCounts.set(id, members)
      }
      // Protected text needs a live match before source-state selection. Only
      // source-admitted, receiver-visible, complete assertions may be decrypted.
      const encryptedIds = new Set(textPopulation ? admissionRows.filter(row => row.encrypted && row.payload_omitted)
        .map(row => row.id) : [])
      if (encryptedIds.size) {
        const protectedRows = population.filter(record => {
          if (record.lifecycle_notice || !encryptedIds.has(idOf(record))) return false
          const group = contestedCounts.get(String(record.contradiction_group_id))
          return !record.contested || (group && new Set([...group.active, ...group.inactive]).size >= 2)
        })
        await attachPagePayloads(trx, { records: protectedRows }, new Set(protectedRows.map(idOf)))
        for (const record of protectedRows) decryptedSearchRows.push({
          id: idOf(record), label_key: String(record.label_key), value_json: record.value ?? null,
          qualifiers_json: record.qualifiers,
        })
      }
      const lexicalScores = new Map(rows.map(row => [String(row.id), Number(row.lexical_score) || 0]))
      const wordMatches = new Set(rows.filter(hasWordMatch).map(row => String(row.id)))
      const directMatches = new Set(rows.filter(row => row.lexical_match === true).map(row => String(row.id)))
      const exactMatches = new Set(rows.filter(row => row.lexical_exact_match === true).map(row => String(row.id)))
      // Match only payloads already decrypted through complete source admission. Retired
      // encrypted payloads remain undisclosed and are explicitly reported as unassessed.
      if (query && decryptedSearchRows.length) {
        type DecryptedMatch = { id: string; lexical_match: boolean; lexical_score: number
          lexical_exact_match?: boolean; lexical_word_match?: boolean }
        const decryptedMatches = await (classifyDevelopment ? sql<DecryptedMatch>`
          ${developmentKnowledgeSearchMatches(sql`
            SELECT payload.id, to_tsvector('simple',
              ${developmentKnowledgeSearchDocument(sql`payload.value_json`, sql`payload.qualifiers_json`)}) AS vector
            FROM jsonb_to_recordset(${JSON.stringify(decryptedSearchRows)}::jsonb) AS payload(id text, value_json jsonb, qualifiers_json jsonb)
          `, query)}
        ` : sql<DecryptedMatch>`
          WITH terms AS (${textSearch ? knowledgeSearchTerms(query) : sql`
            SELECT to_tsquery('simple', string_agg(quote_literal(term.lexeme), ' | ')) AS query
            FROM unnest(to_tsvector('simple', ${query})) term`}),
          vectors AS MATERIALIZED (${knowledgeDecryptedSearchVectors(decryptedSearchRows)})
          SELECT vectors.id, ${textSearch ? sql`text_match.*` : sql`
            vectors.vector @@ plainto_tsquery('simple', ${query}) AS lexical_match,
            ts_rank_cd(vectors.vector, terms.query)::float8 AS lexical_score`}
          FROM vectors CROSS JOIN terms
          ${textSearch ? knowledgeSearchMatch(sql`vectors.vector`) : sql``}
        `).execute(trx)
        for (const match of decryptedMatches.rows) {
          if (match.lexical_match) directMatches.add(match.id)
          else directMatches.delete(match.id)
          if (match.lexical_exact_match) exactMatches.add(match.id)
          else exactMatches.delete(match.id)
          if (match.lexical_word_match ?? (match.lexical_score > 0)) wordMatches.add(match.id)
          else wordMatches.delete(match.id)
          lexicalScores.set(match.id, Number(match.lexical_score) || 0)
        }
      }
      const active: typeof records = [], inactive: typeof records = [], notices: typeof records = []
      let inactiveNoticeCount = 0
      const sectionIncludes = (record: Record<string, unknown>) =>
        !input.section || ['recent_changes', 'sources'].includes(input.section) || input.section === record.section
      for (const record of population) {
        if (!sectionIncludes(record)) continue
        if (record.lifecycle_notice || (subjectUnits && ['retracted', 'superseded'].includes(String(record.status)))) {
          if (record.source_state === 'active') notices.push(record)
          else if (aboutMe) inactiveNoticeCount++
          continue
        }
        const members = contestedCounts.get(String(record.contradiction_group_id))
        if (record.contested && (!members || new Set([...members.active, ...members.inactive]).size < 2)) {
          admissionFailures.incomplete_conflict++
          continue
        }
        if (record.source_state === 'inactive') inactive.push(record)
        else {
          if (members?.inactive.size) record.inactive_assertion_count = members.inactive.size
          active.push(record)
        }
      }
      const omittedCount = Object.values(admissionFailures).reduce((total, count) => total + count, 0)
      const applyActionRank = (selectedCurrent: Row[]) => {
        if (!packageAction) return
        const issueStates = developmentIssueStates([...active, ...inactive, ...notices], actionRankTime,
          record => developmentKnowledgeFields(record.qualifiers))
        const admittedSubjects = new Map(rows.map(row => [String(row.id), row.subject_object_ref_id]))
        const scoped = selectedCurrent.flatMap(record => {
          if (!String(record.label_key).startsWith('dev.')) return []
          const fields = developmentKnowledgeFields(record.qualifiers)
          const kind = developmentKnowledgeKind(String(record.label_key), fields)
          if ((kind === 'attempt' || kind === 'issue') && typeof fields.issue_id === 'string'
            && issueStates.get(fields.issue_id)?.closed) return []
          const id = idOf(record)
          const direct = actionRefs.get(admittedSubjects.get(id) ?? '')
          const targets = [...(direct ? [direct] : []), ...(actionLinks.get(id) ?? [])]
          if (!targets.length) return []
          return [{ ...record, development_action_targets: targets,
            development_kind: kind }]
        })
        const selection = developmentLotseSelection(scoped, packageAction.steps, actionRankTime)
        const priorities = new Map(selection.ordered.slice(0, selection.shown).map((row, i) => [row.ref, i]))
        for (const row of selectedCurrent) row.action_rank = priorities.get(row.ref)
      }
      if ((epochRows || ranked) && epochCandidates) {
        const admitted = epochRows ?? []

        const accepted = new Set([...active, ...inactive, ...notices])
        for (const record of population) {
          if (!accepted.has(record)) continue
          const id = idOf(record)
          const candidate = epochCandidates.get(record)!
          if (beforeAction && !developmentRoleMatches(candidate.topic_fields ??
            developmentKnowledgeFields(record.qualifiers ?? candidate.qualifiers_json), beforeAction.role)) continue
          const sources = (byUnit.get(id) ?? []).map(source => [
            source.source_object_ref_id ?? source.evidence_object_ref_id, source.source_version,
            source.source_hash && hex(source.source_hash),
          ]).sort()
          admitted.push({ candidate, record, sources,
            status: record.lifecycle_notice ? String(record.status) : String(record.source_state) })
        }
        if (ranked) {
          const versions = new Map<string, Row>()
          for (const { candidate, record, sources, status } of admitted) {
            await yieldToWorker()
            const version = record.question_version ??
              [candidate.head_id, candidate.head_version, candidate.valid_from, candidate.valid_until, sources, status]
            const digest = knowledgePostingDigest(ranked.scopeDigest, 'version', JSON.stringify(version))
            versions.set(candidate.id + ':' + digest, record)
          }
          const selected = ranked.rows.map(binding => {
            const row = versions.get(binding.id + ':' + binding.version_digest)
            if (!row) throw new Error('KNOWLEDGE_BINDING_MISMATCH')
            return row
          })
          if (!beforeAction) {
            if (ranked.selectActions) applyActionRank(selected)
            else if (ranked.mandatory) {
              for (const [index, record] of selected.entries())
                record.action_rank = ranked.mandatory.get(ranked.rows[index]!.ordinal)
            }
            const total = ranked.counts[ranked.group]
            const { searched, withoutVector } = ranked.counts
            const ranking = await getRanking()
            const reference = await referenceRanking
            return { admittedIds: new Set(ranked.rows.map(row => row.id)), page: {
              records: selected, examinedCount: searched, omittedCount,
              participation: this.participation(participation),
              rankedWindow: { offset: ranked.position.after - selected.length, total, searched, withoutVector },
              revision: stableHash('knowledge-ranked-v1', [ranked.position.epoch, ranked.position.digest, ranked.group]),
              sourceState: { served: ranked.group === 'inactive' ? 'inactive' : 'active',
                inactive_matching: ranked.counts.inactive, inactive_total: null, inactive_total_status: 'not_computed' },
              ranking: { semanticAvailable: ranking?.semanticAvailable ?? false, eligibleCount: searched,
                indexedCount: searched - withoutVector,
                limitations: [...(ranking?.limitations ?? []), ...(reference?.limitations ?? [])] },
            } }
          }
        } else {
          return { admittedIds: new Set(admitted.map(row => row.candidate.id)), page: {
            records: [], revision: '', examinedCount, omittedCount, participation: this.participation(participation),
          } }
        }
      }
      const count = (rows: typeof records) => new Set(rows.map(idOf)).size
      const inactiveMatches = openTopic && !inactive.some(record => directMatches.has(idOf(record))) ? wordMatches : directMatches
      const inactiveMatching = querySearch && !recentChanges && !input.openWorkChatThreadId
        ? count(inactive.filter(record => inactiveMatches.has(idOf(record)))) : count(inactive)
      const identifierOrder = identifiers && developmentQuestion
        ? rankDevelopmentIdentifiers(developmentQuestion.tokens, identifiers, active, objectUnitIds, resolvedIdentifierTokens, Date.now()) : []
      const activeWordMatch = textSearch && active.some(record => directMatches.has(idOf(record)))
      const found = textSearch ? identifierOrder.length > 0 || activeWordMatch
        || Boolean(openTopic && active.some(record => wordMatches.has(idOf(record)))) : active.length > 0
      const served = servedSourceState(requestedSourceState, found, textSearch ? inactiveMatching : inactive.length)
      // Report the inactive total according to admitted literal matches, independent of SQL census planning.
      const hasActiveDirectMatch = served === 'active' && !classifyDevelopment && activeWordMatch
      const sourceState: KnowledgeAtomicReadResult['sourceState'] = {
        served, inactive_matching: inactiveMatching,
        ...(hasActiveDirectMatch || textPopulation?.inactiveCensus === false
          ? { inactive_total: null, inactive_total_status: 'not_computed' }
          : { inactive_total: count(inactive) }),
      }
      const selectedCurrent = served === 'inactive' ? inactive : active
      // A matched supersession can establish which value applies even without a current word match.
      const matchedCurrent = active.filter(record => wordMatches.has(idOf(record)))
      const matchedSubjects = new Set(matchedCurrent.map(record => String(record.subject_ref)))
      const visibleNotices = requestedSourceState === 'inactive' ? [] : notices.filter(record =>
        !querySearch || recentChanges || issuedSearchNoticeIds || input.category === 'dev' || matchedSubjects.has(String(record.subject_ref))
        || (record.status === 'superseded' && directMatches.has(idOf(record)))
        || (matchedCurrent.length > 0 && wordMatches.has(idOf(record))))
      const visible = new Set([...selectedCurrent, ...visibleNotices])
      let readable = population.filter(record => visible.has(record))
      if (literalPageMode) {
        // The admitted order (and therefore this window) was fixed by the basis.
        // Do not re-apply the full-projection selection filters to its members;
        // they were already selected there, including contested/evidence context.
        const byRef = new Map(records.map(record => [String(record.ref), record]))
        readable = literalPageRefs!.map(ref => byRef.get(ref)).filter((record): record is Row => record !== undefined)
        if (readable.length !== literalPageRefs!.length) throw new Error('DEVELOPMENT_LITERAL_PAGE_RECORD_MISSING')
      }
      // Local to this projection, receiver and transaction. Never serialize into a cursor.
      const admittedIds = new Set(readable.map(idOf))
      // A linked endpoint may be embedded in the notice before final sorting.
      const linkedPayloads = new Set<string>()
      if (textPopulation && !literalBasisMode && !literalPageMode) {
        const endpoints = readable.filter(record => !record.lifecycle_notice && record.source_state === 'active'
          && !encryptedIds.has(idOf(record)) && !contextOnly.has(idOf(record))
          && (endpointIds.has(idOf(record)) || historyIds.has(idOf(record))))
        for (const record of endpoints) linkedPayloads.add(idOf(record))
        await attachPagePayloads(trx, { records: endpoints }, admittedIds)
      }
      const aboutMeExclusions = aboutMe ? {
        inactiveSourceCount: served === 'active' ? inactive.length : 0,
        activeSourceCount: served === 'inactive' ? active.length : 0,
        lifecycleNoticeCount: inactiveNoticeCount + notices.length - visibleNotices.length,
        // Admitted chain endpoints annotate an assertion without taking a list position.
        successorContextCount: [...endpointIds].filter(id => contextOnly.has(id) && admittedRecords.has(id)).length,
      } : undefined
      for (const record of readable) {
        const id = idOf(record)
        if (currentIds.has(id)) record.predecessor_refs = (predecessors.get(id) ?? [])
          .filter(predecessor => admittedRecords.has(predecessor)).map(predecessor => `atomic_unit:${predecessor}`)
        const resolution = resolutions.get(id)
        if (!resolution) continue
        if (resolution.state === 'none' && resolution.reason !== 'unit_unavailable') {
          record.current_state = 'none'
          record.current_reason = resolution.reason
          if (supportedHistoryReasons.has(resolution.reason)) {
            const path = resolution.path ?? []
            for (let i = path.length - 1; i >= 0; i--) {
              const stage = admittedRecords.get(path[i]!)
              if (stage?.source_state !== 'active' || stage.lifecycle_notice) continue
              record.last_supported = supportedValue(stage)
              break
            }
          }
          continue
        }
        if (resolution.state === 'contested') {
          const sides = resolution.contested_unit_ids.map(side => admittedRecords.get(side))
          if (sides.length > 1 && sides.every(side => side?.source_state === 'active' && !side.lifecycle_notice)) {
            record.current_state = 'contested'
            record.current_reason = resolution.reason
            record.contested_refs = sides.map(side => side!.ref)
            continue
          }
        }
        if (resolution.state === 'current') {
          const endpoint = admittedRecords.get(resolution.current_unit_id)
          if (endpoint?.source_state === 'active' && !endpoint.lifecycle_notice) {
            const qualifiers = endpoint.qualifiers as { fields?: { author?: unknown } } | undefined
            record.current = { ...supportedValue(endpoint), valid_from: endpoint.valid_from, valid_until: endpoint.valid_until,
              ...(endpoint.origin ? { origin: endpoint.origin, origin_note: endpoint.origin_note } : {}),
              author: qualifiers?.fields?.author ?? endpoint.author ?? null, hops: resolution.hops }
            continue
          }
        }
        record.current_state = 'withheld'
        record.current_reason = 'source_or_privacy_admission'
      }
      const noticeIds = readable.filter(record => record.lifecycle_notice).map(record => String(record.ref).slice('atomic_unit:'.length))
      if (noticeIds.length && !literalBasisMode) {
        const currentRefs = literalPageCurrentRefs ?? new Set(readable.filter(record => !record.lifecycle_notice).map(record => String(record.ref)))
        const edges = noticeEvidence ?? (await readKnowledgeNoticeEvidence(trx, input, noticeIds)).rows
        const evidenceByNotice = new Map<string, Set<string>>()
        for (const edge of edges) {
          const evidenceRef = `atomic_unit:${edge.evidence_unit_id}`
          if (!currentRefs.has(evidenceRef)) continue
          const refs = evidenceByNotice.get(edge.unit_id) ?? new Set<string>()
          refs.add(evidenceRef)
          evidenceByNotice.set(edge.unit_id, refs)
        }
        for (const notice of readable.filter(record => record.lifecycle_notice)) {
          notice.evidence_changed_unit_refs = [...(evidenceByNotice.get(idOf(notice)) ?? [])]
        }
      }
      const resolveMailSourceOrigins = async (recordsToResolve: Row[]) => {
        const mailOrigins = new Map<string, Promise<string>>()
        const resolvedOrigins = new Set<object>()
        for (const record of recordsToResolve) {
          const current = (record.current ?? record.last_supported) as { sources: Array<Record<string, unknown>> } | undefined
          for (const source of [...record.sources as Array<Record<string, unknown>>, ...(current?.sources ?? [])]) {
            const origin = source.source_origin as { object_type: string; from: string | null } | undefined
            if (!origin?.from || !origin.object_type.startsWith('email_') || resolvedOrigins.has(origin)) continue
            resolvedOrigins.add(origin)
            const email = origin.from
            let sender = mailOrigins.get(email)
            if (!sender) {
              sender = import('../atomic-units/AtomicContextService').then(({ KyselyAtomicContextRepository }) =>
                new KyselyAtomicContextRepository(trx).resolveMailOriginSender({ tenantId: input.tenantId, userId: input.userId, email }))
              mailOrigins.set(email, sender)
            }
            origin.from = await sender
          }
        }
      }
      if (literalPageMode) {
        // Plan B: the basis fixed the admitted order and total. This call only
        // projects the requested window with its lineage, references, object
        // links and payload; the adapter merges the basis accounting. The basis
        // also supplies the text/identifier annotations and duplicate grouping
        // for the full snapshot so the delivered window keeps the old contract.
        const pageRecords = literalPageRefs!.map(ref => readable.find(record => String(record.ref) === ref)!)
        if (pageRecords.some(record => !record)) throw new Error('DEVELOPMENT_LITERAL_PAGE_RECORD_MISSING')
        const annotated = pageRecords.map(record => {
          const ref = String(record.ref)
          const textMatch = literalPageTextMatches?.get(ref)
          const grouped = literalPageAlsoRecordedAs?.get(ref)
          return { ...record,
            ...(textMatch ? { text_match: textMatch } : {}),
            ...(grouped ? { also_recorded_as: grouped } : {}) }
        })
        await timeStepAwait('knowledge.atomic.mail_senders_ms', () => resolveMailSourceOrigins(annotated))
        return { admittedIds: new Set(annotated.map(idOf)), page: {
          records: annotated, revision: '', examinedCount: 0, omittedCount: 0,
          participation: this.participation(participation),
          sourceState: { served: 'active', inactive_matching: 0, inactive_total: 0 },
        } }
      }
      const rankStarted = beforeAction ? performance.now() : undefined
      nextStage('semantic_representation')
      const preparedRanking = ranked ? null : await getRanking()
      const ranking = developmentSemantic ? null : preparedRanking
      // Count the fully admitted population before ranking or paging. Preparation never
      // determines whether a source-authorized text can be returned.
      let embeddingCoverage: KnowledgeAtomicReadResult['embeddingCoverage']
      let indexedOwners: Set<string> | undefined
      if (ranked && beforeAction) {
        embeddingCoverage = { status: 'unknown', eligible: null, indexed: null, missing: null,
          reason: 'ADMITTED_POPULATION_CONTINUES_ON_NEXT_PAGE' }
      } else if (!literalBasisMode && (input.category === 'dev' || devObject)) {
        const eligibleIds = [...new Set(readable.filter(record => !record.lifecycle_notice).map(idOf))]
        if (developmentPrefixOnly) {
          embeddingCoverage = { status: 'unknown', eligible: null, indexed: null, missing: null,
            reason: 'ADMITTED_POPULATION_CONTINUES_ON_NEXT_PAGE' }
        } else if (!eligibleIds.length) {
          indexedOwners = new Set()
          embeddingCoverage = { status: 'known', eligible: 0, indexed: 0, missing: 0 }
        } else {
          let profile: Awaited<ReturnType<RuntimeProfileResolver['resolveEmbedding']>> | undefined
          try {
            profile = await new RuntimeProfileResolver(trx, { initializeDefaults: false }).resolveEmbedding({
              tenantId: input.tenantId, userId: input.userId,
              runtimeKey: 'prepared.embedding.query', sourceType: 'prepared-retrieval',
            })
          } catch {
            embeddingCoverage = { status: 'unknown', eligible: eligibleIds.length, indexed: null, missing: null,
              reason: 'CURRENT_EMBEDDING_PROFILE_UNAVAILABLE' }
          }
          if (profile) {
            indexedOwners = await timeStepAwait('knowledge.atomic.embedding_coverage_ms', () =>
              readAtomicRepresentationCoverage(trx, input.tenantId, eligibleIds, profile.profile, Boolean(developmentTextPage)))
            embeddingCoverage = { status: 'known', eligible: eligibleIds.length,
              indexed: indexedOwners.size, missing: eligibleIds.length - indexedOwners.size }
          }
        }
      }
      const admittedRankUnits = new Map<string, AdmittedAtomicRankUnit>()
      if (preparedRanking && served === 'active') {
        // The coverage query takes every eligible unit. Sentence ranking already
        // intersects those units with current index owners. Build the heavier
        // source and head inputs only for that same intersection.
        const rankableIds = new Set(readable.filter(record => !record.lifecycle_notice
          && (!developmentTextPage || indexedOwners?.has(idOf(record)))).map(idOf))
        for (const row of rows) {
          const unitId = String(row.id)
          if (!rankableIds.has(unitId) || row.is_retracted_notice) continue
          // A unit can appear under several heads; the active head is the ranking authority.
          if (admittedRankUnits.has(unitId) && row.exposure_state !== 'active') continue
          admittedRankUnits.set(unitId, {
            unitId, labelKey: String(row.label_key), labelSchemaVersion: Number(row.label_schema_version),
            validFrom: iso(row.valid_from), validUntil: iso(row.valid_until), sensitivity: row.sensitivity,
            head: row.head_id == null ? null : {
              exposureState: row.exposure_state, headVersion: Number(row.head_version),
            },
            sources: (byUnit.get(unitId) ?? []).filter(source => source.kind === 'source').map(source => ({
              objectRefId: String(source.source_object_ref_id), sourceVersion: String(source.source_version),
              sourceHash: hex(source.source_hash),
            })),
          })
        }
      }
      const semanticRanks = ranking && served === 'active' ? await timeStepAwait('knowledge.atomic.semantic_rank_ms', () =>
        ranking.rank(trx, [...admittedRankUnits.values()])) : new Map<string, number>()
      if (questionProjection) {
        const reference = await referenceRanking
        const referenceVectorRanks = reference && served === 'active'
          ? await reference.rank(trx, [...admittedRankUnits.values()]) : undefined
        // Resolve links in this same snapshot. They can elevate only already admitted rows.
        applyActionRank(selectedCurrent)
        // Chat performs lexical and vector fusion over every admitted current assertion.
        // Its own selected-payload bindings are rechecked before entering the prompt.
        input.signal?.throwIfAborted()
        return { admittedIds, page: {
          records: selectedCurrent, examinedCount, omittedCount: omittedCount + notices.length,
          participation: this.participation(participation), vectorRanks: semanticRanks, referenceVectorRanks,
          ...(embeddingCoverage ? { embeddingCoverage } : {}),
          ranking: { semanticAvailable: ranking?.semanticAvailable ?? false, eligibleCount: selectedCurrent.length,
            indexedCount: selectedCurrent.filter(record => semanticRanks.has(idOf(record))).length,
            limitations: [...(ranking?.limitations ?? []), ...(reference?.limitations ?? [])] },
          revision: stableHash('atomic-question-projection-v1', {
            refs: selectedCurrent.map(record => record.ref), heads: rows.map(row => [row.head_id, row.head_version]),
            rankingIdentity: ranking?.rankingIdentity, referenceIdentity: reference?.rankingIdentity, omittedCount, sourceState,
          }),
        } }
      }
      nextStage('rrf')
      const wordOrder = [...readable].sort((a,b) =>
        (lexicalScores.get(idOf(b)) ?? 0) - (lexicalScores.get(idOf(a)) ?? 0)
        || Number(wordMatches.has(idOf(b))) - Number(wordMatches.has(idOf(a)))
        || String(b.observed_at ?? '').localeCompare(String(a.observed_at ?? '')) || String(a.ref).localeCompare(String(b.ref)))
      const wordRanks = new Map(wordOrder.map((record,index) => [String(record.ref), index + 1]))
      const score = (record: Record<string,unknown>) => {
        const id = String(record.ref).slice('atomic_unit:'.length)
        // Missing preparation is not negative semantic evidence. Average the available
        // channels so an indexed assertion does not receive a second-channel bonus merely
        // because a fresh, fully admitted assertion has no representation yet. The word
        // channel stays available even when its contribution is zero. A lifecycle notice never has
        // a semantic rank (it is not indexed), so it is averaged over both channels with a
        // semantic contribution of 0; otherwise its word-only score would outrank a current
        // assertion that matches on both channels.
        return ((wordMatches.has(id) ? 1 / (60 + wordRanks.get(String(record.ref))!) : 0)
          + (semanticRanks.has(id) ? 1 / (60 + semanticRanks.get(id)!) : 0))
          / (semanticRanks.has(id) || record.lifecycle_notice ? 2 : 1)
      }
      // Owner provenance (user_explicit/user_confirmed) is a tie-break between equal relevance scores (after lifecycle)
      // and the order inside a group of CONFLICTING facts (same contradiction group). It never moves a
      // lower-relevance assertion ahead of a higher-relevance one of another subject or claim.
      const ownerRank = (record: Record<string, unknown>) =>
        ['user_explicit', 'user_confirmed'].includes(String(record.authority_class)) ? 0 : 1
      // At equal relevance a current assertion precedes a retracted/withdrawn notice, which precedes a superseded notice.
      const lifecycleRank = (record: Record<string, unknown>) =>
        !record.lifecycle_notice ? 0 : record.status === 'superseded' ? 2 : 1
      const relevanceOrdered = ranking || textSearch ? [...readable].sort((a,b) =>
        Number(exactMatches.has(idOf(b))) - Number(exactMatches.has(idOf(a)))
        || score(b) - score(a) || lifecycleRank(a) - lifecycleRank(b) || ownerRank(a) - ownerRank(b)
        || String(b.observed_at ?? '').localeCompare(String(a.observed_at ?? '')) || String(a.ref).localeCompare(String(b.ref))) : readable
      // Keep the relevance-selected slots, then order each group's assertions by owner provenance
      // before relevance and recency. With a relevance ranking a group is the set of contested
      // assertions of one subject and contradiction group (conflicting facts keep owner-first); without
      // a ranking it is the whole subject. Sorting groups independently avoids a non-transitive
      // comparator across groups and preserves every admitted assertion. Change logs retain their
      // recorded-time cursor order.
      const groupKey = (record: Record<string, unknown>) => ranking || textSearch
        ? (record.contested && record.contradiction_group_id ? `${String(record.subject_ref)}|${String(record.contradiction_group_id)}` : null)
        : String(record.subject_ref)
      const subjectGroups = new Map<string, Array<Record<string, unknown>>>()
      for (const record of relevanceOrdered) {
        const key = groupKey(record)
        if (key === null) continue
        const group = subjectGroups.get(key) ?? []
        group.push(record); subjectGroups.set(key, group)
      }
      for (const group of subjectGroups.values()) group.sort((a,b) => ownerRank(a) - ownerRank(b)
        || (ranking || textSearch ? score(b) - score(a) : 0)
        || String(b.observed_at ?? '').localeCompare(String(a.observed_at ?? '')) || String(a.ref).localeCompare(String(b.ref)))
      const subjectOffsets = new Map<string, number>()
      let ordered = recentChanges ? relevanceOrdered : relevanceOrdered.map(record => {
        const key = groupKey(record)
        if (key === null) return record
        const offset = subjectOffsets.get(key) ?? 0
        subjectOffsets.set(key, offset + 1)
        return subjectGroups.get(key)![offset]!
      })
      let anyWord = false
      let textFilter: KnowledgeAtomicReadResult['textFilter']
      const prioritizeLiveSources = textSearch && served === 'active' && input.category !== 'dev' && input.section !== 'sources'
      const developmentInactive = new Set<string>()
      const bindingUnrelated = new Map<string, Record<string, unknown>>()
      let lotse: ReturnType<typeof developmentLotseSelection> | undefined
      if (classifyDevelopment) {
        const relevant = []
        const now = Date.now()
        const completeAdmissions = beforeAction ? new Set([...active, ...inactive]) : undefined
        const developmentPopulation = completeAdmissions ? population.filter(record =>
          completeAdmissions.has(record) || record.lifecycle_notice === true) : population
        const fieldsFor = (record: Record<string, unknown>) => {
          const candidate = developmentCandidates.get(String(record.ref))
          return candidate?.topic_fields ?? developmentKnowledgeFields(record.qualifiers ?? candidate?.qualifiers_json)
        }
        const issueStates = developmentIssueStates(beforeAction ? developmentPopulation : [], now, fieldsFor)
        const pageIds = ranked && new Set(ranked.rows.map(row => row.id))
        const doorQuestion = query || input.question || ''
        const doorScores = beforeAction && !developmentAction && !ranked && doorQuestion
          ? await (async () => {
              const nameRows = await knowledgeEntityNameUnits(trx, input.tenantId, nameWords(doorQuestion))
              const doorNames = new Map(nameRows.map(r => [r.unit_id, r.weight] as const))
              const doorUnits: QuestionUnit[] = developmentPopulation.map(record => {
                const id = idOf(record)
                return {
                  id, label: String(record.label_key),
                  kind: String(record.label_key), authority: String(record.authority_class ?? ''),
                  observed: String(record.observed_at ?? ''),
                  text: [displayValue(record.value), displayValue(record.qualifiers)].filter(Boolean).join('\n'),
                  vectorRank: semanticRanks.get(id),
                }
              })
              // The fallback is the rare path once the door epochs are prebuilt (GO-Ablauf S38).
              // No process cache: it grew per revision and keyed on a field the units lack.
              return scoreQuestionUnits(doorQuestion, doorUnits, undefined, doorNames.size ? doorNames : undefined)
            })()
          : null
        for (const record of developmentPopulation) {
          if (pageIds && !pageIds.has(idOf(record))) continue
          const ref = String(record.ref)
          const candidate = developmentCandidates.get(ref)
          if (!candidate) continue
          const fields = beforeAction ? fieldsFor(record) : developmentKnowledgeFields(record.qualifiers)
          if (beforeAction && !developmentRoleMatches(fields, beforeAction.role)) continue
          const kind = beforeAction ? developmentKnowledgeKind(String(record.label_key), fields)
            ?? (developmentAction && typeof fields.kind === 'string' ? fields.kind : undefined) : undefined
          if (beforeAction && !kind && !developmentAction) continue
          const directTarget = actionRefs.get(candidate.subject_object_ref_id)
          const targets = developmentAction
            ? [...(directTarget ? [directTarget] : []), ...(actionLinks.get(candidate.id) ?? [])] : undefined
          const actionMatch = targets?.find(target => target.type === 'dev_file')
            ?? targets?.find(target => target.type === 'dev_card') ?? targets?.[0]
          const exactUnit = developmentAction?.atomicUnitIds.includes(candidate.id)
          const scoreForRecord = doorScores ? (doorScores.get(idOf(record)) ?? 0) : (lexicalScores.get(idOf(record)) ?? 0)
          const relevance = classifyDevelopment({ ref, label: String(record.label_key),
            subjectType: candidate.development_subject_type!, subjectKey: candidate.development_subject_key!,
            subjectObjectId: candidate.development_subject_object_id!, subjectRefId: candidate.subject_object_ref_id,
            qualifiers: candidate.topic_fields ? { fields } : beforeAction ? record.qualifiers ?? candidate.qualifiers_json : record.qualifiers,
            value: candidate.topic_pin_header ? { value: candidate.topic_pin_header }
              : beforeAction ? record.value ?? candidate.value_json : record.value,
            score: scoreForRecord,
            observedAt: iso(record.observed_at) })
          if (developmentPrefixOnly && relevance?.stage !== 'binding' && relevance?.stage !== 'baseline'
            && !relevance?.namedStructure) continue
          const exactReplay = developmentReplayRefs.has(ref)
          // A governing issue head can close a linked attempt but cannot enter the action result
          // unless its own subject or about link matches.
          if (developmentAction ? !actionMatch && !exactUnit && !exactReplay : !relevance && !exactReplay) continue
          if (record.valid_from && Date.parse(String(record.valid_from)) > now) continue
          const expired = typeof record.valid_until === 'string' && Date.parse(record.valid_until) <= now
          const withdrawn = fields.withdrawn === true
          const linkedIssue = (kind === 'attempt' || kind === 'issue') && typeof fields.issue_id === 'string'
            ? issueStates.get(fields.issue_id) : undefined
          const inactive = Boolean(record.lifecycle_notice) || record.source_state !== 'active' || expired || withdrawn ||
            Boolean(beforeAction && (retiredDevelopmentStates.has(String(record.lifecycle_state)) || kind === 'fix' || linkedIssue?.closed))
          if (inactive && (developmentAction || relevance)) developmentInactive.add(ref)
          if (inactive !== (requestedSourceState === 'inactive')) continue
          const projected = { ...record, ...(expired ? { status: 'expired', lifecycle_state: 'expired' } : {}),
            development_subject_key: candidate.development_subject_key,
            development_subject_type: candidate.development_subject_type,
            development_stage: developmentAction
              ? kind === 'rule' || kind === 'decision' && (fields.author_kind === 'owner' || record.confirmation_state === 'user_confirmed')
                ? 'binding' : 'structure'
              : relevance?.stage,
            development_structure_match: actionMatch
              ? `${actionMatch.type.replace(/^dev_/, '')}: ${actionMatch.key}` : relevance?.structureMatch,
            ...(targets ? { development_action_targets: targets } : {}),
            development_needs_words: Boolean(relevance && relevance.score > 0 && !relevance.structureMatch),
            // The notice withholds the retired assertion. Keep only the identity needed to address it.
            ...(beforeAction && record.lifecycle_notice === true ? { development_notice_fields: {
              kind: fields.kind, rule_key: fields.rule_key, card: fields.card, cards: fields.cards,
              paths: fields.paths, issue_id: fields.issue_id, source_ref: fields.source_ref,
            } } : {}),
            ...(kind ? { development_kind: kind } : {}),
            ...(relevance?.ownerPin ? { development_owner_pin: true, development_pin_in_scope: Boolean(actionMatch) || relevance.pinInScope } : {}),
          }
          const mechanical = Boolean(beforeAction && developmentMechanical(fields, unitValueText(record.value)))
          if (beforeAction && !developmentAction && requestedSourceState !== 'inactive' && !exactReplay &&
            (mechanical || relevance?.stage === 'baseline' || (relevance?.stage === 'binding' && !relevance.bindingInScope))) {
            bindingUnrelated.set(ref, projected)
            if (!readUnrelated) continue
          } else if (readUnrelated) continue
          relevant.push({ relevance, record: projected })
        }
        if (developmentAction) {
          if (developmentReplayRefs.size) {
            const admittedReplay = new Map(relevant.map(({ record }) => [record.ref, record]))
            ordered = [...developmentReplayRefs].flatMap(ref => admittedReplay.get(ref) ?? [])
          } else {
            lotse = developmentLotseSelection(relevant.map(entry => entry.record), developmentAction.steps, actionRankTime)
            ordered = lotse.ordered
          }
        } else {
          if (ranked) {
            const byRef = new Map(relevant.map(entry => [entry.record.ref, entry.record]))
            const shadow = relevant.slice().sort((a, b) => a.relevance && b.relevance
              ? compareDevelopmentRelevance(a.relevance, b.relevance) : 0)
            if (shadow.length !== ranked.rows.length || shadow.some((entry, index) =>
              entry.record.ref !== 'atomic_unit:' + ranked.rows[index]!.id)) throw new Error('KNOWLEDGE_BINDING_MISMATCH')
            ordered = ranked.rows.map(binding => {
              const record = byRef.get('atomic_unit:' + binding.id)
              if (!record) throw new Error('KNOWLEDGE_BINDING_MISMATCH')
              return record
            })
          } else ordered = relevant.sort((a, b) => a.relevance && b.relevance ? compareDevelopmentRelevance(a.relevance, b.relevance)
            : a.relevance ? -1 : b.relevance ? 1 : 0).map(entry => entry.record)
        }
      } else if (textSearch) {
        // Broaden only after source, lifecycle, conflict and receiver admission.
        anyWord = Boolean(openTopic && !identifierOrder.length && !selectedCurrent.some(record => directMatches.has(idOf(record))))
        const matches = anyWord ? wordMatches : directMatches
        const directIds = [...admittedIds].filter(id => matches.has(id))
        const directIdSet = new Set(directIds)
        const requestedMatches = new Set([...identifierOrder, ...directIds])
        const selectedIds = new Set(requestedMatches)
        const priorityIds = new Set<string>()
        const evidenceReplacements = new Map<string, Set<string>>()
        if (directIds.length) {
          // Both traversal endpoints and the predecessor must already be admitted. Links
          // select evidence; they never confer source, lifecycle or tenant authority.
          const links = candidateCorrections ?? (await readKnowledgeCorrectionLinks(trx, input, directIds, admittedIds)).rows
          for (const link of links) {
            // Retain the explicit membership checks at the projection boundary as well.
            if (!directIdSet.has(link.replacement_id) || !admittedIds.has(link.evidence_id) || !admittedIds.has(link.predecessor_id)) continue
            priorityIds.add(link.replacement_id); priorityIds.add(link.evidence_id)
            selectedIds.add(link.evidence_id)
            const replacements = evidenceReplacements.get(link.evidence_id) ?? new Set<string>()
            replacements.add(`atomic_unit:${link.replacement_id}`)
            evidenceReplacements.set(link.evidence_id, replacements)
          }
        }
        const selectedGroups = new Set<string>(), priorityGroups = new Set<string>()
        for (const record of ordered) {
          if (!record.contested) continue
          const key = groupKey(record)
          if (key === null) continue
          if (selectedIds.has(idOf(record))) selectedGroups.add(key)
          if (priorityIds.has(idOf(record))) priorityGroups.add(key)
        }
        // A literal match cannot turn one contested member into an uncontested fact.
        // Expand the selected groups and retain their existing owner-conflict order.
        for (const record of ordered) {
          if (!record.contested) continue
          const key = groupKey(record)
          if (key !== null && selectedGroups.has(key)) selectedIds.add(idOf(record))
          if (key !== null && priorityGroups.has(key)) priorityIds.add(idOf(record))
        }
        const seenSelected = new Set<string>()
        const selected = ordered.filter(record => {
          const id = idOf(record)
          if (!selectedIds.has(id) || seenSelected.has(id)) return false
          seenSelected.add(id)
          return true
        })
        ordered = [...selected.filter(record => priorityIds.has(idOf(record))),
          ...selected.filter(record => !priorityIds.has(idOf(record)))].map(record => {
          const id = idOf(record), replacements = evidenceReplacements.get(id)
          return { ...record, text_match: {
            kind: matches.has(id) ? 'direct' : requestedMatches.has(id) ? 'object' : replacements ? 'linked_evidence' : 'contested_context',
            ...(replacements ? { matching_replacement_refs: [...replacements] } : {}),
          } }
        })
        if (identifierOrder.length) {
          const byId = new Map(ordered.map(record => [idOf(record), record]))
          const groups = new Map<string, Array<typeof ordered[number]>>()
          for (const record of ordered) {
            const key = groupKey(record)
            if (key !== null) {
              const members = groups.get(key) ?? []
              members.push(record)
              groups.set(key, members)
            }
          }
          const prefix = new Map<string, typeof ordered[number]>()
          for (const id of identifierOrder) {
            const record = byId.get(id)
            if (!record) continue
            const group = groups.get(groupKey(record) ?? '') ?? [record]
            for (const member of group) prefix.set(idOf(member), member)
          }
          ordered = [...prefix.values(), ...ordered.filter(record => !prefix.has(idOf(record)))]
        }
        if (prioritizeLiveSources) {
          const movableSlots: number[] = []
          const supported: typeof ordered = [], notes: typeof ordered = []
          for (const [index, record] of ordered.entries()) {
            if (priorityIds.has(idOf(record)) || record.contested || record.lifecycle_notice) continue
            if (record.label_key === 'sara.chat_note') {
              notes.push(record)
            } else if (record.support_state === 'supported' && (record.sources as Array<Record<string, unknown>>).some(source =>
              source.source_state === 'available' && originalAssertionSourceTypes.has(String(source.source_ref).split(':', 1)[0]!))) {
              supported.push(record)
            } else continue
            movableSlots.push(index)
          }
          // Refill only these slots, in the existing order within each class.
          const ranked = [...supported, ...notes]
          for (const [index, slot] of movableSlots.entries()) ordered[slot] = ranked[index]!
        }
        const linkedEvidenceCount = [...evidenceReplacements.keys()].filter(id => !requestedMatches.has(id)).length
        const encryptedRetiredIds = new Set(rows.filter(row => row.is_retracted_notice
          && (row.encrypted || row.value_ciphertext || row.qualifiers_ciphertext)).map(row => String(row.id)))
        const unassessedIds = [...admittedIds].filter(id => encryptedRetiredIds.has(id) && !directMatches.has(id))
        const earlyNonmatches = served === 'active' ? (textPopulation?.earlyNonmatches
          ?? (developmentPopulationCount !== undefined ? Math.max(0, developmentPopulationCount - rows.length) : 0))
          + new Set(rows.filter(row => !row.is_retracted_notice && excludedTextIds.has(row.id)
            && sectionIncludes({ section: sectionForUnit(String(row.unit_type), String(row.label_key)) })).map(row => row.id)).size : 0
        textFilter = { text: query, ...(anyWord ? { anyWord: true as const } : {}), directMatchCount: directIds.length, linkedEvidenceCount,
          ...(identifierOrder.length ? { objectMatchCount: identifierOrder.length } : {}),
          contestedContextCount: selectedIds.size - requestedMatches.size - linkedEvidenceCount,
          excludedCount: earlyNonmatches + admittedIds.size - selectedIds.size - unassessedIds.filter(id => !selectedIds.has(id)).length,
          unassessedCount: unassessedIds.length,
          preTextAdmissionFailuresByReason: admissionFailures,
          ...(!requestedMatches.size ? { reason: 'NO_ADMITTED_TEXT_MATCH' as const } : {}),
        }
      }
      let developmentSimilarCount: number | null | undefined
      let developmentRankingCoverage: KnowledgeAtomicReadResult['ranking']
      if (developmentSemantic && preparedRanking) {
        const byId = new Map(readable.map(record => [idOf(record), record]))
        for (const record of ordered) byId.set(idOf(record), record)
        const wordIds = [...new Set(ordered.map(idOf))]
        const currentRankUnits = [...admittedRankUnits.values()].filter(unit => indexedOwners?.has(unit.unitId))
        const eligibleCount = count(readable.filter(record => !record.lifecycle_notice))
        let indexedCount: number
        if (developmentSimilar || !wordIds.length) {
          const similarities = await timeStepAwait('knowledge.atomic.semantic_rank_ms', () =>
            preparedRanking.rankWithSimilarity(trx, currentRankUnits.map(unit => unit.unitId)))
          const similarIds = [...similarities].filter(([id, hit]) => admittedRankUnits.has(id)
            && hit.similarity !== undefined && hit.similarity >= DEVELOPMENT_SIMILARITY_FLOOR)
            .sort(([, left], [, right]) => right.similarity! - left.similarity! || left.rank - right.rank)
            .map(([id]) => id)
          indexedCount = similarities.size
          developmentSimilarCount = preparedRanking.semanticAvailable && indexedOwners ? similarIds.length : null
          if (developmentSimilar) {
            // A query vector also checks actual dimensional compatibility.
            if (preparedRanking.semanticAvailable && embeddingCoverage?.status === 'known')
              embeddingCoverage = { status: 'known', eligible: eligibleCount, indexed: indexedCount,
                missing: eligibleCount - indexedCount }
            // Units awaiting a usable vector stay readable through this same continuation.
            const similarSet = new Set(similarIds)
            const pendingText = readable.filter(record => !record.lifecycle_notice
              && !similarSet.has(idOf(record)) && (!preparedRanking.semanticAvailable || !similarities.has(idOf(record))))
              .map(record => ({ ...record, semantic_match: 'unassessed',
                semantic_match_reason: !preparedRanking.semanticAvailable ? 'QUERY_EMBEDDING_UNAVAILABLE'
                  : embeddingCoverage?.status === 'unknown' ? embeddingCoverage.reason : 'CURRENT_REPRESENTATION_MISSING' }))
            ordered = [...similarIds.map(id => byId.get(id)!), ...pendingText]
          }
        } else {
          const ranks = await timeStepAwait('knowledge.atomic.semantic_rank_ms', () =>
            preparedRanking.rank(trx, currentRankUnits))
          indexedCount = ranks.size
          ordered = fuseDevelopmentSentenceRanks(wordIds, ranks).map(id => byId.get(id)!)
        }
        developmentRankingCoverage = {
          semanticAvailable: preparedRanking.semanticAvailable, indexedCount, eligibleCount,
          limitations: [
            'Individual words were not counted separately in this semantic development search. Do not infer their absence.',
            ...(preparedRanking.semanticAvailable ? [] : ['Meaning search was unavailable for this read.']),
            developmentSimilar
              ? 'Meaning search lists admitted development units with cosine similarity of at least 0.45, followed by readable text whose semantic match is unassessed because its current representation is missing or coverage is unknown.'
              : 'Development sentence search ranks matching words and all admitted indexed units using RRF k=60. With zero word hits it displays no records.',
          ],
        }
      }
      if (input.developmentSimilarCountOnMiss && classifyDevelopment && !developmentSemantic && ordered.length === 0) {
        // A miss reports how many admitted Units the meaning list would hold. The count runs
        // over the same admitted distance set, so no second full read of the door is needed.
        const countRanking = preparedRanking
          ?? await prepareRankingOutsideSnapshot()
        const similarityCounts = await timeStepAwait('knowledge.atomic.semantic_rank_ms', () =>
          countRanking.countSimilar(trx, [...admittedRankUnits.keys()].filter(id => indexedOwners?.has(id)), DEVELOPMENT_SIMILARITY_FLOOR))
        developmentSimilarCount = indexedOwners ? similarityCounts?.similar ?? null : null
        developmentRankingCoverage = {
          semanticAvailable: countRanking.semanticAvailable, indexedCount: similarityCounts?.indexed ?? 0,
          eligibleCount: count(readable.filter(record => !record.lifecycle_notice)),
          limitations: [...countRanking.limitations,
            'The miss count covers the admitted Units with a currently indexed representation and cosine similarity of at least 0.45.'],
        }
      }
      const pageStarted = rankStarted === undefined ? undefined : performance.now()
      if (pageStarted !== undefined && rankStarted !== undefined) developmentRankMs += pageStarted - rankStarted
      nextStage('response')
      const indexedCount = readable.filter(record => semanticRanks.has(String(record.ref).slice('atomic_unit:'.length))).length
      const literalHybridRanking = Boolean(preparedRanking && textFilter && developmentQuestion && !developmentSemantic)
      const rankingCoverage = developmentRankingCoverage ?? (literalHybridRanking && preparedRanking && textFilter
        ? textFilterRankingCoverage(query, textFilter, ordered.length, prioritizeLiveSources, {
            semanticAvailable: preparedRanking.semanticAvailable,
            indexedCount: ordered.filter(record => semanticRanks.has(idOf(record))).length,
            limitations: preparedRanking.limitations,
          })
        : ranking ? { semanticAvailable: ranking.semanticAvailable,
        indexedCount, eligibleCount: readable.length, limitations: [...ranking.limitations,
          `Question words and canonical unit-representation similarity rank the complete ${readable.length}-record admitted ${querySearch ? 'workspace' : 'subject'} population using mean RRF k=60 over available channels (word ranking is always available). ${indexedCount} have a currently admitted matching representation; ${readable.length - indexedCount} retain word/recorded-date ordering only. No admitted record was removed by ranking. Missing or legacy representations do not establish absence of knowledge.`,
          'Relevance orders assertions; owner statements rank ahead of derived knowledge only between equal relevance scores and among conflicting (contested) assertions of one contradiction group. Semantic similarity is a ranking signal, not factual confidence. Explicit subject/section and the complete current head/source-admission/lineage/privacy policies remain authoritative.',
        ] } : textFilter ? textFilterRankingCoverage(query, textFilter, ordered.length, prioritizeLiveSources) : undefined)
      let projected: Array<Record<string, unknown>> = input.section==='sources'?[...new Map(readable.flatMap(record=>
        (record.sources as Array<Record<string,unknown>>).map(source=>[String(source.source_ref),source] as const))).values()]
        .map(source=>({ref:source.source_ref,section:'sources',value:source,
          observed_at:source.sent_at??source.observed_at??null,sources:[source]})):ordered
      const lotseFirstPage = lotse && cursor === undefined && requestedSourceState !== 'inactive'
        && !developmentAction!.atomicUnitIds.length ? lotse : undefined
      let selectedDevelopmentPage = developmentPage ? pageDevelopmentCandidates(ordered, developmentPage, lotseFirstPage?.shown) : null
      if (developmentPage && !selectedDevelopmentPage && !developmentPrefixOnly) throw readCursorStaleError('after_ref', 'revision_changed')
      const chatPage = ranked ? undefined : input.developmentChatPage
      let selectedChatPage = chatPage?.(ordered, remainderCursor)
      if (beforeAction && query && !readUnrelated && !developmentReplayRefs.size) {
        const wordRows = (developmentPage ? selectedDevelopmentPage?.records ?? [] : selectedChatPage?.records ?? ordered)
          .filter(record => record.development_needs_words)
        if (wordRows.length) {
          const ids = new Set(wordRows.map(record => String(record.ref).slice('atomic_unit:'.length)))
          const words = await readDevelopmentMatchWords(trx, input.tenantId, query, [...ids],
            decryptedSearchRows.filter(row => ids.has(row.id)))
          for (const record of wordRows) record.development_match_words = words.get(String(record.ref).slice('atomic_unit:'.length))
          if (developmentPage) selectedDevelopmentPage = pageDevelopmentCandidates(ordered, developmentPage)
          if (chatPage) selectedChatPage = chatPage(ordered, remainderCursor)
        }
      }
      if (developmentPage) projected = selectedDevelopmentPage?.records ?? []
      else if (lotseFirstPage) projected = ordered.slice(0, lotseFirstPage.shown)
      else if (selectedChatPage) projected = selectedChatPage.records
      const developmentRemaining = selectedDevelopmentPage?.remaining ?? selectedChatPage?.omitted.refs.length
        ?? (lotseFirstPage ? ordered.length - projected.length : 0)
      const mechanicalCount = lotse && developmentRemaining > 0
        ? ordered.slice(-developmentRemaining).filter(record => lotse.mechanicalRefs.has(String(record.ref))).length : 0
      if (deferSentenceDetails) {
        const ids = [...new Set(projected.filter(record => !record.lifecycle_notice).map(idOf))]
        recordStepTiming('knowledge.atomic.sentence_detail_count', ids.length)
        const links = await readSubjectLinks(trx, input, ids)
        for (const record of projected) {
          if (record.lifecycle_notice) continue
          const details = pendingDetails?.get(record.sources as Row[])
          if (details) Object.assign(record, details())
          Object.assign(record, subjectDetails(links.get(idOf(record)) ?? []))
        }
      }
      if (!literalBasisMode) await timeStepAwait('knowledge.atomic.mail_senders_ms', () => resolveMailSourceOrigins(projected))
      let withheldVersions = 0
      if (versionChain) {
        const admittedVersions = new Map(projected.filter(record =>
          versionChain.has(idOf(record)) && record.source_state === 'active' && !record.lifecycle_notice)
          .map(record => [idOf(record), record]))
        const selected = admittedVersions.get(unitVersions!.unitRefs[0]!.slice('atomic_unit:'.length))
        const visibleRefs = new Set([...admittedVersions.values()].map(record => record.ref))
        const visibleLinks = (record: Record<string, unknown>) => ({
          ...record,
          ...(record.superseding_unit_ref && !visibleRefs.has(record.superseding_unit_ref)
            ? { superseding_unit_ref: null } : {}),
          ...(Array.isArray(record.predecessor_refs)
            ? { predecessor_refs: record.predecessor_refs.filter(ref => visibleRefs.has(ref)) } : {}),
        })
        const history = [...versionChain].sort(([left, leftPosition], [right, rightPosition]) =>
          leftPosition - rightPosition
          || String(admittedVersions.get(left)?.observed_at ?? '').localeCompare(String(admittedVersions.get(right)?.observed_at ?? ''))
          || left.localeCompare(right)).map(([id]) => {
          const record = admittedVersions.get(id)
          if (!record) {
            withheldVersions++
            return { status: 'withheld' }
          }
          const { current: _current, ...version } = visibleLinks(record)
          return version
        })
        // `history` runs old to new, so the stage before the selected one is its predecessor.
        const selectedPosition = selected
          ? history.findIndex(stage => 'ref' in stage && String(stage.ref) === String(selected.ref)) : -1
        const previousStage = selectedPosition > 0 ? history[selectedPosition - 1] as Record<string, unknown> : undefined
        const validityMark = selected && selected.status === 'active' && previousStage
          && previousStage.status !== 'withheld' && previousStage.status !== 'active'
          ? renderValidityMark(selected, previousStage) : undefined
        projected = selected ? [{
          ...visibleLinks(selected), history, history_stage_count: history.length, withheld_stage_count: withheldVersions,
          ...(validityMark ? { validity_mark: validityMark } : {}),
        }] : []
      }
      const nextDevelopmentRef = selectedChatPage ? selectedChatPage.nextRef : lotse && developmentRemaining > 0
        ? `development:lotse3:${actionRankTime}${projected.length ? `:${String(projected.at(-1)?.ref)}` : ''}`
        : selectedDevelopmentPage && (
          readUnrelated ? (selectedDevelopmentPage.nextRef ? `${unrelatedCursor}:${selectedDevelopmentPage.nextRef}` : undefined)
            : selectedDevelopmentPage.nextRef ?? (uncountedStages
              ? String(selectedDevelopmentPage.records.at(-1)?.ref ?? remainderCursor) : undefined)
        )
      if (textPopulation && !literalBasisMode) {
        const plain = projected.filter(record => !encryptedIds.has(idOf(record)) && !linkedPayloads.has(idOf(record)))
        await attachPagePayloads(trx, { records: plain }, admittedIds)
      }
      // The unpaged door groups identical delivered assertions and hashes
      // their content. Restore the selected values before either operation.
      if (topic || (directSentence && input.section !== 'sources')) await attachPagePayloads(trx, { records: projected }, admittedIds)
      // Group only the delivered assertions. Keep history, cursor positions and ranking inputs intact.
      if ((!literalBasisMode || literalBasis?.grouping) && !ranked && !input.developmentBatch && projected.length > 1 && input.section !== 'sources' && !unitVersions?.questionPackage) {
        const groups = new Map<string, { first: Row; refs: Set<unknown>; others: Row[] }>()
        projected = projected.filter(record => {
          if (record.lifecycle_notice || record.source_state !== 'active' || record.value == null) return true
          const sources = (byUnit.get(idOf(record)) ?? []).map(source => canonicalJson([
            source.source_object_ref_id ?? source.evidence_object_ref_id, source.source_version, hex(source.source_hash),
          ]))
          const statement = (record.qualifiers as { fields?: { statement?: unknown } } | undefined)?.fields?.statement
          const key = canonicalJson([record.subject_ref, record.label_key, statement, record.value, [...new Set(sources)].sort()])
          const group = groups.get(key)
          if (!group) {
            groups.set(key, { first: record, refs: new Set([record.ref]), others: [] })
            return true
          }
          if (!group.refs.has(record.ref)) {
            group.refs.add(record.ref)
            group.others.push({ ref: record.ref, observed_at: record.observed_at })
            group.first.also_recorded_as = group.others
          }
          return false
        })
        if (literalBasisMode) ordered = projected
      }
      const revision = literalBasisMode ? '' : await timeStepAwait('knowledge.atomic.revision_ms', async () => {
        if (selectedDevelopmentPage || lotse) return stableHash('atomic-development-page-v1', {
          refs: selectedDevelopmentPage?.orderedRefs ?? ordered.map(record => record.ref), inactive: developmentInactive.size,
          ...(lotse ? { contextRefs: lotse.ordered.slice(0, lotse.shown).map(record => record.ref) } : {}),
          ...(input.developmentBatch ? { versions: selectedDevelopmentPage?.orderedRefs.map(ref => {
            const row = developmentCandidates.get(ref)
            return [row?.head_id, row?.head_version, row?.valid_from, row?.valid_until]
          }) } : {}),
          bindingUnrelated: [...bindingUnrelated.keys()].sort(),
          ...(uncountedStages ? { uncounted_stages: uncountedStages } : {}),
        })
        if (textFilter) {
          // The offset belongs to the ordered selection. Candidate counts may change on each
          // read while source admission and the selected records stay the same.
          const selectedRefs = new Set(ordered.map(record => record.ref))
          const heads = rows.filter(row => selectedRefs.has(`atomic_unit:${row.id}`))
            .map(row => [row.head_id, row.head_version])
          return stableHash('atomic-text-read-v1', { records: projected, heads, query, originalSources, sourceState })
        }
        return stableHash('atomic-direct-read-v1', {records:projected,mailAddress,sourceState,
          policies:await Promise.all([...policies.values()]),heads:rows.map(row => [row.head_id,row.head_version]),omittedCount,
          rankingIdentity:ranking?.rankingIdentity ?? null,originalSources,
          ...(input.openWorkChatThreadId ? {openWorkChatThreadId:input.openWorkChatThreadId,excludedChatNoteCount} : {})})
      })
      input.signal?.throwIfAborted()
      const wordMatchScope = textFilter?.reason || countTopicWords || includePartialTextMatches ? {
        admittedIds: new Set([...admittedIds].filter(id => wordMatches.has(id))),
        decryptedRows: decryptedSearchRows,
        excludedWordMatches: rows.some(row => excludedTextIds.has(row.id) && !row.is_retracted_notice && hasWordMatch(row)),
      } : undefined
      if (classifyDevelopment) {
        sourceState.inactive_matching = developmentInactive.size
        if (beforeAction) sourceState.served = requestedSourceState === 'inactive' ? 'inactive' : 'active'
      }
      if (pageStarted !== undefined) {
        developmentPageBuildMs += performance.now() - pageStarted
        recordStepTiming('knowledge.atomic.rank_ms', developmentRankMs)
        recordStepTiming('knowledge.atomic.page_build_ms', developmentPageBuildMs)
      }
      if (literalBasis) {
        const orderedRefs = [...new Set(ordered.map(record => String(record.ref)))]
        const position = new Map(orderedRefs.map((ref, index) => [ref, index]))
        const refSet = new Set(orderedRefs)
        literalBasis.orderedRefs = orderedRefs
        literalBasis.heads = rows
          .map(row => [`atomic_unit:${row.id}`, row.head_id ?? null,
            row.head_version === undefined || row.head_version === null ? null : Number(row.head_version),
            row.exposure_state ?? null] as [string, string | null, number | null, string | null])
          .filter(head => refSet.has(head[0]))
          .sort((left, right) => (position.get(left[0])! - position.get(right[0])!)
            || String(left[1] ?? '').localeCompare(String(right[1] ?? ''))
            || (left[2] ?? -1) - (right[2] ?? -1)
            || String(left[3] ?? '').localeCompare(String(right[3] ?? '')))
        literalBasis.admissionFailures = Object.fromEntries(
          Object.entries(admissionFailures).sort(([left], [right]) => left.localeCompare(right)))
        literalBasis.rejectedRefs = rejectedRefs ? [...rejectedRefs].sort() : []
        if (literalBasis.grouping) {
          literalBasis.textMatches = Object.fromEntries(ordered.flatMap(record =>
            record.text_match ? [[String(record.ref), record.text_match] as const] : []))
          literalBasis.alsoRecordedAs = Object.fromEntries(ordered.flatMap(record =>
            Array.isArray(record.also_recorded_as)
              ? [[String(record.ref), record.also_recorded_as as Array<{ ref: string; observed_at: unknown }>] as const] : []))
          literalBasis.currentRefs = [...new Set(readable.filter(record => !record.lifecycle_notice)
            .map(record => String(record.ref)))]
          literalBasis.retractedNoticeCount = ordered.filter(record => String(record.status) === 'retracted').length
          literalBasis.supersededNoticeCount = ordered.filter(record =>
            record.lifecycle_notice === true && String(record.status) === 'superseded').length
        }
      }
      return { admittedIds, wordMatchScope, page: { records:projected, revision, sourceState,
        ...(embeddingCoverage ? { embeddingCoverage } : {}),
        examinedCount:versionChain?.size ?? examinedCount,omittedCount:versionChain ? withheldVersions : omittedCount,...(input.openWorkChatThreadId ? {excludedChatNoteCount} : {}),
        ...(aboutMeExclusions ? { aboutMeExclusions } : {}),
        participation:this.participation(participation),
        ...(serverPage ? {server_checkpoint:nextChange ? serverReadCheckpoint(changeClaims, nextChange) : null} : {}),
        ...(recentChanges ? { changesPage: { has_more:changesHasMore, examined_count:rows.length - rows.filter(row => contextOnly.has(row.id)).length, ...changeCounts,
          cursor:nextChange ? sealReadCursor({ ...changeClaims, position:nextChange }) : null } } : {}),
        originalSourceCandidates:originalSources.candidates,
        ...(classifyDevelopment ? { developmentInactiveMatching: developmentInactive.size } : {}),
        ...(developmentSimilarCount !== undefined ? { developmentSimilarCount } : {}),
        ...(selectedChatPage?.omitted.refs.length ? { developmentChatOmitted: selectedChatPage.omitted } : {}),
        ...(!readUnrelated && bindingUnrelated.size ? {
          developmentBindingUnrelated: { count: bindingUnrelated.size, afterRef: unrelatedCursor },
        } : {}),
        ...(selectedDevelopmentPage || nextDevelopmentRef ? { developmentPage: {
          ...(input.developmentBatch ? {
            orderedRefs: selectedDevelopmentPage?.orderedRefs,
            // A conflicting step in the accessible remainder is not a follow-up match.
            contextRefs: lotse ? lotse.ordered.slice(0, lotse.shown).map(row => String(row.ref)) : selectedDevelopmentPage?.orderedRefs,
          } : {}),
          remaining: developmentRemaining, nextRef: nextDevelopmentRef ?? undefined,
          oversizedRef: selectedDevelopmentPage?.oversizedRef,
          ...(lotse ? { mechanicalCount } : {}),
          ...(uncountedStages ? { uncounted_stages: uncountedStages } : {}),
        } } : {}),
        ...(textFilter && !developmentSemantic ? {textFilter} : {}),
        ...(input.includeVectorRanks ? { vectorRanks: semanticRanks } : {}),
        ...(rankingCoverage ? {ranking:rankingCoverage} : {}) } }
    }

    const project = async (...args: Parameters<typeof projectSteps>) => {
      const result = await projectSteps.call(this, ...args).next()
      if (!result.done) throw new Error('KNOWLEDGE_ORIGIN_GROUP_REQUIRED')
      return result.value
    }

    /** S43: protected values need their original ciphertext for admission. */
    const attachCandidatePayloads = async (trx: Transaction<Database>, rows: KnowledgeCandidate[]) => {
      const ids = rows.map(row => row.id)
      if (!ids.length) return
      const payloads = new Map((await readKnowledgePayloads(trx, input.tenantId, ids)).map(row => [String(row.id), row]))
      for (const row of rows) {
        const payload = payloads.get(String(row.id))
        if (!payload) throw new Error(row.encrypted ? 'KNOWLEDGE_ENCRYPTED_CANDIDATE_MISSING' : 'KNOWLEDGE_CANDIDATE_CONTENT_MISSING')
        Object.assign(row, payload, { payload_omitted: false, topic_fields: undefined, topic_pin_header: undefined })
      }
    }

    /** Fetch payloads only for this projection, once for each distinct admitted key. */
    const attachPagePayloads = async (trx: Transaction<Database>,
      page: { records: Array<Record<string, unknown>> }, admitted: ReadonlySet<string>) => {
      const window = developmentTextPage ? page.records.slice(developmentTextPage.offset,
        developmentTextPage.offset + developmentTextPage.size) : page.records
      const ids = window.flatMap(record => typeof record.ref === 'string' && record.ref.startsWith('atomic_unit:') && record.lifecycle_notice !== true
        ? [String(record.ref).slice('atomic_unit:'.length)] : [])
      if (!ids.length) return
      const requested = [...new Set(ids)]
      if (requested.some(id => !admitted.has(id))) throw new Error('KNOWLEDGE_PAGE_PAYLOAD_OUTSIDE_ADMISSION')
      const payloads = new Map((await readKnowledgePayloads(trx, input.tenantId, requested)).map(row => [String(row.id), row]))
      let protectedCodec: AtomicUnitPayloadRowCodec | undefined
      const plainCodec = new AtomicUnitPayloadRowCodec()
      for (const record of window) {
        if (typeof record.ref !== 'string' || !record.ref.startsWith('atomic_unit:') || record.lifecycle_notice === true) continue
        const id = String(record.ref).slice('atomic_unit:'.length)
        const row = payloads.get(id)
        if (!row) throw new Error(`KNOWLEDGE_PAGE_PAYLOAD_MISSING: ${id}`)
        const codec = row.value_ciphertext || row.qualifiers_ciphertext
          ? protectedCodec ??= new AtomicUnitPayloadRowCodec(new AtomicUnitPayloadCipherAdapter()) : plainCodec
        const payload = codec.decodePayload({
          tenantId: input.tenantId, workspaceKey: TENANT_WORKSPACE_KEY, recordId: id, recordKind: 'unit',
          schemaVersion: String(row.schema_version), qualifierSchemaVersion: String(row.qualifier_schema_version),
          valueType: String(row.value_type), sensitivity: String(row.sensitivity),
          hasObjectReference: Boolean(row.value_object_ref_id), row,
        })
        delete record.topic_wording_length
        if (!row.value_object_ref_id) record.value = payload.value ?? null
        record.qualifiers = payload.qualifiers
      }
    }

    // A replay of explicit references may use S9. The point checks still consult
    // every live parent, including independently resolved history and conflicts.
    // Action expansion must see every linked issue, so it never supplies an ID hint.
    const exact = developmentAction && !input.objectType && !input.objectId && !mailPerson && requestedSourceState === 'active'
      && !developmentAction.files.keys.length && !developmentAction.targets.length
      && !developmentAction.steps.length && !cursor && !input.question?.trim() && !unitVersions
      && beforeAction?.objects.every(object => object.type === 'object' && /^atomic_unit:[0-9a-f-]{36}$/iu.test(object.key))
      ? { tenantId: input.tenantId, ids: [...new Set([...developmentAction.atomicUnitIds,
          ...[...developmentReplayRefs].filter(ref => /^atomic_unit:[0-9a-f-]{36}$/iu.test(ref)).map(ref => ref.slice('atomic_unit:'.length))])] }
      : undefined
    const nonDevelopment = !developmentPackage && input.category !== 'dev' && !input.section && !recentChanges
      && !issuedSearchNoticeIds && !input.developmentRelevance && (questionProjection || (textSearch && !input.rankQuestion))
    // Keep an epoch build out of the question worker. A read-only borrowed
    // snapshot must never try to publish a new order.
    const shape: RankedShape | undefined = !querySearch || unitVersions || epochRows || recentChanges || input.section
      || input.bulkSubjectLineage || input.developmentSimilar || snapshot ? undefined
      : beforeAction ? developmentAction ? 'action' : 'hook'
      : questionProjection && input.knowledgePage ? 'chat'
      : input.knowledgePage && input.rankQuestion && !input.category && !input.memoryReceiver ? 'search' : undefined
    if (resume && (shape !== 'search' || resume.after !== input.knowledgePage?.offset))
      throw readCursorStaleError('knowledge_cursor', 'revision_changed')
    let committedSearch = resume
    const readRanked = async (kind: RankedShape): Promise<KnowledgeAtomicReadResult | null> => {
      const [ranking, reference] = await Promise.all([getRanking(), referenceRanking])
      const common = { tenantId: input.tenantId, userId: input.userId, sourceState: requestedSourceState,
        signal: input.signal, model: ranking?.embeddingProfile ?? reference?.embeddingProfile ??
          await this.knowledgeModel(input) }
      if (resume) common.model = { ...common.model, dimensions: resume.dimensions }
      const scope: KnowledgeReadScope = beforeAction ? { ...common, mode: 'hook', role: beforeAction.role }
        : kind === 'chat' ? { ...common, mode: 'chat', question: input.question!, receiver: input.memoryReceiver!,
          threadId: input.memoryThreadId!, referenceScope: input.referenceScope }
        : { ...common, mode: 'search', openWorkChatThreadId: input.openWorkChatThreadId }

      let actionPriorities: KnowledgeSelectors['actions']
      let mandatory: Map<string, number> | undefined
      const configurePage = async (trx: Transaction<Database>) => {
        const remainingMs = deadline === undefined ? undefined : Math.min(15_000, Math.floor(deadline - performance.now()))
        if (remainingMs !== undefined && remainingMs <= 0) throw expiredBeforeRead
        await configureKnowledgeRead(trx, Math.min(getEvidenceResearchStatementTimeoutMs(), remainingMs ?? 30_000), remainingMs)
      }
      if (kind === 'search' && !committedSearch) {
        committedSearch = await this.db.transaction().setIsolationLevel('repeatable read').execute(async trx => {
          await configurePage(trx)
          return prepareKnowledgeSearchOrder(trx, scope, { question: input.question!, ranking: ranking ?? undefined },
            input.knowledgePage!.offset)
        })
        const { epoch, digest, group } = committedSearch
        input.onSearchOrder?.(committedSearch, stableHash('knowledge-ranked-v1', [epoch, digest, group]))
      }
      const searchPosition = committedSearch
      const fetch = async (position?: KnowledgePosition): Promise<KnowledgeAtomicReadResult> => {
        input.signal?.throwIfAborted()
        return this.db.transaction().setIsolationLevel('repeatable read').execute(async trx => {
          await configurePage(trx)
          // A continuation owns a fresh snapshot, including source policies.
          pageDecisions.clear()
          rules = undefined
          // Validate the request header and load only this ordinal window
          // before subject expansion. Each hydration still uses live admission.
          const savedPage = searchPosition ? await readRankedKnowledgePage(trx, scope,
            { question: input.question! }, searchPosition, { size: input.knowledgePage!.size }) : undefined
          const subject = await resolveSubject(trx)
          if (!subject) throw new Error('KNOWLEDGE_VIEW_UNAVAILABLE')
          const selectors: KnowledgeSelectors = {
            question: input.question ?? '', reference: input.questionReference, objects: beforeAction?.objects,
            lexicalQuestion: beforeAction ? subject.candidateQuery.query : undefined,
            ranking: ranking ?? undefined, referenceRanking: reference,
            ...(developmentAction ? { exactAction: {
              subjects: [...subject.actionRefs.keys()].sort(), units: [...subject.linkedUnitIds].sort(),
            } } : {}),
          }
          const hydrate = async (part: RankedPage, selectActions = false) => {
            const bundle = await readKnowledgePageBundle(trx, {
              ...scope, epoch: part.position.epoch, nonDevelopment: !developmentPackage && !beforeAction,
            }, part.rows)
            if (beforeAction && !developmentAction) {
              const byId = new Map(bundle.rows.map(row => [row.id, row]))
              for (let i = 0; i < part.rows.length; i++) {
                const row = byId.get(part.rows[i]!.id)
                if (row) Object.assign(row, {
                  lexical_score: 1 / (60 + Number(part.rows[i]!.ordinal)),
                  lexical_word_match: true,
                })
              }
            }
            const projection = await prepareProjection(trx, { rows: bundle.rows, next: null }, false, true)
            const roots = new Set(bundle.rows.map(row => row.id))
            const dependencies = [...projection.unitIds].filter(id => !roots.has(id))
            const extra = dependencies.length
              ? await readLineage(trx, input, dependencies, true, !beforeAction && !questionProjection, actionPoint)
              : { aboutLinksByUnit: new Map(), lineage: [] }
            const { page } = await project(trx, subject, projection, {
              aboutLinksByUnit: extra.aboutLinksByUnit, lineage: bundle.lineage.concat(extra.lineage) },
              undefined, undefined, false, false, { ...part, selectActions, mandatory })
            return page
          }
          if (packageAction) {
            if (!actionPriorities) {
              const actionPage = await readRankedKnowledgePage(trx, scope, { question: selectors.question,
                exactAction: { subjects: [...subject.actionRefs.keys()].sort(), units: [...subject.linkedUnitIds].sort() },
              }, undefined, { size: Infinity })
              const actionRows = await hydrate(actionPage, true)
              actionPriorities = actionRows.records.flatMap(row => typeof row.action_rank === 'number'
                ? [{ id: String(row.ref).slice('atomic_unit:'.length), rank: row.action_rank }] : [])
            }
            selectors.actions = actionPriorities
          }
          const after = !developmentAction && developmentPage?.afterRef
          if (after && !/^atomic_unit:[0-9a-f-]{36}$/iu.test(after)) throw readCursorStaleError('after_ref', 'malformed')
          const group = developmentAction ? 'primary' : readUnrelated ? 'other'
            : requestedSourceState === 'inactive' ? 'inactive' : 'primary'
          const pageRequest = {
            size: developmentAction ? Infinity : input.knowledgePage?.size ?? 50,
            offset: input.knowledgePage?.offset, afterId: after ? after.slice('atomic_unit:'.length) : undefined,
            group,
          } as const
          nextStage('candidates')
          let ranked = savedPage ?? await readRankedKnowledgePage(trx, scope, selectors, position, pageRequest)
          if (!searchPosition && requestedSourceState === 'auto' && !ranked.counts.primary && ranked.counts.inactive) {
            ranked = await readRankedKnowledgePage(trx, scope, selectors, undefined, { ...pageRequest, group: 'inactive' })
          }
          const revision = stableHash('knowledge-ranked-v1', [ranked.position.epoch, ranked.position.digest, ranked.group])
          if (kind === 'chat' && !position) {
            mandatory = new Map(ranked.required.map(row => [row.ordinal, row.priority!]))
          }
          const page = await hydrate(ranked)
          // S25: the recorded fresh set is admitted live and shown in front of
          // the ranked page. Only entries with a word relation to the question
          // take a slot; the tail of the ranked page moves to the next cursor
          // so nothing is lost. The rest is an exact count.
          const fresh = input.question?.trim() && ranked.fresh.length && (kind === 'chat' || kind === 'search')
            ? await this.freshKnowledgeOverlay(trx, { ...input, rankQuestion: false, includeVectorRanks: false },
              ranked.fresh)
            : undefined
          if (kind === 'chat' && !position) {
            const byOrdinal = new Map(ranked.rows.map((row, i) => [row.ordinal, page.records[i]!]))
            const missing = ranked.required.filter(row => !byOrdinal.has(row.ordinal))
            if (missing.length) {
              const additional = await hydrate({ ...ranked, rows: missing })
              missing.forEach((row, i) => byOrdinal.set(row.ordinal, additional.records[i]!))
            }
            // After model latency, even a zero-row result needs a current count.
            const actor = getDatabaseTenantContext()
            const position = ranked.position
            page.validateQuestionOrder = async () => {
              const caller = getDatabaseTenantContext()
              if (!actor || caller?.tenantId !== actor.tenantId || caller?.userId !== actor.userId)
                throw new Error('KNOWLEDGE_POSITION_STALE')
              await runWithDatabaseTenantContext(actor, () => withIndependentDatabaseConnectionScope(() =>
                executeReadOnlyDatabaseTransaction(this.db, async current => {
                  await readKnowledgeRemainders(current, scope, selectors, position)
                }, 'repeatable read')))
            }
            page.questionOrder = { epoch: ranked.position.epoch, digest: ranked.position.digest,
              scopeDigest: ranked.scopeDigest, total: ranked.counts.primary }
            page.requiredRecords = ranked.required.map(row => byOrdinal.get(row.ordinal)!)
          }
          let freshShown = 0
          if (fresh && !position && ranked.freshMoved.length) {
            // A stored row whose unit changed after the build leaves the order
            // window. Its slot takes the live admitted version of the same unit;
            // a unit that no longer passes admission stays out and the exact
            // count names it, so nothing forbidden and nothing stale goes out.
            const replaced = ranked.freshMoved.flatMap(id => fresh.byId.get(id) ?? [])
            const extra = fresh.records.filter(record => !replaced.includes(record))
            page.records = [...replaced, ...extra, ...page.records].slice(0, ranked.rows.length + replaced.length)
            freshShown = replaced.length
          }
          if (fresh && (freshShown || fresh.withoutWords || ranked.freshFromOrder)) {
            page.freshBlock = { keys: ranked.fresh.length, shown: freshShown, without_words: fresh.withoutWords,
              from_order: ranked.freshFromOrder }
          }
          if (!beforeAction) {
            page.sourceState = { served: ranked.group === 'inactive' ? 'inactive' : 'active',
              inactive_matching: ranked.counts.inactive, inactive_total: null, inactive_total_status: 'not_computed' }
            if (searchPosition) {
              page.searchPosition = searchPosition
              if (resume && page.ranking) {
                page.ranking.semanticAvailable = resume.dimensions > 0
                if (!page.ranking.semanticAvailable)
                  page.ranking.limitations.push('Semantic ranking was unavailable when this order was created.')
              }
            }
            page.revision = revision
            page.examinedCount = ranked.counts.searched
            page.rankedWindow = { offset: ranked.position.after - ranked.rows.length, total: ranked.counts[ranked.group],
              searched: ranked.counts.searched, withoutVector: ranked.counts.withoutVector }
            const next = ranked.next
            if (next && kind === 'chat') {
              const actor = getDatabaseTenantContext()
              page.nextRankedPage = async () => {
                const caller = getDatabaseTenantContext()
                if (!actor || caller?.tenantId !== actor.tenantId || caller?.userId !== actor.userId)
                  throw new Error('KNOWLEDGE_POSITION_STALE')
                try {
                  return await runWithDatabaseTenantContext(actor, () => withIndependentDatabaseConnectionScope(() => fetch(next)))
                } catch (error) {
                  if (isEpochMismatch(error)) reportKnowledgeShadowMismatch(kind, scope)
                  // Never splice a different generation into the delivered prefix.
                  throw error
                }
              }
            }
            return page
          }
          if (developmentAction) return page
          const total = ranked.counts[ranked.group]
          const start = ranked.position.after - ranked.rows.length
          const ordered = [...page.records]
          let window = developmentPage ? pageDevelopmentCandidates(ordered, { ...developmentPage, afterRef: undefined }) : null
          // The SQL fetch size is not a result limit. Continue until the real
          // transport boundary, including the case where every line fits.
          while (ranked.next && (!window || (!window.remaining && !window.oversizedRef))) {
            ranked = await readRankedKnowledgePage(trx, scope, selectors, ranked.next, { size: pageRequest.size })
            const more = await hydrate(ranked)
            ordered.push(...more.records)
            if (developmentPage) window = pageDevelopmentCandidates(ordered, { ...developmentPage, afterRef: undefined })
          }
          page.revision = revision
          page.examinedCount = ranked.counts.searched
          page.developmentInactiveMatching = ranked.counts.inactive
          if (page.sourceState) page.sourceState.inactive_matching = ranked.counts.inactive
          if (ranked.counts.other && !readUnrelated && requestedSourceState !== 'inactive')
            page.developmentBindingUnrelated = { count: ranked.counts.other, afterRef: unrelatedCursor }
          if (window) {
            page.records = window.records
            const remaining = total - start - window.records.length
            if (window.orderedRefs.length !== ordered.length) throw new Error('KNOWLEDGE_BINDING_MISMATCH')
            const ref = String(window.records.at(-1)?.ref)
            page.developmentPage = { total, remaining, oversizedRef: window.oversizedRef,
              nextRef: remaining ? readUnrelated ? unrelatedCursor + ':' + ref : ref : undefined,
              contextRefs: [...new Set([...window.orderedRefs, ...await pendingKnowledgeRefs(trx, ranked, input.pendingRefs ?? [])])] }
          } else if (input.developmentChatPage) {
            const packed = input.developmentChatPage(ordered, remainderCursor)
            page.records = packed.records
            if (packed.omitted.refs.length) page.developmentChatOmitted = packed.omitted
            if (packed.nextRef) page.developmentPage = { remaining: packed.omitted.refs.length, nextRef: packed.nextRef }
          } else page.records = ordered
          return page
        })
      }
      try {
        return await fetch(searchPosition)
      } catch (error) {
        if (isEpochMismatch(error)) reportKnowledgeShadowMismatch(kind, scope)
        // A ready epoch is still read. Without one the caller takes the canonical read.
        // A read never starts a build: it occupies Core for minutes and ongoing writes void it.
        throw error
      }
    }
    let previous: VisibilitySettings | undefined
    const appendTextFilterLimitations = async (
      trx: Transaction<Database>, page: KnowledgeAtomicReadResult,
      scope: Awaited<ReturnType<typeof project>>['wordMatchScope'],
      recount: () => Promise<Awaited<ReturnType<typeof project>>>,
    ): Promise<KnowledgeAtomicReadResult> => {
      if (!page.textFilter || (!page.textFilter.reason && !countTopicWords)) return page
      if (developmentQuestion && !openTopic) {
        page.ranking ??= { semanticAvailable: false, indexedCount: 0, eligibleCount: 0, limitations: [] }
        page.ranking.limitations.push('Identifier search only. Individual words were not checked separately. Do not infer their absence.')
        return page
      }
      let currentScope = scope
      if (currentScope?.excludedWordMatches) {
        // Live partial hits normally need no source projection. A zero result can count
        // them only after the same admission as the original query, in this snapshot.
        currentScope = (await recount()).wordMatchScope
      }
      const words = await readKnowledgeSearchWordCounts(trx, input.tenantId, page.textFilter.text,
        currentScope?.admittedIds ?? new Set<string>(), currentScope?.decryptedRows ?? [])
      if (words.length) {
        const counts = words.map(({ word, match_count }) => `${JSON.stringify(word)} ${match_count}`).join(', ')
        const line = countTopicWords
          ? `${page.textFilter.anyWord ? 'No admitted all-word match among current assertions in this scope. The search continued with individual terms.' : 'Showing all-word matches.'} Each word alone: ${counts}. Counts cover only assessed records in the admitted ${page.sourceState?.served} scope. Do not infer general absence.`
          : `All ${words.length} words together: 0 direct matches in ${page.examinedCount} examined. Each word alone: ${counts}. Zero for all words together establishes neither absence of the content nor of a single word; search again with the words that match.`
        page.ranking ??= { semanticAvailable: false, indexedCount: 0, eligibleCount: 0, limitations: [] }
        page.ranking.limitations.push(line)
      }
      return page
    }
    const readSnapshot = async (trx: Transaction<Database>) => {
      input.signal?.throwIfAborted()
      const remainingMs = deadline === undefined ? undefined : Math.min(15_000, Math.floor(deadline - performance.now()))
      const statementTimeoutMs = Math.min(getEvidenceResearchStatementTimeoutMs(), remainingMs ?? 30_000)
      if (remainingMs !== undefined && remainingMs <= 0) throw expiredBeforeRead
      if (!snapshot) await configureKnowledgeRead(trx, statementTimeoutMs, remainingMs)
      if (querySearch || devObject || snapshot) {
        const search = nonDevelopment && textSearch && !input.rankQuestion && !exact && !unitVersions
          && requestedSourceState === 'active' && !input.developmentUnitIds
        const mode = recentChanges?.unitRefs || issuedSearchNoticeIds ? 'scalar' : search ? 'search' : 'bulk'
        previous = actionPoint ? await setPageVisibility(trx, 'point')
          : await setPageVisibility(trx, mode, nonDevelopment, exact)
      }
      const subject = await resolveSubject(trx)
      if (!subject) { await getRanking(); return null }
      nextStage('candidates')
      const versionChain = unitVersions?.includeHistory
        ? await readVersionChain(trx, input.tenantId, unitVersions.unitRefs[0]!.slice('atomic_unit:'.length))
        : undefined
      const candidateQuery = versionChain ? {
        ...subject.candidateQuery,
        input: { ...input, recentChanges: { unitRefs: [...versionChain.keys()].map(id => `atomic_unit:${id}`) } },
      } : subject.candidateQuery
      // Both inactive-census passes use the same snapshot and sender cutoff.
      let cutoff: Promise<Date | null> | undefined
      const readSharedCutoff = () => (cutoff ??= readChatSenderCutoff(trx))
      let deliveryGap: string | null = null
      const reportGap = (page: KnowledgeAtomicReadResult) => {
        if (!deliveryGap) return
        page.ranking ??= { semanticAvailable: false, indexedCount: 0, eligibleCount: 0, limitations: [] }
        page.ranking.limitations.push(`Knowledge delivery index: ${deliveryGap}. Used the complete canonical reader.`)
      }
      const topicPrefix = beforeAction?.objects.length === 0
      const topic = Boolean(topicPrefix && querySearch && !recentChanges && !unitVersions && !input.developmentReplayRefs)
      if (input.developmentBatch && topicPrefix && !snapshot) {
        // This unranked read has no epoch. Recheck the same active membership
        // enforced by knowledge_read_epoch_v1 RLS on every ranked page.
        const membership = await sql`
          SELECT 1 FROM public.user_roles u JOIN public.user_profiles p USING (tenant_id, user_id)
          WHERE u.tenant_id = public.app_current_tenant_id() AND u.tenant_id = ${SARA_OWNER_TENANT_ID}::uuid
            AND u.user_id = public.app_current_user_id() AND u.role = public.app_current_tenant_role() AND p.is_active AND NOT public.app_is_platform_admin()
        `.execute(trx)
        if (!membership.rows.length) return null
      }
      const batchFirst = input.developmentBatch && topic && cursor === undefined
      if ((!input.developmentBatch || batchFirst) && !developmentAction && developmentPage && !readUnrelated && requestedSourceState !== 'inactive' && cursor !== remainderCursor) {
        // A signed batch cursor needs the complete admitted order on page one.
        // Reuse indexed binding ranks without restricting the scan to binding rows.
        const prefixQuery = batchFirst ? { ...candidateQuery, developmentTopicFirstPage: true }
          : { ...candidateQuery, developmentPrefixOnly: topicPrefix ? 'topic' as const : true as const }
        let prefix: KnowledgeCandidates
        if (topic) {
          const delivery = await readKnowledgeDeliveryIndex(trx, prefixQuery)
          deliveryGap = delivery.gap
          prefix = delivery.candidates
        } else {
          prefix = await timeStepAwait('knowledge.atomic.heads_ms', () => readKnowledgeCandidates(trx, prefixQuery))
        }
        // A conflict can need a different side to satisfy the existing admission rules.
        if (batchFirst || !prefix.rows.some(row => row.exposure_state === 'contested')) {
          if (topic) {
            const doorOrders = beforeAction && !developmentAction && !input.developmentBatch
            if (deliveryGap === null && candidateQuery.query && !doorOrders) await timeStepAwait('knowledge.atomic.vocabulary_match_ms',
              () => rankTopicPrefix(trx, batchFirst ? prefix.rows.filter(row => row.binding_candidate) : prefix.rows, candidateQuery.query))
            if (!batchFirst) await attachCandidatePayloads(trx, prefix.rows.filter(row => row.encrypted))
          }
          const projection = await prepareProjection(trx, prefix, !batchFirst)
          const { page } = await project(trx, subject, projection, undefined, versionChain, readSharedCutoff, false, topic && !batchFirst)
          reportGap(page)
          // Continue in the full order once the cursor reaches the end of the admitted prefix.
          if (batchFirst || (page.developmentPage && (!cursor || page.records.length))) return page
        }
      }
      const rankOnly = directSentence ? 'sentence' as const : developmentTextPage ? true as const : undefined
      const request = rankOnly ? { ...candidateQuery, developmentTextRankOnly: rankOnly } : candidateQuery
      let result: KnowledgeCandidates
      const fullTopic = Boolean(beforeAction?.objects.length === 0 && developmentPage && candidateQuery.query
        && !recentChanges && !unitVersions && !input.developmentReplayRefs)
      if (fullTopic || (directSentence && isDevelopmentOwner(input))) {
        const delivery = await readKnowledgeDeliveryIndex(trx, request)
        deliveryGap = delivery.gap
        result = delivery.candidates
      } else {
        result = await timeStepAwait('knowledge.atomic.heads_ms', () => readKnowledgeCandidates(trx, request))
      }
      const history = fullTopic && requestedSourceState === 'inactive' && deliveryGap === null
      // The window census used bulk visibility. Every subsequent change-page
      // lookup now has its exact keys, including any independently resolved context.
      if (recentChanges?.development && !recentChanges.unitRefs) await setPageVisibility(trx, 'point')
      if (rankOnly || history) await attachCandidatePayloads(trx, result.rows.filter(row => row.encrypted))
      let projection = await prepareProjection(trx, result)
      if (history) await attachCandidatePayloads(trx, [...projection.developmentCandidates.values()].filter(row => !row.encrypted))
      let projected = await project(trx, subject, projection, undefined, versionChain, readSharedCutoff)
      // The direct count can include a supersession notice. A notice alone does not
      // establish an active hit or support skipping the inactive census.
      if (result.textPopulation?.inactiveCensus === false && (projected.page.sourceState?.served === 'inactive'
        || projected.page.textFilter?.directMatchCount === 0 || !projected.page.records.some(record =>
          !record.lifecycle_notice && (record.text_match as { kind?: string } | undefined)?.kind === 'direct'))) {
        const counted = await timeStepAwait('knowledge.atomic.heads_ms', () =>
          readKnowledgeCandidates(trx, { ...candidateQuery, forceInactiveCensus: true }))
        projection = await prepareProjection(trx, counted)
        projected = await project(trx, subject, projection, undefined, versionChain, readSharedCutoff)
        recordStepTiming('knowledge.atomic.inactive_census', 2)
      } else if (result.textPopulation) {
        recordStepTiming('knowledge.atomic.inactive_census', result.textPopulation.inactiveCensus ? 1 : 0)
      }
      if (developmentTextPage) await attachPagePayloads(trx, projected.page, projected.admittedIds)
      const { page } = projected
      reportGap(page)
      return appendTextFilterLimitations(trx, page, projected.wordMatchScope,
        () => project(trx, subject, projection, undefined, versionChain, readSharedCutoff, true))
    }
    /** DB-PERF SLICE A: complete admitted order/count basis for the Development
     * literal search. Same candidate/head/lifecycle/source-admission/contested and
     * ordering rules as the full projection, without lineage/object-link/reference
     * or plain payload output for all matches. The Lead/Chat page-first adapter
     * loads detail only for the requested page window. */
    const readLiteralBasisSnapshot = async (trx: Transaction<Database>, pageRequest?: { offset: number; size: number }):
      Promise<KnowledgeDevelopmentLiteralBasis | KnowledgeDevelopmentLiteralPage> => {
      input.signal?.throwIfAborted()
      const remainingMs = deadline === undefined ? undefined : Math.min(15_000, Math.floor(deadline - performance.now()))
      const statementTimeoutMs = Math.min(getEvidenceResearchStatementTimeoutMs(), remainingMs ?? 30_000)
      if (remainingMs !== undefined && remainingMs <= 0) throw expiredBeforeRead
      if (!snapshot) await configureKnowledgeRead(trx, statementTimeoutMs, remainingMs)
      const previous = await setPageVisibility(trx, 'bulk', nonDevelopmentVisibility(), undefined)
      try {
        const subject = await resolveSubject(trx)
        if (!subject) throw new Error('KNOWLEDGE_VIEW_UNAVAILABLE')
        const candidate = subject.candidateQuery
        if (!candidate.developmentLiteral || !querySearch || aboutMe || recentChanges || input.category !== 'dev'
          || input.developmentRelevance || input.rankQuestion || issuedSearchNoticeIds || input.openWorkChatThreadId
          || input.section === 'sources' || unitVersions || epochRows || input.developmentReplayRefs?.length
          || input.developmentPage || input.developmentChatPage || input.developmentBatch || input.pendingRefs?.length
          || input.developmentFastPath === false)
          throw new Error('DEVELOPMENT_LITERAL_BASIS_ROUTE_REQUIRED')
        const delivery = pageRequest ? await readKnowledgeRevision(trx, { tenantId: input.tenantId, userId: input.userId }) : undefined
        const hybridRankingIdentity = developmentLiteralHybrid ? (await getRanking())?.rankingIdentity : undefined
        const cacheParts: DevelopmentLiteralBasisCacheKey | undefined = pageRequest && delivery ? {
          tenantId: input.tenantId, userId: input.userId, query: candidate.query,
          sourceState: String(requestedSourceState ?? 'active'),
          revision: [delivery.source_revision, delivery.policy_revision, delivery.format_version,
            delivery.next_boundary ?? '', delivery.tenant_role].join('|'),
          ...(hybridRankingIdentity ? { rankingIdentity: hybridRankingIdentity } : {}),
        } : undefined
        const basisCache = cacheParts ? getDevelopmentLiteralBasisCache() : undefined
        let cached: DevelopmentLiteralBasisSnapshot | undefined = basisCache && cacheParts
          ? await basisCache.get(cacheParts) : undefined
        if (cached) {
          const expectedBasis = developmentLiteralBasisRevision({ query: cached.query, sourceState: cached.sourceState,
            orderedRefs: cached.orderedRefs, heads: cached.heads, admissionFailures: cached.admissionFailures })
          const expectedCursor = developmentLiteralBasisRevision({ query: cached.query, sourceState: cached.sourceState,
            orderedRefs: cached.orderedRefs, heads: cached.heads, admissionFailures: cached.admissionFailures,
            detail: { textFilter: cached.textFilter, textMatches: cached.textMatches ?? {},
              alsoRecordedAs: cached.alsoRecordedAs ?? {}, currentRefs: cached.currentRefs ?? [],
              noticeCounts: cached.noticeCounts, ranking: cached.ranking ?? null,
              deliveryRevision: cacheParts?.revision ?? null } })
          if (cached.query !== candidate.query || cached.total !== cached.orderedRefs.length
            || expectedBasis !== cached.basisRevision || typeof cached.cursorRevision !== 'string'
            || expectedCursor !== cached.cursorRevision) {
            if (basisCache && cacheParts) await basisCache.delete(cacheParts)
            cached = undefined
          }
        }
        const exactLiteralRows = async (ids: readonly string[]): Promise<KnowledgeCandidates['rows']> => {
          if (!ids.length) return []
          // Same Development literal candidate SQL/columns as the basis, but
          // restricted to the requested ids: historical notices, lifecycle,
          // assessment and payload columns keep their full projection meaning.
          const exact = { ...candidate, input: { ...candidate.input, recentChanges: undefined },
            developmentFastPath: false as const, developmentSearchSeed: [...ids] }
          delete (exact as { developmentLiteral?: unknown }).developmentLiteral
          delete (exact as { developmentTextRankOnly?: unknown }).developmentTextRankOnly
          const result = await readKnowledgeCandidates(trx, exact)
          return result.rows
        }
        const exactPageRows = async (refs: readonly string[]): Promise<KnowledgeCandidates['rows']> => {
          const ids = refs.map(ref => ref.startsWith('atomic_unit:') ? ref.slice('atomic_unit:'.length) : ref)
          const rows = await exactLiteralRows(ids)
          const groups = new Set(rows.map(row => row.contradiction_group_id)
            .filter((group): group is string => typeof group === 'string'))
          if (groups.size) {
            const peerRows = await sql<{ id: string }>`SELECT DISTINCT current_unit_id AS id
              FROM public.atomic_unit_head WHERE tenant_id=${input.tenantId}::uuid
                AND workspace_key=${TENANT_WORKSPACE_KEY}::uuid AND label_key LIKE 'dev.%'
                AND contradiction_group_id = ANY(${[...groups]}::uuid[])
                AND current_unit_id IS NOT NULL`.execute(trx)
            const extra = [...new Set(peerRows.rows.map(row => row.id))].filter(id => !ids.includes(id))
            if (extra.length) rows.push(...await exactLiteralRows(extra))
          }
          return rows
        }
        const hydrateFromPool = async (pool: KnowledgeCandidates['rows'], refs: readonly string[],
          textMatches: ReadonlyMap<string, unknown>,
          alsoRecordedAs: ReadonlyMap<string, readonly { ref: string; observed_at: unknown }[]>,
          currentRefs: ReadonlySet<string>) => {
          const wanted = new Set(refs)
          const requested = pool.filter(row => wanted.has(`atomic_unit:${row.id}`))
          const groups = new Set(requested.map(row => row.contradiction_group_id)
            .filter((group): group is string => typeof group === 'string'))
          const subsetRows = pool.filter(row => wanted.has(`atomic_unit:${row.id}`)
            || (typeof row.contradiction_group_id === 'string' && groups.has(row.contradiction_group_id)))
          const subset = { rows: subsetRows, next: null } as KnowledgeCandidates
          const subsetProjection = await prepareProjection(trx, subset)
          const { page: pageResult } = await project(trx, subject, subsetProjection, undefined, undefined,
            undefined, false, false, undefined, undefined, refs, textMatches, alsoRecordedAs, currentRefs)
          const byRef = new Map(pageResult.records.map(record => [String(record.ref), record]))
          const records = refs.flatMap(ref => {
            const record = byRef.get(ref)
            return record ? [record as Record<string, unknown> & { ref: string }] : []
          })
          if (records.length !== refs.length) throw new Error('DEVELOPMENT_LITERAL_PAGE_RECORD_MISSING')
          return records
        }
        if (cached) {
          const basis: KnowledgeDevelopmentLiteralBasis = {
            orderedRefs: cached.orderedRefs, total: cached.total, examined: cached.examined, omitted: cached.omitted,
            textFilter: cached.textFilter, query: cached.query, sourceState: cached.sourceState,
            heads: cached.heads, admissionFailures: cached.admissionFailures, rejectedRefs: cached.rejectedRefs,
          }
          const revision = cached.cursorRevision
          const textMatches = new Map(Object.entries(cached.textMatches ?? {}))
          const alsoRecordedAs = new Map(Object.entries(cached.alsoRecordedAs ?? {}))
          const currentRefs = new Set(cached.currentRefs ?? [])
          const hydrate = async (refs: readonly string[]) => {
            const records = await hydrateFromPool(await exactPageRows(refs), refs, textMatches, alsoRecordedAs, currentRefs)
            return { records, rejected: [] as string[] }
          }
          const paged = pageRequest!.offset > basis.orderedRefs.length
            ? { records: [] as Array<Record<string, unknown> & { ref: string }>, total: basis.total, next: null,
              remaining: 0, rejected: [] as string[] }
            : await readDevelopmentLiteralPageBasis<Record<string, unknown> & { ref: string }>({
              basis: { ...basis, revision }, offset: pageRequest!.offset, size: pageRequest!.size, admit: hydrate,
            })
          return {
            basis, revision, offset: pageRequest!.offset, size: pageRequest!.size,
            records: paged.records as Array<Record<string, unknown>>,
            total: paged.total, nextOffset: paged.next?.offset ?? null, remaining: paged.remaining,
            rejected: paged.rejected,
            ...(cached.ranking ? { ranking: cached.ranking } : {}), noticeCounts: cached.noticeCounts,
          }
        }
        const result = await timeStepAwait('knowledge.atomic.heads_ms', () =>
          readKnowledgeCandidates(trx, { ...candidate, developmentLiteralBasis: true as const }))
        if (pageRequest) await attachCandidatePayloads(trx, result.rows)
        const projection = await prepareProjection(trx, result)
        const sink: DevelopmentLiteralBasisSink = pageRequest ? { grouping: true } : {}
        const { page, wordMatchScope } = await project(trx, subject, projection, undefined, undefined, undefined,
          false, false, undefined, sink)
        const orderedRefs = sink.orderedRefs ?? []
        const basis: KnowledgeDevelopmentLiteralBasis = {
          orderedRefs, total: orderedRefs.length,
          examined: page.examinedCount, omitted: page.omittedCount,
          textFilter: page.textFilter, query: candidate.query, sourceState: page.sourceState,
          heads: sink.heads ?? [],
          admissionFailures: sink.admissionFailures ?? {
            incomplete_assertion: 0, unavailable_required_reference: 0,
            source_policy_or_lineage: 0, incomplete_conflict: 0,
          },
          rejectedRefs: sink.rejectedRefs ?? [],
        }
        if (!pageRequest) return basis
        const rankingPage = await appendTextFilterLimitations(trx, page, wordMatchScope,
          () => project(trx, subject, projection, undefined, undefined, undefined, true, false, undefined, {}))
        const revision = developmentLiteralBasisRevision({
          query: basis.query, sourceState: basis.sourceState, orderedRefs: basis.orderedRefs,
          heads: basis.heads.map(head => [head[0], head[1], head[2], head[3]] as const),
          admissionFailures: basis.admissionFailures,
        })
        const noticeCounts = { retracted: sink.retractedNoticeCount ?? 0, superseded: sink.supersededNoticeCount ?? 0 }
        const detailBinding = {
          textFilter: basis.textFilter, textMatches: sink.textMatches ?? {},
          alsoRecordedAs: sink.alsoRecordedAs ?? {}, currentRefs: sink.currentRefs ?? [],
          noticeCounts, ranking: rankingPage.ranking ?? null, deliveryRevision: cacheParts?.revision ?? null,
        }
        const cursorRevision = developmentLiteralBasisRevision({
          query: basis.query, sourceState: basis.sourceState, orderedRefs: basis.orderedRefs,
          heads: basis.heads.map(head => [head[0], head[1], head[2], head[3]] as const),
          admissionFailures: basis.admissionFailures, detail: detailBinding,
        })
        const textMatches = new Map(Object.entries(sink.textMatches ?? {}))
        const alsoRecordedAs = new Map(Object.entries(sink.alsoRecordedAs ?? {}))
        const currentRefs = new Set(sink.currentRefs ?? [])
        const hydrate = async (refs: readonly string[]) => {
          const records = await hydrateFromPool(result.rows, refs, textMatches, alsoRecordedAs, currentRefs)
          return { records, rejected: [] as string[] }
        }
        const paged = pageRequest.offset > basis.orderedRefs.length
          ? { records: [] as Array<Record<string, unknown> & { ref: string }>, total: basis.total, next: null,
            remaining: 0, rejected: [] as string[] }
          : await readDevelopmentLiteralPageBasis<Record<string, unknown> & { ref: string }>({
            basis: { ...basis, revision: cursorRevision }, offset: pageRequest.offset, size: pageRequest.size, admit: hydrate,
          })
        const pageResult = {
          basis, revision: cursorRevision, offset: pageRequest.offset, size: pageRequest.size,
          records: paged.records as Array<Record<string, unknown>>,
          total: paged.total, nextOffset: paged.next?.offset ?? null, remaining: paged.remaining,
          rejected: paged.rejected,
          ...(rankingPage.ranking ? { ranking: rankingPage.ranking } : {}),
          noticeCounts: { retracted: sink.retractedNoticeCount ?? 0, superseded: sink.supersededNoticeCount ?? 0 },
        }
        if (basisCache && cacheParts) {
          await basisCache.set(cacheParts, {
            ...basis, schema: 1, basisRevision: revision, cursorRevision,
            textMatches: sink.textMatches ?? {}, alsoRecordedAs: sink.alsoRecordedAs ?? {},
            currentRefs: sink.currentRefs ?? [], noticeCounts: pageResult.noticeCounts,
            ...(rankingPage.ranking ? { ranking: rankingPage.ranking } : {}),
          })
        }
        return pageResult
      } finally {
        await restoreVisibility(trx, previous)
      }
    }
    const nonDevelopmentVisibility = () => !developmentPackage && input.category !== 'dev' && !input.section && !recentChanges
      && !issuedSearchNoticeIds && !input.developmentRelevance
    const readMeasuredSnapshot = (trx: Transaction<Database>) => beforeAction
      ? timeStepAwait('knowledge.atomic.snapshot_ms', () => readSnapshot(trx))
      : readSnapshot(trx)
    const readBorrowed = async (trx: Transaction<Database>) => {
      let completed = false
      try {
        const result = await readMeasuredSnapshot(trx)
        completed = true
        return result
      } finally {
        if (previous) {
          if (completed) await restoreVisibility(trx, previous)
          else await restoreVisibility(trx, previous).catch(() => undefined)
        }
      }
    }
    const handleReadTimeout = async (error: unknown): Promise<never> => {
      // The server can close its transaction just before the adapter timer fires.
      // Let the existing deadline envelope describe the incomplete read.
      const signal = input.signal
      const databaseDeadline = deadline !== undefined && signal && (error === expiredBeforeRead || isPostgresTransactionTimeout(error))
      if (databaseDeadline) {
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
      }
      if (deadline !== undefined && signal?.aborted && signal.reason?.name === 'TimeoutError') recordKnowledgeReadDeadline()
      if (databaseDeadline) signal.throwIfAborted()
      throw error
    }
    const readTransaction = () => timeStepAwait('read_source.knowledge.atomic_read', () => (
      snapshot ? readBorrowed(snapshot)
        : executeReadOnlyDatabaseTransaction(this.db, readBorrowed, 'repeatable read',
          { watchForTransactionTimeout: deadline !== undefined })
    ).catch(handleReadTimeout))
    const readWithCanonicalReturn = async () => {
      if (shape) {
        const measured = () => timeStepAwait('read_source.knowledge.atomic_read', () => beforeAction
          ? timeStepAwait('knowledge.atomic.snapshot_ms', () => readRanked(shape)) : readRanked(shape))
        try {
          const actor = getDatabaseTenantContext()
          if (actor?.tenantRole === 'worker' && actor.tenantId === input.tenantId && actor.userId === input.userId && memberRole)
            return await runWithDatabaseTenantContext({ tenantId: input.tenantId, userId: input.userId, tenantRole: memberRole },
              () => withIndependentDatabaseConnectionScope(measured))
          return await measured()
        } catch (error) {
          input.signal?.throwIfAborted()
          const reason = error instanceof Error ? error.message : ''
          if (deadline !== undefined && (error === expiredBeforeRead || isPostgresTransactionTimeout(error)))
            return handleReadTimeout(error)
          if (reason === 'KNOWLEDGE_POSITION_STALE')
            throw readCursorStaleError(beforeAction ? 'after_ref' : 'knowledge_cursor', 'revision_changed')
          // readRanked already blocked the mismatching epoch state; an already
          // blocked state returns here as KNOWLEDGE_EPOCH_MISMATCH.
          if (!['KNOWLEDGE_BINDING_MISMATCH', 'KNOWLEDGE_ORDER_INCOMPLETE', 'KNOWLEDGE_EPOCH_MISMATCH', 'KNOWLEDGE_VIEW_UNAVAILABLE', 'KNOWLEDGE_ORDER_UNAVAILABLE',
            'KNOWLEDGE_READ_REVISION_UNAVAILABLE', 'KNOWLEDGE_RANK_PROFILE_CHANGED'].includes(reason)
            && !reason.startsWith('No valid embedding runtime binding')) throw error
          if (committedSearch) throw readCursorStaleError('knowledge_cursor', 'revision_changed')
          canonicalReturn(shape, reason === 'KNOWLEDGE_EPOCH_MISMATCH' ? 'shadow_mismatch' : reason)
        }
      }
      pageDecisions.clear()
      rules = undefined
      return readTransaction()
    }
    const execute = () => {
      if (!counter) return readWithCanonicalReturn()
      return counter.run(async () => {
        try {
          // The embedding provider can need its own database calls. Finish that work
          // before opening the repeatable-read transaction for the question.
          if (questionProjection) await Promise.all([getRanking(), referenceRanking])
          return await readWithCanonicalReturn()
        }
        finally { nextStage('finished') }
      })
    }
    // Hybrid literal ranking finishes its single query embedding before the
    // repeatable-read transaction opens; the transaction never holds a connection
    // while the provider call runs.
    const executeLiteralBasis = () => timeStepAwait('read_source.knowledge.atomic_read', async () => {
      if (developmentLiteralHybrid) await getRanking()
      return (snapshot ? readLiteralBasisSnapshot(snapshot)
        : executeReadOnlyDatabaseTransaction(this.db, readLiteralBasisSnapshot, 'repeatable read',
          { watchForTransactionTimeout: deadline !== undefined })
      ).catch(handleReadTimeout)
    })
    const executeLiteralPage = (offset: number, size: number) => timeStepAwait('read_source.knowledge.atomic_read', async () => {
      if (developmentLiteralHybrid) await getRanking()
      return (snapshot ? readLiteralBasisSnapshot(snapshot, { offset, size })
        : executeReadOnlyDatabaseTransaction(this.db, trx => readLiteralBasisSnapshot(trx, { offset, size }), 'repeatable read',
          { watchForTransactionTimeout: deadline !== undefined })
      ).catch(handleReadTimeout)
    })
    return { resolveSubject, prepareProjection, project, projectSteps: projectSteps.bind(this), execute,
      readDevelopmentLiteralBasis: async () => (await executeLiteralBasis()) as KnowledgeDevelopmentLiteralBasis,
      readDevelopmentLiteralPage: async (offset: number, size: number) =>
        (await executeLiteralPage(offset, size)) as KnowledgeDevelopmentLiteralPage }
  }

  /** Participation discovers candidates, never authority or assertion evidence.
   * Header subjects come only from the currently readable message subset, never a thread's
   * aggregate header (which may originate in a different, withheld message).
   */
  private async readOriginalSourceCandidates(
    db: Kysely<Database>,
    input: KnowledgeAtomicReadInput,
    participation: { refs: readonly string[]; excluded: readonly { reason: string; ids: readonly string[] }[] }
  ) {
    const objectRefIds = [...participation.refs, ...participation.excluded
      .filter(group => group.reason === 'participant_thread_without_units').flatMap(group => group.ids)]
    const nativeThreadIds = participation.excluded
      .filter(group => group.reason === 'participant_thread_unresolved').flatMap(group => group.ids)
    if (!objectRefIds.length && !nativeThreadIds.length) return { candidates: [], revision: 'empty' }
    input.signal?.throwIfAborted()
    // The thread's update trigger advances its revision. Hash the policy fields used for
    // source visibility, keeping the empty hash when RLS hides the object ref.
    const policyRevision = sql`md5(CASE WHEN policy.id IS NULL THEN '' ELSE concat_ws(':',
      policy.id, policy.updated_at, policy.deleted_at, policy.no_ai_usage, policy.visibility_scope,
      policy.privacy_flags, policy.work_capture_owner_id, policy.chat_visibility,
      policy.ai_context_enabled, policy.owner_user_id
    ) END)`
    // Aggregate messages on the admitted thread rows to avoid rescanning grouped mail
    // when PostgreSQL underestimates the number of threads.
    const result = await sql<{ id: string; subject: string | null; thread_revision: string; thread_policy_revision: string; mail_revision: string }>`
      /* knowledge_candidate_threads_v3 */
      WITH readable_mailboxes AS MATERIALIZED (
        SELECT account.tenant_id, account.user_id, account.id
        FROM public.integration_account account
        WHERE account.tenant_id = ${input.tenantId}::uuid
          AND ${mailboxReadAccountPredicate('account', input.userId)}
      ), candidate_threads AS (
        SELECT ref.object_id AS id FROM public.object_ref ref
        WHERE ref.tenant_id = ${input.tenantId}::uuid AND ref.object_type = 'email_thread'
          AND ref.id = ANY(${objectRefIds}::uuid[])
        UNION SELECT native.id FROM unnest(${nativeThreadIds}::uuid[]) native(id)
      ), visible_threads AS MATERIALIZED (
        SELECT thread.tenant_id, thread.id, md5(concat_ws(':', thread.id, thread.updated_at)) AS thread_revision,
          ${policyRevision} AS thread_policy_revision
        FROM candidate_threads candidate
        JOIN public.email_thread thread ON thread.id = candidate.id AND thread.tenant_id = ${input.tenantId}::uuid
        JOIN readable_mailboxes mailbox ON mailbox.tenant_id = thread.tenant_id
          AND mailbox.user_id = thread.user_id AND mailbox.id = thread.source_account_id
        LEFT JOIN public.object_ref policy ON policy.tenant_id = thread.tenant_id
          AND policy.object_type = 'email_thread' AND policy.object_id = thread.id
        WHERE thread.deleted_at IS NULL AND policy.no_ai_usage IS NOT TRUE AND policy.deleted_at IS NULL
      )
      SELECT thread.id,
        (array_agg(message.subject ORDER BY message.sent_at NULLS LAST, message.id))[1] AS subject,
        thread.thread_revision, thread.thread_policy_revision,
        md5(string_agg(concat_ws(':', message.id, message.updated_at, message.body_hash, message.subject,
          message.source_account_id, message.user_id,
          ${policyRevision}
        ), ',' ORDER BY message.id)) AS mail_revision
      FROM visible_threads thread
      JOIN public.email_message message ON message.tenant_id = thread.tenant_id AND message.thread_id = thread.id
      JOIN readable_mailboxes mailbox ON mailbox.tenant_id = message.tenant_id
        AND mailbox.user_id = message.user_id AND mailbox.id = message.source_account_id
      LEFT JOIN public.object_ref policy ON policy.tenant_id = message.tenant_id
        AND policy.object_type = 'email_message' AND policy.object_id = message.id
      WHERE message.deleted_at IS NULL AND policy.no_ai_usage IS NOT TRUE AND policy.deleted_at IS NULL
      GROUP BY thread.tenant_id, thread.id, thread.thread_revision, thread.thread_policy_revision
      ORDER BY thread.id
    `.execute(db)
    input.signal?.throwIfAborted()
    return {
      candidates: result.rows.map(row => ({ ref: `email_thread:${row.id}`, domain: 'email' as const,
        read_mode: 'thread' as const, thread_ref: `email_thread:${row.id}`, subject: row.subject,
        ...(input.mailPersonAddress ? {participants:[{email:input.mailPersonAddress}]} : {}) })),
      revision: stableHash('atomic-original-source-candidates-v2', result.rows),
    }
  }

  private participation(value: {refs: readonly string[]; excluded: readonly {reason:string;ids:readonly string[]}[]}) {
    const count = (reason:string) => value.excluded.find(group => group.reason === reason)?.ids.length ?? 0
    return {considered:value.refs.length+value.excluded.reduce((n,group)=>n+group.ids.length,0),
      without_units:count('participant_thread_without_units'),unresolved:count('participant_thread_unresolved')}
  }
}
