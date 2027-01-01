import { normalizeLegacyToolName } from '@sara/contracts'
import { OWNER_FEEDBACK_NO_REPLY, readChatOwnerFeedback } from './ChatOwnerFeedbackSource'
import type { ChatMemoryPassSource } from './memory-pass/ChatMemoryPassTrigger'
import { PreparedObjectMetadataService } from '../prepared-metadata/PreparedObjectMetadataService'
import * as agentSessionRepository from '../../db/repositories/agentSession'
import { chatMemoryPassSourceRunId } from './memory-pass/ChatMemoryPassTrigger'
import { authorizeHistoricalToolArtifact } from './memory-pass/ChatMemoryPassExternalSource'
import { memoryPassThreadCheck } from './memory-pass/ChatMemoryPassLease'
import { requireChatMemoryPassAuthority, readMemoryPassOwnerSource, type ChatMemoryPassAuthority } from './memory-pass/ChatMemoryPassAuthority'
import { ObjectTypeSchema } from '../atomic-units/AtomicUnitTypes'
import { requireKnowledgeRunAuthority, type KnowledgeRunScope } from '../atomic-units/KnowledgeRunAuthority'
import { decodeRunQuoteResult, findQuoteSpan, findRunQuoteText, quoteResultRecord, readRunDocumentQuote,
  runQuoteMetadataFields, workspaceQuoteContent, workspaceQuoteNotes } from './RunDocumentQuoteEvidence'
import { chatMessageSender, isAgentSenderClass, type ChatSenderClass } from './ChatMessageSender'
import { ownerChatTopicSourcePredicate } from '../ProactivePrivacy'
import { createHash, randomUUID } from 'node:crypto'

import { sql, type Kysely, type Transaction } from 'kysely'

import type { Database, ObjectRefSourceKind } from '../../config/database'
import {
  ChatAtomicUnitSemanticProposalBatchV1Schema,
  type ChatAtomicUnitShadowDelivery,
} from './ChatAtomicUnitShadowHookService'

type DbExecutor = Kysely<Database> | Transaction<Database>

export interface ChatAtomicUnitSourceRegistrationInput {
  readonly tenantId: string
  readonly threadId: string
  readonly turnId: string
  readonly runId: string
  readonly finalMessageId: string
  readonly payload: unknown
}

interface DiscoveredTurn {
  readonly pendingGeneration?: string
  readonly requestedByUserId: string
  readonly sessionId: string
  readonly completedAt: Date
}

type WithheldTurn = { readonly reason: 'thread_archived' | 'source_policy_blocked' | 'source_generation_changed' }
const chatSourceMemberRoles = ['admin', 'user']

export interface ChatAtomicUnitExplicitTurnSourceRegistrationInput {
  readonly discovery?: DiscoveredTurn
  readonly tenantId: string
  readonly threadId: string
  readonly turnId: string
  readonly runId: string
  readonly finalMessageId: string
  readonly userMessageId: string
}

export interface ChatAtomicUnitRunningExplicitUserSourceRegistrationInput {
  readonly memoryPass?: ChatMemoryPassAuthority
  readonly memorySourceRole?: 'user' | 'assistant'
  readonly memorySourceSender?: { readonly class: ChatSenderClass }
  readonly tenantId: string
  readonly threadId: string
  readonly turnId: string
  readonly runId: string
  readonly userMessageId: string
  readonly currentUserMessageId?: string
  readonly requestedByUserId: string
  /** The statement path keeps a readable owner message as a source under a soft fence. */
  readonly allowSoftSourceWrite?: boolean
}

export interface CanonicalChatMessageSourceRegistrationInput {
  readonly tenantId: string
  readonly userId: string
  readonly messageId: string
  readonly proactiveWake?: { readonly threadId: string; readonly sessionId: string }
  readonly utilityTurn?: { readonly id: string; readonly threadId: string }
  readonly recoverTopicSearchSource?: true
}

export type CanonicalChatMessageSourceRegistrationResult =
  | { readonly ok: true; readonly objectRefId: string; readonly sourceHash: string }
  | { readonly ok: false; readonly issue: string }

export type ChatAtomicUnitSourceRegistrationResult =
  | { readonly ok: true; readonly delivery: ChatAtomicUnitShadowDelivery }
  | { readonly ok: false; readonly issue: string; readonly reason?: WithheldTurn['reason'] }

interface SelectedChatSources {
  readonly ownerFeedbackNoReply?: true
  readonly explicitUserMessageIds: readonly string[]
  readonly includeTerminalAssistantMessage: boolean
}

export interface CanonicalChatAtomicUnitSource {
  readonly objectType: 'chat_thread' | 'chat_message' | 'chat_run' | 'chat_turn'
  readonly objectId: string
  readonly sourceKind: ObjectRefSourceKind
  readonly ownerUserId: string | null
  readonly creatorUserId: string | null
  readonly visibilityScope: 'scope' | 'tenant'
  readonly privacyFlags: Readonly<Record<string, unknown>>
  readonly noAiUsage: boolean
  readonly observedAt: Date
  readonly sourcePayload: Readonly<Record<string, unknown>>
}

export interface CanonicalChatAtomicUnitSnapshot {
  readonly delivery: ChatAtomicUnitShadowDelivery
  readonly sources: readonly CanonicalChatAtomicUnitSource[]
}

interface SelectedTurnInput {
  readonly tenantId: string
  readonly threadId: string
  readonly turnId: string
  readonly runId: string
  readonly finalMessageId: string
  readonly selected: SelectedChatSources
}

export interface ChatAtomicUnitCanonicalSourceReader {
  readSelected(input: SelectedTurnInput): Promise<CanonicalChatAtomicUnitSnapshot | null>
  readSelected(input: SelectedTurnInput, discovery: DiscoveredTurn):
    Promise<CanonicalChatAtomicUnitSnapshot | WithheldTurn | null>
  readRunningExplicitUserMessage?(
    input: Readonly<ChatAtomicUnitRunningExplicitUserSourceRegistrationInput>
  ): Promise<ChatRunningExplicitUserSourceReadResult>
}

export type ChatRunningExplicitUserSourceFenceReason =
  | 'turn_not_running'
  | 'cancel_requested'
  | 'message_superseded'
  | 'later_turn'
  | 'hash_changed'
  | 'sender_not_owner'
  | 'no_ai'
  | 'deleted'
  | 'not_member'
  | 'private_thread'
  | 'role_mismatch'

/** A closed turn, a cancelled turn or a superseded message never makes the quoted text foreign. */
export const CHAT_RUNNING_EXPLICIT_USER_SOFT_FENCE_REASONS = [
  'turn_not_running',
  'cancel_requested',
  'message_superseded',
  'later_turn',
  'hash_changed',
] as const satisfies readonly ChatRunningExplicitUserSourceFenceReason[]

export function isSoftChatRunningExplicitUserFenceReason(
  reason: ChatRunningExplicitUserSourceFenceReason
): boolean {
  return (CHAT_RUNNING_EXPLICIT_USER_SOFT_FENCE_REASONS as readonly string[]).includes(reason)
}

export type ChatRunningExplicitUserSourceReadResult =
  | { readonly ok: true; readonly sources: readonly CanonicalChatAtomicUnitSource[] }
  | {
      readonly ok: false
      readonly reason: ChatRunningExplicitUserSourceFenceReason
      /** Present for soft fences: the readable owner message keeps its canonical identity. */
      readonly sources?: readonly CanonicalChatAtomicUnitSource[]
    }

export type ChatRunningExplicitUserSourceRegistrationResult =
  | { readonly ok: true; readonly sourceHash: string }
  | {
      readonly ok: false
      readonly reason: ChatRunningExplicitUserSourceFenceReason
      readonly sourceHash?: string
    }

export interface ChatAtomicUnitObjectRefWriter {
  upsertSelected(
    tenantId: string,
    sources: readonly (CanonicalChatAtomicUnitSource & { readonly sourceHash: string })[]
  ): Promise<boolean>
}

export function memoryPassTerminalSource(s: ChatMemoryPassSource): Parameters<ChatAtomicUnitCanonicalSourceReader['readSelected']>[0] {
  return { tenantId: s.tenantId, threadId: s.threadId, turnId: s.turnId, runId: s.sourceRunId,
    finalMessageId: s.replyMessageId, selected: s.ownerFeedbackNoReply
      ? { explicitUserMessageIds: [s.userMessageId], includeTerminalAssistantMessage: false, ownerFeedbackNoReply: true }
      : { explicitUserMessageIds: [], includeTerminalAssistantMessage: true } }
}

/** Registers only source identities selected by one committed AU2 chat delivery. */
export class ChatAtomicUnitSourceRegistrationService {
  constructor(
    private readonly reader: ChatAtomicUnitCanonicalSourceReader,
    private readonly writer: ChatAtomicUnitObjectRefWriter,
    private readonly db: DbExecutor
  ) {}

  async register(
    input: Readonly<ChatAtomicUnitSourceRegistrationInput>
  ): Promise<ChatAtomicUnitSourceRegistrationResult> {
    const parsed = ChatAtomicUnitSemanticProposalBatchV1Schema.safeParse(input.payload)
    if (!parsed.success) return { ok: false, issue: 'The semantic proposal payload is malformed.' }

    const selected: SelectedChatSources = {
      explicitUserMessageIds: [
        ...new Set(
          parsed.data.proposals.flatMap((proposal) =>
            proposal.source.kind === 'explicit_user_message' ? [proposal.source.message_id] : []
          )
        ),
      ],
      includeTerminalAssistantMessage: parsed.data.proposals.some(
        (proposal) => proposal.source.kind !== 'explicit_user_message'
      ),
    }
    const snapshot = await this.reader.readSelected({
      tenantId: input.tenantId,
      threadId: input.threadId,
      turnId: input.turnId,
      runId: input.runId,
      finalMessageId: input.finalMessageId,
      selected,
    })
    if (!snapshot) {
      return { ok: false, issue: 'The committed chat source selection is stale or incomplete.' }
    }

    const registered = await this.writer.upsertSelected(
      input.tenantId,
      snapshot.sources.map((source) => ({
        ...source,
        sourceHash: hashCanonicalJson(source.sourcePayload),
      }))
    )
    if (!registered) return { ok: false, issue: 'The selected chat message context changed during registration.' }
    return { ok: true, delivery: snapshot.delivery }
  }

  /**
   * Registers the exact user turn source for post-terminal extraction. This
   * path deliberately does not accept model output and never includes the
   * assistant reply as a semantic source.
   */
  async registerExplicitTurn(
    input: Readonly<ChatAtomicUnitExplicitTurnSourceRegistrationInput>
  ): Promise<ChatAtomicUnitSourceRegistrationResult> {
    const selection = {
      tenantId: input.tenantId,
      threadId: input.threadId,
      turnId: input.turnId,
      runId: input.runId,
      finalMessageId: input.finalMessageId,
      selected: {
        explicitUserMessageIds: [input.userMessageId],
        includeTerminalAssistantMessage: false,
      },
    }
    const snapshot = input.discovery
      ? await this.reader.readSelected(selection, input.discovery)
      : await this.reader.readSelected(selection)
    if (snapshot && 'reason' in snapshot) {
      return { ok: false, issue: 'The selected turn is currently withheld.', reason: snapshot.reason }
    }
    if (!snapshot) {
      return { ok: false, issue: 'The committed chat source selection is stale or incomplete.' }
    }

    const registered = await this.writer.upsertSelected(
      input.tenantId,
      snapshot.sources.map((source) => ({
        ...source,
        sourceHash: hashCanonicalJson(source.sourcePayload),
      }))
    )
    if (!registered) return { ok: false, issue: 'The selected chat message context changed during registration.' }
    return { ok: true, delivery: snapshot.delivery }
  }

  /** Same canonical terminal registration, without presenting a B wake as a user quote. */
  async registerMemoryPassChatNote(authority: ChatMemoryPassAuthority) {
    await requireChatMemoryPassAuthority(this.db, authority)
    const s = authority.source
    const snapshot = await this.reader.readSelected(memoryPassTerminalSource(s))
    if (!snapshot) return false
    return this.writer.upsertSelected(s.tenantId, snapshot.sources.map(source => ({
      ...source, sourceHash: hashCanonicalJson(source.sourcePayload),
    })))
  }

  /**
   * Registers the immutable user instruction while its authenticated turn is still running.
   * The turn lock makes the active run, actor and cancellation fences atomic with the canonical
   * source upsert when this service is transaction-bound.
   */
  async registerRunningExplicitUserMessage(
    input: Readonly<ChatAtomicUnitRunningExplicitUserSourceRegistrationInput>
  ): Promise<ChatRunningExplicitUserSourceRegistrationResult> {
    if (input.currentUserMessageId && !this.db.isTransaction) return this.db.transaction().execute(trx =>
      createChatAtomicUnitSourceRegistrationService(trx).registerRunningExplicitUserMessage(input))
    if (!this.reader.readRunningExplicitUserMessage) return { ok: false, reason: 'turn_not_running' }
    const read = await this.reader.readRunningExplicitUserMessage(input)
    if (!read.ok) {
      // A soft fence keeps the readable owner message as a canonical source so the statement can
      // carry it; every hard fence stays a refusal without a source write.
      if (!input.allowSoftSourceWrite || input.memoryPass || !read.sources ||
        !isSoftChatRunningExplicitUserFenceReason(read.reason))
        return { ok: false, reason: read.reason }
      const kept = read.sources.map((source) => ({
        ...source,
        sourceHash: hashCanonicalJson(source.sourcePayload),
      }))
      if (!await this.writer.upsertSelected(input.tenantId, kept))
        return { ok: false, reason: read.reason }
      const keptHash = kept.find(
        (source) => source.objectType === 'chat_message' && source.objectId === input.userMessageId
      )?.sourceHash
      return { ok: false, reason: read.reason, ...(keptHash ? { sourceHash: keptHash } : {}) }
    }
    const registered = read.sources.map((source) => ({
      ...source,
      sourceHash: hashCanonicalJson(source.sourcePayload),
    }))
    if (!await this.writer.upsertSelected(input.tenantId, registered)) return { ok: false, reason: 'hash_changed' }
    const sourceHash = registered.find(
      (source) => source.objectType === 'chat_message' && source.objectId === input.userMessageId
    )?.sourceHash
    if (!sourceHash) return { ok: false, reason: 'deleted' }
    return { ok: true, sourceHash }
  }
}

export function createChatAtomicUnitSourceRegistrationService(db: DbExecutor) {
  return new ChatAtomicUnitSourceRegistrationService(
    new KyselyChatAtomicUnitCanonicalSourceReader(db),
    new KyselyChatAtomicUnitObjectRefWriter(db),
    db
  )
}

type KnowledgeRunAuthority = Awaited<ReturnType<typeof requireKnowledgeRunAuthority>>

export async function registerKnowledgeThreadSubject(db: Kysely<Database>, tenantId: string, threadId: string) {
  const thread = await db.selectFrom('chat_threads')
    .select(['id', 'owner_user_id', 'visibility'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', threadId)
    .executeTakeFirstOrThrow()
  await new PreparedObjectMetadataService(db).createObjectRefIfMissing({
    tenantId,
    objectType: 'chat_thread',
    objectId: thread.id,
    sourceKind: 'user_created',
    sourceProvider: 'sara-chat',
    ownerUserId: thread.owner_user_id,
    creatorUserId: thread.owner_user_id,
    visibilityScope: thread.visibility === 'private' ? 'scope' : 'tenant',
    privacyFlags: { chat_visibility: thread.visibility, sensitivity: 'normal' },
    noAiUsage: false,
    sourcePayload: { id: thread.id, owner_user_id: thread.owner_user_id, visibility: thread.visibility },
  })
}

export async function registerRunningRunSource(db: Kysely<Database>, scope: KnowledgeRunScope,
  lockedAuthority?: KnowledgeRunAuthority) {
  const authority = lockedAuthority ?? await requireKnowledgeRunAuthority(db, scope)
  const run = await agentSessionRepository.sourceRegistrationReadRunStart(agentSessionRepository.agentSessionScope(scope.tenantId, db), scope.runId)
  const sourcePayload = { run_id: scope.runId, session_id: scope.sessionId,
    actor_user_id: scope.userId, agent_id: authority.agentId }
  const sourceHash = hashCanonicalJson(sourcePayload)
  await new KyselyChatAtomicUnitObjectRefWriter(db).upsertSelected(scope.tenantId, [{
    objectType: 'chat_run', objectId: scope.runId, sourceKind: 'system_created',
    ownerUserId: scope.userId, creatorUserId: scope.userId, visibilityScope: 'scope',
    privacyFlags: { sensitivity: 'internal' }, noAiUsage: false, observedAt: run.started_at,
    sourcePayload, sourceHash,
  }])
  await registerRunningOriginTurn(db, scope, run.started_at)
  return { authority, sourceHash, createdAt: run.started_at }
}

/** Origin bookkeeping only: never evidence, especially never a system wake prompt. */
async function registerRunningOriginTurn(db: Kysely<Database>, scope: Pick<KnowledgeRunScope, 'tenantId' | 'userId' | 'runId' | 'turnId' | 'threadId'>, observedAt: Date) {
  if (!scope.turnId) return
  const sourcePayload = { turn_id: scope.turnId, thread_id: scope.threadId, run_id: scope.runId }
  // A live turn precedes post-terminal registration. Existing policy/hash must survive unchanged.
  await upsertSource(db, scope.tenantId, {
    objectType: 'chat_turn', objectId: scope.turnId, sourceKind: 'system_created',
    ownerUserId: scope.userId, creatorUserId: scope.userId, visibilityScope: 'scope',
    privacyFlags: { sensitivity: 'internal' }, noAiUsage: false, observedAt,
    sourcePayload, sourceHash: hashCanonicalJson(sourcePayload),
  }, 'preserve')
}

export type RunToolSourceScope = {
  tenantId: string; userId: string; runId: string; sessionId: string; agentId: string;
  threadId: string | null; turnId: string | null; userMessageId: string | null; finalMessageId: string | null;
  origin: 'chat' | 'proactive_wake' | 'background_run'
}


/** Historical receipts keep their existing exact-text admission. */
function runToolQuoteSourceText(toolKey: string, receipt: string, quote: string, currentRun: boolean): string | undefined {
  if (!currentRun && receipt.includes(quote)) return receipt
  const decoded = decodeRunQuoteResult(receipt)
  const text = toolKey === 'web_browse' && typeof decoded === 'object' && decoded !== null
    ? quoteResultRecord(decoded).text : decoded
  if (currentRun) return findRunQuoteText(text, quote, runQuoteMetadataFields)
  return toolKey === 'web_browse' && typeof text === 'string' && text.includes(quote) ? text : undefined
}

export type RunToolSourceUnavailableReason = 'not_observed_in_run' | 'hash_changed' | 'lock_failed' | 'no_ai' | 'deleted' | 'restricted'

/** The umbrella code stays in `message`; this names the one cause that refused the artifact. */
export class RunToolArtifactSourceUnavailableError extends Error {
  readonly mailSourceReason?: RunToolSourceUnavailableReason
  constructor(message: string, mailSourceReason?: RunToolSourceUnavailableReason) {
    super(message)
    this.mailSourceReason = mailSourceReason
  }
}

/** Read authority for this save remains current; source provenance belongs to the actual reading run. */
export async function readRunningToolArtifact(db: Kysely<Database>, scope: KnowledgeRunScope, quote: string,
  selected?: { sourceRunId: string; stepId: string }, sourceReadDb: Kysely<Database> = db,
  admittedAuthority?: KnowledgeRunAuthority) {
  const authority = admittedAuthority ?? await requireKnowledgeRunAuthority(db, scope)
  if (!quote.trim()) return null
  const repositoryScope = agentSessionRepository.agentSessionScope(scope.tenantId, db)
  const current = await agentSessionRepository.sourceRegistrationReadWriterStep(repositoryScope, scope.sessionId, scope.runId, scope.stepId)
  const context = {
    createdAt: current.created_at, startedAt: current.started_at, stepIndex: current.step_index,
    includeBudgetCutReads: true as const,
  }
  let unavailable: { kind: 'mail' | 'other'; reason: RunToolSourceUnavailableReason } | undefined
  const readCandidate = async (step: Awaited<ReturnType<typeof agentSessionRepository.listRunningToolArtifactSourcesPage>>['rows'][number]) => {
    const args = step.normalized_input_json && Object.keys(step.normalized_input_json).length ? step.normalized_input_json : step.input_json ?? {}
    const domain = args.source ?? args.domain ?? args.object_type
    const recordType = ObjectTypeSchema.safeParse(domain)
    const toolKey = normalizeLegacyToolName(step.tool_key)
    const currentRun = step.run_id === scope.runId
    const authored = currentRun && agentSessionRepository.runAuthoredArtifactTools.some(key => key === toolKey)
    const workspaceRead = toolKey === 'workspace_read' || toolKey === 'read_source'
    const mailRead = /^email_(?:thread|message)_/.test(toolKey)
    const source = authored ? 'tool' : mailRead ? 'mail' : ['read_source', 'workspace_read', 'connected_system_read', 'connected_result_read'].includes(toolKey)
      ? domain === 'email' || domain === 'mail' ? 'mail' : domain === 'web' ? 'web'
        : domain === 'document' || domain === 'asset' ? 'document' : recordType.success ? 'record' : 'tool'
      : ['web_search', 'web_fetch', 'fetch_url', 'web_browse', 'web_page_read'].includes(toolKey) ? 'web'
        : ['connected_system_read', 'connected_result_read'].includes(toolKey) ? 'tool' : null
    const raw = step.result_json?.tool_result
    if (!source || (!authored && !workspaceRead && typeof raw !== 'string')) return null
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? null)
    const decoded = decodeRunQuoteResult(raw)
    const payload = quoteResultRecord(decoded)
    const nested = quoteResultRecord(payload.result)
    const body = Object.keys(nested).length ? nested : payload
    if ([payload.status, body.status].some(status =>
      ['error', 'failed', 'rejected', 'denied', 'blocked'].includes(String(status)))) return null
    const budgetCut = step.result_json?.persistence?.reason === 'step_result_budget_exceeded'
    let sourceText = authored ? findRunQuoteText(step.input_json?.spec, quote)
      : currentRun && workspaceRead
        ? findRunQuoteText(workspaceQuoteContent(body, typeof decoded === 'string' ? decoded : undefined), quote, runQuoteMetadataFields)
        : runToolQuoteSourceText(toolKey, text, quote, currentRun)
    const note = sourceText === undefined && currentRun && toolKey === 'workspace_read'
      ? findRunQuoteText(workspaceQuoteNotes(nested, payload), quote, runQuoteMetadataFields) : undefined
    sourceText ??= note
    const documentRead = source === 'document' && workspaceRead && note === undefined
    if (sourceText === undefined && !documentRead) return null
    const unavailableCandidate = (reason: RunToolSourceUnavailableReason) => {
      unavailable ??= { kind: source === 'mail' ? 'mail' : 'other', reason }
      return null
    }
    if (!currentRun && !(await authorizeHistoricalToolArtifact(db, {
      tenantId: scope.tenantId, requestedByUserId: scope.userId, sourceRunId: step.run_id,
      before: current.started_at, toolKey, args, text, quote }, sourceReadDb))) return unavailableCandidate('not_observed_in_run')
    let document: { ref: string; objectType: 'asset'; startOffset: number } | undefined
    if (documentRead) {
      const records = Array.isArray(body.records) ? body.records : []
      const refs = budgetCut
        ? [quoteResultRecord(body.provenance).source_refs, quoteResultRecord(payload.provenance).source_refs]
          .flatMap(value => Array.isArray(value) ? value : [])
        : records.filter(record => [record?.content, record?.extracted_text, record?.text]
          .some(content => typeof content === 'string' && findQuoteSpan(content, quote)))
          .map(record => record.ref)
      const match = await readRunDocumentQuote(sourceReadDb, {
        tenantId: scope.tenantId, userId: scope.userId,
        refs: refs.filter((item): item is string => typeof item === 'string'), quote,
      })
      if (!match) return null
      document = { ref: match.ref, startOffset: match.startOffset, objectType: 'asset' }
      sourceText = match.quote
    }
    if (sourceText === undefined) return null
    const sourceScope: RunToolSourceScope = { tenantId: scope.tenantId, userId: scope.userId,
      runId: step.run_id, sessionId: step.session_id, agentId: step.agent_id,
      threadId: step.run_id === scope.runId ? scope.threadId ?? null : step.thread_id,
      turnId: step.run_id === scope.runId ? scope.turnId ?? null : step.turn_id,
      userMessageId: step.run_id === scope.runId ? scope.sourceMessageId ?? null : step.user_message_id,
      finalMessageId: step.final_message_id,
      origin: step.run_id === scope.runId ? authority.origin : step.message_role === 'system' ? 'proactive_wake' : 'chat' }
    const sourcePayload = { run_id: sourceScope.runId, session_id: sourceScope.sessionId,
      actor_user_id: sourceScope.userId, agent_id: sourceScope.agentId }
    const existing = await db.selectFrom('object_ref').select(['source_hash', 'source_version', 'no_ai_usage', 'deleted_at', 'visibility_scope'])
      .where('tenant_id', '=', scope.tenantId).where('object_type', '=', 'chat_run').where('object_id', '=', sourceScope.runId).executeTakeFirst()
    if (existing && (existing.no_ai_usage || existing.deleted_at || ['restricted','audit_only'].includes(existing.visibility_scope)))
      return unavailableCandidate(existing.no_ai_usage ? 'no_ai' : existing.deleted_at ? 'deleted' : 'restricted')
    return { authority, sourceRunId: sourceScope.runId, sourceScope, stepId: step.id, source: note === undefined ? source : 'tool' as const,
      sourceHash: existing?.source_hash ?? hashCanonicalJson(sourcePayload), sourceVersion: String(existing?.source_version ?? 1),
      sourcePayload, text, sourceText, document, inferred: authored || note !== undefined,
      createdAt: step.created_at, objectType: recordType.success ? recordType.data : undefined }
  }
  const lookups = selected ? [selected] : ['current', 'history'] as const
  for (const lookup of lookups) {
    let after: string | null = null
    do {
      const page = await agentSessionRepository.listRunningToolArtifactSourcesPage(repositoryScope, scope, quote, context, lookup, { after })
      for (const step of page.rows) {
        const artifact = await readCandidate(step)
        if (artifact) return artifact
      }
      after = page.next
    } while (after)
  }
  if (unavailable) throw new RunToolArtifactSourceUnavailableError(
    unavailable.kind === 'mail' ? 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED' : 'RUN_SOURCE_UNAVAILABLE', unavailable.reason)
  return null
}

/** Register only missing metadata; historical source policy/hash can never be reset by a later save. */
export async function registerRunningToolArtifact(db: Kysely<Database>, scope: KnowledgeRunScope,
  artifact: Pick<NonNullable<Awaited<ReturnType<typeof readRunningToolArtifact>>>,
    'sourceRunId' | 'createdAt' | 'sourcePayload' | 'sourceHash'> &
    { sourceScope: Pick<RunToolSourceScope, 'threadId' | 'turnId'> }) {
  await upsertSource(db, scope.tenantId, { objectType: 'chat_run', objectId: artifact.sourceRunId, sourceKind: 'system_created',
    ownerUserId: scope.userId, creatorUserId: scope.userId, visibilityScope: 'scope', privacyFlags: { sensitivity: 'internal' },
    noAiUsage: false, observedAt: artifact.createdAt, sourcePayload: artifact.sourcePayload, sourceHash: artifact.sourceHash }, 'preserve')
  await registerRunningOriginTurn(db, { tenantId: scope.tenantId, userId: scope.userId, runId: artifact.sourceRunId,
    threadId: artifact.sourceScope.threadId ?? undefined, turnId: artifact.sourceScope.turnId ?? undefined }, artifact.createdAt)
}

export class KyselyChatAtomicUnitCanonicalSourceReader implements ChatAtomicUnitCanonicalSourceReader {
  constructor(private readonly db: DbExecutor) {}

  async readSelected(input: SelectedTurnInput): Promise<CanonicalChatAtomicUnitSnapshot | null>
  async readSelected(input: SelectedTurnInput, discovery: DiscoveredTurn):
    Promise<CanonicalChatAtomicUnitSnapshot | WithheldTurn | null>
  async readSelected(input: SelectedTurnInput, discovery?: DiscoveredTurn):
    Promise<CanonicalChatAtomicUnitSnapshot | WithheldTurn | null> {
    // Match message lifecycle writers: lock messages before the thread and its references.
    const registeredMessageIds = [
      ...input.selected.explicitUserMessageIds,
      ...(input.selected.includeTerminalAssistantMessage ? [input.finalMessageId] : []),
    ]
    const messageIdsToValidate = [...new Set([...registeredMessageIds, input.finalMessageId])]
    const selectedMessages = this.db
      .selectFrom('chat_messages')
      .selectAll()
      .where('thread_id', '=', input.threadId)
      .where('id', 'in', messageIdsToValidate)
      .where(sql<boolean>`chat_messages.deleted_at IS NULL`)
    const selectedThread = this.db.selectFrom('chat_threads').selectAll()
      .where('tenant_id', '=', input.tenantId).where('id', '=', input.threadId)
    const selectedTurn = this.db.selectFrom('chat_turn').selectAll()
      .where('tenant_id', '=', input.tenantId).where('id', '=', input.turnId)
      .where('thread_id', '=', input.threadId)
    const lockedMessages = discovery
      ? await selectedMessages.where('thread_id', 'in', selectedThread.clearSelect().select('id'))
          .orderBy('id').forNoKeyUpdate().execute()
      : null
    const [thread, turn, run] = await Promise.all([
      (discovery ? selectedThread.forShare() : selectedThread).executeTakeFirst(),
      // A completed turn from another deployment is readable, but the worker must never
      // acquire that deployment's execution rights. Automatic discovery locks its mark below.
      (discovery && !discovery.pendingGeneration ? selectedTurn.forShare() : selectedTurn).executeTakeFirst(),
      agentSessionRepository.getAgentRunForSourceTurn(
        agentSessionRepository.agentSessionScope(input.tenantId, this.db), input.runId, input.turnId, Boolean(discovery)
      ),
    ])
    const silentFeedback = input.selected.ownerFeedbackNoReply
    const terminalMatches = silentFeedback
      ? turn?.terminal_reason === OWNER_FEEDBACK_NO_REPLY && turn.final_message_id === null &&
        turn.user_message_id === input.finalMessageId && run?.stop_reason === OWNER_FEEDBACK_NO_REPLY &&
        run.session_id === turn.agent_session_id && Boolean(run.finished_at)
      : turn?.terminal_reason === 'assistant_reply_persisted' && turn.final_message_id === input.finalMessageId
    if (
      !thread ||
      !turn ||
      !run ||
      (thread.is_archived && !discovery) ||
      turn.status !== 'completed' ||
      !terminalMatches ||
      turn.cancel_requested_at ||
      !turn.completed_at
    ) {
      return null
    }

    const messages = lockedMessages ?? await selectedMessages.execute()
    const byId = new Map(messages.map((message) => [message.id, message]))
    const terminalMessage = byId.get(input.finalMessageId)
    const feedback = silentFeedback ? readChatOwnerFeedback(terminalMessage) : null
    if (!terminalMessage ||
        input.selected.explicitUserMessageIds.some(id => byId.get(id)?.role !== 'user') ||
        (silentFeedback ? feedback?.verdict !== 'up' || feedback.previous === 'down' || terminalMessage.superseded_by_message_id !== null
          : terminalMessage.role !== 'assistant' || terminalMessage.agent_session_run_id !== input.runId ||
            terminalMessage.chat_turn_id !== input.turnId)) {
      return null
    }

    if (discovery) {
      const userMessage = byId.get(turn.user_message_id)
      if (!userMessage || input.selected.explicitUserMessageIds[0] !== turn.user_message_id ||
          turn.requested_by_user_id !== discovery.requestedByUserId ||
          run.session_id !== discovery.sessionId ||
          turn.completed_at.getTime() !== discovery.completedAt.getTime() ||
          (thread.visibility === 'private' && thread.owner_user_id !== discovery.requestedByUserId)) return null
      const membership = await this.db.selectFrom('user_roles').select('role')
        .where('tenant_id', '=', input.tenantId).where('user_id', '=', discovery.requestedByUserId)
        .forShare().executeTakeFirst()
      if (!membership || !chatSourceMemberRoles.includes(membership.role)) return null
      const refs = await this.db.selectFrom('object_ref')
        .select(['object_type', 'creator_user_id', 'no_ai_usage', 'deleted_at'])
        .where('tenant_id', '=', input.tenantId)
        .where(eb => eb.or([
          eb.and([eb('object_type', '=', 'chat_message'), eb('object_id', '=', userMessage.id)]),
          eb.and([eb('object_type', '=', 'chat_thread'), eb('object_id', '=', thread.id)]),
          eb.and([eb('object_type', '=', 'chat_turn'), eb('object_id', '=', turn.id)]),
          eb.and([eb('object_type', '=', 'chat_run'), eb('object_id', '=', run.id)]),
        ])).orderBy('id').forNoKeyUpdate().execute()
      if (refs.some(ref => ref.object_type === 'chat_message' && ref.creator_user_id &&
          ref.creator_user_id !== discovery.requestedByUserId)) return null
      if (userMessage.ai_context_enabled === false || refs.some(ref => ref.no_ai_usage || ref.deleted_at))
        return { reason: 'source_policy_blocked' }
      if (thread.is_archived) return { reason: 'thread_archived' }
      if (discovery.pendingGeneration) {
        // Every terminal identity change or cancellation replaces/removes this generation in
        // the source transaction. Lock after the source rows, in the same order as their writers.
        const mark = await sql`SELECT 1 FROM public.chat_discovery_pending p
          JOIN public.chat_turn t ON t.tenant_id = p.tenant_id AND t.id = p.turn_id
          WHERE p.tenant_id = ${input.tenantId}::uuid AND p.turn_id = ${input.turnId}::uuid
            AND p.generation = ${discovery.pendingGeneration}::uuid
            AND t.thread_id = ${input.threadId}::uuid AND t.user_message_id = ${userMessage.id}::uuid
            AND t.final_message_id = ${input.finalMessageId}::uuid AND t.cancel_requested_at IS NULL
            AND t.status = 'completed' AND t.terminal_reason = 'assistant_reply_persisted'
            AND t.completed_at = p.completed_at AND t.requested_by_user_id = ${discovery.requestedByUserId}::uuid
          FOR UPDATE OF p`.execute(this.db)
        if (!mark.rows.length) return { reason: 'source_generation_changed' }
      }
    }

    const visibilityScope =
      thread.visibility === 'private' ? ('scope' as const) : ('tenant' as const)
    const completedAt = turn.completed_at
    const delivery: ChatAtomicUnitShadowDelivery = {
      kind: 'terminal_artifact_committed',
      fence: {
        tenant_id: input.tenantId,
        thread_id: input.threadId,
        message_id: input.finalMessageId,
        turn_id: input.turnId,
        run_id: input.runId,
        terminal_artifact_id: input.turnId,
        state: 'completed',
        exactly_once: true,
        current: true,
        superseded: false,
        invalidated: false,
        terminal_sequence: 1,
        cancellation_version: 0,
        ownership_epoch: completedAt.getTime(),
        context_inclusion: messageContext(terminalMessage),
      },
      eligible_user_message_ids: [...input.selected.explicitUserMessageIds],
    }

    const sources: CanonicalChatAtomicUnitSource[] = [
      {
        objectType: 'chat_thread',
        objectId: thread.id,
        sourceKind: 'user_created',
        ownerUserId: thread.owner_user_id,
        creatorUserId: thread.owner_user_id,
        visibilityScope,
        privacyFlags: { chat_visibility: thread.visibility, sensitivity: 'normal' },
        noAiUsage: false,
        observedAt: thread.updated_at,
        sourcePayload: {
          id: thread.id,
          owner_user_id: thread.owner_user_id,
          visibility: thread.visibility,
          context_type: thread.context_type,
          context_id: thread.context_id,
          hat_id: thread.hat_id,
          title: thread.title,
          is_archived: thread.is_archived,
          updated_at: thread.updated_at.toISOString(),
        },
      },
      {
        objectType: 'chat_run',
        objectId: run.id,
        sourceKind: 'system_created',
        ownerUserId: thread.owner_user_id,
        creatorUserId: null,
        visibilityScope,
        privacyFlags: { chat_visibility: thread.visibility, sensitivity: 'normal' },
        noAiUsage: false,
        observedAt: run.updated_at,
        sourcePayload: {
          // The run identifies durable tool evidence; lifecycle bookkeeping is fenced separately.
          // Match registerRunningRunSource/registerRunningToolArtifact so terminal registration
          // cannot invalidate facts already admitted from this same immutable run identity.
          run_id: run.id,
          session_id: run.session_id,
          actor_user_id: turn.requested_by_user_id,
          agent_id: turn.agent_id,
        },
      },
      {
        objectType: 'chat_turn',
        objectId: turn.id,
        sourceKind: 'system_created',
        ownerUserId: thread.owner_user_id,
        creatorUserId: turn.requested_by_user_id,
        visibilityScope,
        privacyFlags: { chat_visibility: thread.visibility, sensitivity: 'normal' },
        noAiUsage: false,
        observedAt: turn.updated_at,
        sourcePayload: {
          id: turn.id,
          thread_id: turn.thread_id,
          user_message_id: turn.user_message_id,
          active_run_id: turn.active_run_id,
          final_message_id: turn.final_message_id,
          status: turn.status,
          terminal_reason: turn.terminal_reason,
          cancel_requested_at: null,
          completed_at: completedAt.toISOString(),
          updated_at: turn.updated_at.toISOString(),
        },
      },
    ]
    for (const messageId of registeredMessageIds) {
      const message = byId.get(messageId)!
      const context = messageContext(message)
      sources.push({
        objectType: 'chat_message',
        objectId: message.id,
        sourceKind: message.role === 'user' ? 'user_created' : 'agent_created',
        ownerUserId: thread.owner_user_id,
        creatorUserId: message.role === 'user' ? turn.requested_by_user_id : null,
        visibilityScope,
        privacyFlags: {
          chat_visibility: thread.visibility,
          sensitivity: 'normal',
          ai_context_enabled: context.enabled,
        },
        noAiUsage: !context.enabled,
        observedAt: message.ai_context_toggled_at
          ? new Date(message.ai_context_toggled_at)
          : message.created_at,
        sourcePayload: chatMessageSourcePayload(message),
      })
    }
    return { delivery, sources }
  }

  async readRunningExplicitUserMessage(
    input: Readonly<ChatAtomicUnitRunningExplicitUserSourceRegistrationInput>
  ): Promise<ChatRunningExplicitUserSourceReadResult> {
    if (input.memoryPass) {
      const row = await this.db.selectFrom('chat_messages').select('content')
        .where('thread_id', '=', input.threadId)
        .where('id', '=', input.userMessageId).executeTakeFirst()
      if (!row?.content || !await readMemoryPassOwnerSource(this.db, input.memoryPass, input.userMessageId, row.content, undefined, undefined, input.memorySourceRole, true)) return { ok: false, reason: 'no_ai' }
      const { source } = input.memoryPass
      if (source.backgroundCheckpointId) {
        // The admitted owner quote is already durable. Do not counterfeit a terminal chat snapshot
        // or register the machine handoff as a user/assistant semantic source.
        const { run, thread, turn } = await requireChatMemoryPassAuthority(this.db, input.memoryPass)
        const refs = await this.db.selectFrom('object_ref').select(['no_ai_usage', 'deleted_at', 'object_type', 'object_id', 'source_kind', 'creator_user_id'])
          .where('tenant_id', '=', source.tenantId)
          .where('object_id', 'in', [source.threadId, source.turnId, source.sourceRunId, source.userMessageId, run.id])
          .where('object_type', 'in', ['chat_thread', 'chat_turn', 'chat_run', 'chat_message']).execute()
        if (refs.some(ref => ref.no_ai_usage)) return { ok: false, reason: 'no_ai' }
        if (refs.some(ref => ref.deleted_at)) return { ok: false, reason: 'deleted' }
        if (refs.some(ref => ref.object_type === 'chat_message' &&
            ref.object_id === source.userMessageId && (ref.source_kind !== 'user_created' || ref.creator_user_id !== source.requestedByUserId))) return { ok: false, reason: 'sender_not_owner' }
        const message = await new KyselyChatAtomicUnitCanonicalSourceReader(this.db).readCurrentMessage({
          tenantId: source.tenantId, userId: source.requestedByUserId, messageId: input.userMessageId })
        if (!message) return { ok: false, reason: 'deleted' }
        if (input.memorySourceRole === 'assistant') return { ok: false, reason: 'role_mismatch' }
        const visibilityScope = thread.visibility === 'private' ? 'scope' as const : 'tenant' as const
        const common = { ownerUserId: source.requestedByUserId, creatorUserId: source.requestedByUserId,
          visibilityScope, privacyFlags: { sensitivity: 'normal' }, noAiUsage: false }
        const sources: CanonicalChatAtomicUnitSource[] = [message,
          { ...common, objectType: 'chat_thread', objectId: thread.id, sourceKind: 'user_created',
            observedAt: thread.updated_at, sourcePayload: { id: thread.id, owner_user_id: thread.owner_user_id,
              visibility: thread.visibility, is_archived: thread.is_archived } },
          { ...common, objectType: 'chat_turn', objectId: turn.id, sourceKind: 'user_created',
            observedAt: turn.created_at, sourcePayload: { id: turn.id, thread_id: turn.thread_id,
              user_message_id: turn.user_message_id, background_checkpoint_id: source.backgroundCheckpointId } },
          { ...common, objectType: 'chat_run', objectId: run.id, sourceKind: 'system_created', creatorUserId: null,
            observedAt: new Date(run.started_at), sourcePayload: { run_id: run.id, turn_id: source.turnId,
              kind: 'chat_memory_pass', background_checkpoint_id: source.backgroundCheckpointId } }]
        // Existing scope objects keep their canonical payload/version; this checkpoint only
        // creates missing scope refs, rather than replacing another producer's richer snapshot.
        for (const item of sources.filter(item => ['chat_thread', 'chat_turn'].includes(item.objectType) &&
          !refs.some(ref => ref.object_type === item.objectType && ref.object_id === item.objectId)))
          await upsertSource(this.db, source.tenantId, { ...item, sourceHash: hashCanonicalJson(item.sourcePayload) }, 'preserve')
        return { ok: true, sources: sources.filter(item => !['chat_thread', 'chat_turn'].includes(item.objectType)) }
      }
      const registration = createChatAtomicUnitSourceRegistrationService(this.db)
      // Assistant evidence needs the terminal reply, not the wake message as a user quote.
      // A proactive wake is a system message and must never be registered as user evidence.
      if (input.memorySourceRole === 'assistant' || source.ownerFeedbackNoReply) {
        if (!await registration.registerMemoryPassChatNote(input.memoryPass)) return { ok: false, reason: 'turn_not_running' }
      } else {
        const explicit = await registration.registerExplicitTurn({
          tenantId: source.tenantId, threadId: source.threadId, turnId: source.turnId,
          runId: source.sourceRunId, finalMessageId: source.replyMessageId, userMessageId: source.userMessageId })
        if (!explicit.ok) return { ok: false, reason: 'turn_not_running' }
      }
      const reader = new KyselyChatAtomicUnitCanonicalSourceReader(this.db)
      const message = await reader.readCurrentMessage({ tenantId: source.tenantId,
        userId: source.requestedByUserId, messageId: input.userMessageId })
      if (!message) return { ok: false, reason: 'deleted' }
      const { run, thread } = await requireChatMemoryPassAuthority(this.db, input.memoryPass)
      return { ok: true, sources: [message, { objectType: 'chat_run', objectId: chatMemoryPassSourceRunId(source), sourceKind: 'system_created',
        ownerUserId: source.requestedByUserId, creatorUserId: null,
        visibilityScope: thread.visibility === 'private' ? 'scope' : 'tenant',
        privacyFlags: { sensitivity: 'internal' }, noAiUsage: false, observedAt: new Date(run.started_at),
        sourcePayload: { run_id: chatMemoryPassSourceRunId(source), turn_id: source.turnId, kind: 'chat_memory_pass' } }] }

    }
    const currentUserMessageId = input.currentUserMessageId ?? input.userMessageId
    const historical = currentUserMessageId !== input.userMessageId
    const turn = await this.db
      .selectFrom('chat_turn')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.turnId)
      .forNoKeyUpdate()
      .executeTakeFirst()

    const messageQuery = (id: string) => agentSessionRepository.knowledgeWriteChatMessageQuery(
      agentSessionRepository.agentSessionScope(input.tenantId, this.db),
      { threadId: input.threadId, userId: input.requestedByUserId }).where('evidence.id', '=', id)
    // Match the complete (tenant_id, object_type, object_id) index key for each source.
    const addresses = [
      ['chat_thread', input.threadId],
      ['chat_run', input.runId],
      ['chat_turn', input.turnId],
      ['chat_message', input.userMessageId],
      ...(historical ? [['chat_message', currentUserMessageId] as const] : []),
    ] as const
    const [thread, run, message, membership, existingRefs] = await Promise.all([
      this.db
        .selectFrom('chat_threads')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.threadId)
        .executeTakeFirst(),
      agentSessionRepository.getAgentRunForSourceTurn(agentSessionRepository.agentSessionScope(input.tenantId, this.db), input.runId, input.turnId),
      historical ? messageQuery(input.userMessageId).selectAll('evidence').forNoKeyUpdate('evidence').executeTakeFirst() : this.db
        .selectFrom('chat_messages')
        .selectAll()
        .where('thread_id', '=', input.threadId)
        .where('id', '=', input.userMessageId)
        .where(sql<boolean>`chat_messages.deleted_at IS NULL`)
        .executeTakeFirst(),
      this.db
        .selectFrom('user_roles')
        .select(['role'])
        .where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.requestedByUserId)
        .executeTakeFirst(),
      this.db
        .selectFrom('object_ref')
        .select([
          'object_type',
          'object_id',
          'source_kind',
          'creator_user_id',
          'no_ai_usage',
          'deleted_at',
          'privacy_flags',
          'visibility_scope',
        ])
        .where('tenant_id', '=', input.tenantId)
        .where(eb => eb.or(addresses.map(([type, id]) =>
          eb.and([eb('object_type', '=', type), eb('object_id', '=', id)]))))
        .execute(),
    ])
    const selectedAddresses = new Set(addresses.map(([type, id]) => `${type}:${id}`))
    if (!thread || thread.is_archived) return { ok: false, reason: 'deleted' }
    if (thread.visibility === 'private' && thread.owner_user_id !== input.requestedByUserId)
      return { ok: false, reason: 'private_thread' }
    if (!message) return { ok: false, reason: 'deleted' }
    if (message.role !== 'user') return { ok: false, reason: 'role_mismatch' }
    if (!membership) return { ok: false, reason: 'not_member' }
    if (!chatSourceMemberRoles.includes(membership.role)) return { ok: false, reason: 'role_mismatch' }
    if (
      existingRefs.some(
        (ref) => selectedAddresses.has(`${ref.object_type}:${ref.object_id}`) && ref.no_ai_usage
      )
    ) return { ok: false, reason: 'no_ai' }
    if (
      existingRefs.some(
        (ref) => selectedAddresses.has(`${ref.object_type}:${ref.object_id}`) && ref.deleted_at
      )
    ) return { ok: false, reason: 'deleted' }
    if (
      existingRefs.some(
        (ref) =>
          ref.object_type === 'chat_message' &&
          (ref.object_id === input.userMessageId || ref.object_id === currentUserMessageId) &&
          (ref.source_kind !== 'user_created' || ref.creator_user_id !== input.requestedByUserId)
      )
    ) return { ok: false, reason: 'sender_not_owner' }
    if (message.ai_context_enabled === false) return { ok: false, reason: 'no_ai' }
    if (turn && turn.requested_by_user_id !== input.requestedByUserId)
      return { ok: false, reason: 'sender_not_owner' }
    const trigger = historical
      ? await messageQuery(currentUserMessageId).selectAll('evidence').forNoKeyUpdate('evidence').executeTakeFirst()
      : null
    const sourceSender = input.memorySourceSender?.class
    const agentSender = sourceSender && isAgentSenderClass(sourceSender) ? sourceSender : undefined
    const expectedSender = agentSender ?? 'owner'
    if ((historical || agentSender) && await chatMessageSender(this.db, { ...message, tenant_id: input.tenantId }) !== expectedSender)
      return { ok: false, reason: 'sender_not_owner' }
    if (historical && (!trigger || await chatMessageSender(this.db, { ...trigger, tenant_id: input.tenantId }) !== expectedSender))
      return { ok: false, reason: 'sender_not_owner' }
    // Soft fences name why this turn is no longer the live one. The quoted owner text stays
    // readable, so the statement keeps its message and carries the reason as a note.
    const fence: ChatRunningExplicitUserSourceFenceReason | null =
      !turn || !run || turn.status !== 'running' || Boolean(run.finished_at) ? 'turn_not_running'
        : turn.cancel_requested_at ? 'cancel_requested'
          : turn.thread_id !== input.threadId || turn.user_message_id !== currentUserMessageId ||
              turn.active_run_id !== input.runId ? 'later_turn'
            : message.superseded_by_message_id ? 'message_superseded'
              : null
    if (!turn || !run) return { ok: false, reason: fence ?? 'turn_not_running' }

    const visibilityScope =
      thread.visibility === 'private' ? ('scope' as const) : ('tenant' as const)
    const commonPrivacy = { chat_visibility: thread.visibility, sensitivity: 'normal' }
    const messageSource = (row: typeof message): CanonicalChatAtomicUnitSource => {
      const context = messageContext(row)
      const ref = historical ? existingRefs.find(ref => ref.object_type === 'chat_message' && ref.object_id === row.id) : undefined
      return {
        objectType: 'chat_message',
        objectId: row.id,
        sourceKind: 'user_created',
        ownerUserId: thread.owner_user_id,
        creatorUserId: input.requestedByUserId,
        visibilityScope: ref?.visibility_scope === 'scope' ? 'scope' : visibilityScope,
        privacyFlags: { ...commonPrivacy, ...ref?.privacy_flags, ai_context_enabled: context.enabled },
        noAiUsage: !context.enabled,
        observedAt: row.ai_context_toggled_at ? new Date(row.ai_context_toggled_at) : row.created_at,
        sourcePayload: chatMessageSourcePayload(row),
      }
    }
    const sources: CanonicalChatAtomicUnitSource[] = [
      {
        objectType: 'chat_thread',
        objectId: thread.id,
        sourceKind: 'user_created',
        ownerUserId: thread.owner_user_id,
        creatorUserId: thread.owner_user_id,
        visibilityScope,
        privacyFlags: commonPrivacy,
        noAiUsage: false,
        observedAt: thread.updated_at,
        sourcePayload: {
          id: thread.id,
          owner_user_id: thread.owner_user_id,
          visibility: thread.visibility,
          context_type: thread.context_type,
          context_id: thread.context_id,
          hat_id: thread.hat_id,
          title: thread.title,
          is_archived: thread.is_archived,
          updated_at: thread.updated_at.toISOString(),
        },
      },
      {
        objectType: 'chat_run',
        objectId: run.id,
        sourceKind: 'system_created',
        ownerUserId: thread.owner_user_id,
        creatorUserId: null,
        visibilityScope,
        privacyFlags: commonPrivacy,
        noAiUsage: false,
        observedAt: run.updated_at,
        sourcePayload: {
          id: run.id,
          session_id: run.session_id,
          chat_turn_id: run.chat_turn_id,
          run_type: run.run_type,
          execution_mode: run.execution_mode,
          agent_loop_version: run.agent_loop_version,
          stop_reason: run.stop_reason,
          finished_at: null,
          updated_at: run.updated_at.toISOString(),
        },
      },
      {
        objectType: 'chat_turn',
        objectId: turn.id,
        sourceKind: 'system_created',
        ownerUserId: thread.owner_user_id,
        creatorUserId: input.requestedByUserId,
        visibilityScope,
        privacyFlags: commonPrivacy,
        noAiUsage: false,
        observedAt: turn.updated_at,
        sourcePayload: {
          id: turn.id,
          thread_id: turn.thread_id,
          user_message_id: turn.user_message_id,
          active_run_id: turn.active_run_id,
          final_message_id: null,
          status: turn.status,
          terminal_reason: null,
          cancel_requested_at: null,
          completed_at: null,
          updated_at: turn.updated_at.toISOString(),
        },
      },
      messageSource(message),
      // A deferred rejudgment is queued against the live turn, with the older quote as evidence.
      ...(trigger && !existingRefs.some(ref => ref.object_type === 'chat_message' && ref.object_id === trigger.id)
        ? [messageSource(trigger)] : []),
    ]
    if (fence) return { ok: false, reason: fence, sources }
    return { ok: true, sources }
  }

  /** Reads one original persisted message without requiring a turn, run, or unarchived thread. */
  async readCurrentMessage(
    input: Readonly<CanonicalChatMessageSourceRegistrationInput>,
    lockRows = true
  ): Promise<CanonicalChatAtomicUnitSource | null> {
    const message = await this.db.selectFrom('chat_messages').selectAll()
      .where('id', '=', input.messageId).where(sql<boolean>`chat_messages.deleted_at IS NULL`)
      // Read only, so FOR NO KEY UPDATE: a turn that refers to the message by foreign key does not wait.
      .$if(lockRows, query => query.forNoKeyUpdate()).executeTakeFirst()
    if (!message) return null
    const checkThread = lockRows ? memoryPassThreadCheck(this.db) : undefined
    // The thread is only read here, so FOR SHARE: archiving, unsharing and handing over still wait. It must
    // not be stronger. The reference written next takes the tenant's knowledge revision row, which a memory
    // write holds while it checks the same thread FOR SHARE (scripts/architecture/lock-order.json).
    const thread = await this.db.selectFrom('chat_threads').selectAll()
      .where('tenant_id', '=', input.tenantId).where('id', '=', message.thread_id)
      .$if(lockRows, query => checkThread ? query.forKeyShare() : query.forShare()).executeTakeFirst()
    if (thread) checkThread?.(thread)
    if (input.recoverTopicSearchSource && !(await this.db.selectFrom('chat_messages as message')
      .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
      .select('message.id').where('message.id', '=', input.messageId)
      .where(ownerChatTopicSourcePredicate({ ...input, threadAlias: 'thread', messageAlias: 'message' }))
      .executeTakeFirst())) return null
    const existingRef = await this.db.selectFrom('object_ref').selectAll()
      .where('tenant_id', '=', input.tenantId).where('object_type', '=', 'chat_message')
      .where('object_id', '=', input.messageId).$if(lockRows, query => query.forUpdate()).executeTakeFirst()
    const membership = await this.db.selectFrom('user_roles').select(['role'])
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
      .$if(lockRows, query => query.forShare()).executeTakeFirst()
    const wake = input.proactiveWake
    const isWakeCarrier = wake && thread?.visibility === 'private' && !thread.is_archived &&
      thread.id === wake.threadId && message.agent_session_id === wake.sessionId &&
      message.role === 'system' && message.semantic_type === 'system_notice' &&
      message.message_key === 'chat.runtime.proactiveWake'
    if (
      !thread || message.thread_id !== thread.id ||
      !membership || !chatSourceMemberRoles.includes(membership.role) ||
      (thread.visibility === 'private' && thread.owner_user_id !== input.userId) ||
      (wake ? !isWakeCarrier : !['user', 'assistant'].includes(message.role)) || message.superseded_by_message_id ||
      message.ai_context_enabled === false || existingRef?.no_ai_usage || existingRef?.deleted_at
    ) return null

    const sourceKind = message.role === 'user' ? 'user_created' as const
      : isWakeCarrier ? 'system_created' as const : 'agent_created' as const
    if (existingRef && (existingRef.source_kind !== sourceKind ||
        (existingRef.source_provider && existingRef.source_provider !== 'sara-chat'))) return null
    const canonicalVisibility = thread.visibility === 'private' ? 'scope' as const : 'tenant' as const
    const existingPrivacy = existingRef?.privacy_flags as Record<string, unknown> | undefined
    if (existingRef && (
      (thread.visibility === 'private' && existingRef.visibility_scope !== 'scope') ||
      (existingPrivacy?.chat_visibility !== undefined &&
        existingPrivacy.chat_visibility !== thread.visibility) ||
      (existingPrivacy?.ai_context_enabled !== undefined &&
        existingPrivacy.ai_context_enabled !== true)
    )) return null
    const utilityTurn = input.utilityTurn
    if (utilityTurn && (thread.id !== utilityTurn.threadId || thread.visibility !== 'tenant' ||
        thread.is_archived || message.role !== 'user' || !existingRef ||
        (existingRef.visibility_scope !== 'tenant' && existingRef.owner_user_id !== input.userId))) return null

    let turnCreator: string | null = null
    if (message.role === 'user' && (thread.visibility === 'tenant' || message.chat_turn_id)) {
      let candidate = this.db.selectFrom('chat_turn').select('requested_by_user_id')
        .where('tenant_id', '=', input.tenantId).where('thread_id', '=', thread.id)
        .where('user_message_id', '=', message.id)
      if (utilityTurn) {
        candidate = candidate.where('id', '=', utilityTurn.id).where('requested_by_user_id', '=', input.userId)
      } else if (thread.visibility === 'private' && message.chat_turn_id) {
        candidate = candidate.where('id', '=', message.chat_turn_id)
      }
      const turn = await candidate.executeTakeFirst()
      if (turn?.requested_by_user_id && thread.visibility === 'tenant') {
        const sender = await chatMessageSender(this.db, { ...message, tenant_id: input.tenantId })
        if (sender === 'owner' || sender === 'owner_attributed' || sender === 'owner_delegate')
          turnCreator = turn.requested_by_user_id
      } else {
        turnCreator = turn?.requested_by_user_id ?? null
      }
    }
    if (utilityTurn && !turnCreator) return null
    const derivedCreator = message.role === 'user'
      ? (turnCreator ?? (thread.visibility === 'private' ? thread.owner_user_id : null))
      : null
    if (existingRef?.creator_user_id && derivedCreator && existingRef.creator_user_id !== derivedCreator)
      return null

    const context = messageContext(message)
    return {
      objectType: 'chat_message', objectId: message.id, sourceKind,
      ownerUserId: existingRef?.owner_user_id ?? thread.owner_user_id,
      creatorUserId: existingRef?.creator_user_id ?? derivedCreator,
      visibilityScope: existingRef?.visibility_scope === 'scope' ? 'scope' : canonicalVisibility,
      privacyFlags: { sensitivity: 'normal', ...existingPrivacy,
        chat_visibility: thread.visibility,
        ai_context_enabled: context.enabled },
      noAiUsage: false,
      observedAt: message.ai_context_toggled_at ? new Date(message.ai_context_toggled_at) : message.created_at,
      sourcePayload: chatMessageSourcePayload(message),
    }
  }
}

/** Registers one current original chat message for retrieval preparation, without materialization. */
export async function registerCanonicalChatMessageSource(
  db: Kysely<Database>,
  input: Readonly<CanonicalChatMessageSourceRegistrationInput>
): Promise<CanonicalChatMessageSourceRegistrationResult> {
  if (!db.isTransaction) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        // Mutable source rows are write-locked and membership is share-locked against revocation;
        // READ COMMITTED avoids independent arrivals for the same thread conflicting at commit.
        return await db.transaction().setIsolationLevel('read committed')
          .execute((trx) => registerCanonicalChatMessageSourceInTransaction(trx, input))
      } catch (error) {
        if (attempt === 3 || !error || typeof error !== 'object' ||
            !('code' in error) || error.code !== '40001') throw error
        await new Promise((resolve) => setTimeout(
          resolve,
          25 * attempt + Math.floor(Math.random() * 20)
        ))
      }
    }
    throw new Error('CHAT_MESSAGE_SOURCE_REGISTRATION_RETRY_EXHAUSTED')
  }
  return registerCanonicalChatMessageSourceInTransaction(db, input)
}

async function registerCanonicalChatMessageSourceInTransaction(
  db: DbExecutor,
  input: Readonly<CanonicalChatMessageSourceRegistrationInput>
): Promise<CanonicalChatMessageSourceRegistrationResult> {
  const reader = new KyselyChatAtomicUnitCanonicalSourceReader(db)
  const source = await reader.readCurrentMessage(input)
  if (!source) return { ok: false, issue: 'The chat message source is unavailable or forbidden.' }
  const sourceHash = hashCanonicalJson(source.sourcePayload)
  await upsertSource(db, input.tenantId, { ...source, sourceHash }, input.utilityTurn ? 'fill-creator' : 'refresh')
  let registered = db.selectFrom('object_ref').select(['id', 'source_hash'])
    .where('tenant_id', '=', input.tenantId).where('object_type', '=', 'chat_message')
    .where('object_id', '=', input.messageId).where('deleted_at', 'is', null)
    .where('no_ai_usage', '=', false)
  if (input.utilityTurn) registered = registered.where('creator_user_id', '=', input.userId)
  const objectRef = await registered.executeTakeFirst()
  return objectRef
    ? { ok: true, objectRefId: objectRef.id, sourceHash: objectRef.source_hash ?? sourceHash }
    : { ok: false, issue: 'The registered chat message source could not be read back.' }
}

export class KyselyChatAtomicUnitObjectRefWriter implements ChatAtomicUnitObjectRefWriter {
  constructor(private readonly db: DbExecutor) {}

  async upsertSelected(
    tenantId: string,
    sources: readonly (CanonicalChatAtomicUnitSource & { readonly sourceHash: string })[]
  ): Promise<boolean> {
    if (this.db.isTransaction) return this.upsertInTransaction(this.db, tenantId, sources)
    return this.db.transaction().execute(trx => this.upsertInTransaction(trx, tenantId, sources))
  }

  private async upsertInTransaction(
    trx: DbExecutor,
    tenantId: string,
    sources: readonly (CanonicalChatAtomicUnitSource & { readonly sourceHash: string })[]
  ): Promise<boolean> {
    const messages = sources.filter(source => source.objectType === 'chat_message')
    if (messages.length > 0) {
      // The toggle and deletion paths lock the message before its reference. Check the
      // selected context under the same lock so a stale registration cannot restore it.
      const current = await trx.selectFrom('chat_messages as message')
        .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
        .select(['message.id', 'message.ai_context_enabled', 'message.ai_context_toggled_at',
          'message.ai_context_toggled_by'])
        .where('thread.tenant_id', '=', tenantId)
        .where('message.id', 'in', messages.map(source => source.objectId))
        .where('message.deleted_at', 'is', null)
        .orderBy('message.id')
        .forNoKeyUpdate('message')
        .execute()
      const byId = new Map(current.map(message => [message.id, messageContext(message)]))
      if (messages.some(source => {
        const context = byId.get(source.objectId)
        return !context || context.enabled !== source.privacyFlags.ai_context_enabled ||
          context.toggled_at !== source.sourcePayload.ai_context_toggled_at ||
          context.toggled_by !== source.sourcePayload.ai_context_toggled_by
      })) return false
    }
    if (sources.length === 0) return true
    // PostgreSQL compares UUID values and allows each conflict key to be updated once per insert.
    const keys = new Set(sources.map(source =>
      `${source.objectType}:${source.objectId.replace(/[{}-]/g, '').toLowerCase()}`
    ))
    if (keys.size < sources.length) {
      for (const source of sources) await upsertSource(trx, tenantId, source)
    } else {
      await writeSourceRows(trx, tenantId, sources)
    }
    return true
  }
}

async function upsertSource(
  db: DbExecutor,
  tenantId: string,
  source: CanonicalChatAtomicUnitSource & { readonly sourceHash: string },
  mode: 'refresh' | 'preserve' | 'fill-creator' = 'refresh'
) {
  await writeSourceRows(db, tenantId, [source], mode)
}

async function writeSourceRows(
  db: DbExecutor,
  tenantId: string,
  sources: readonly (CanonicalChatAtomicUnitSource & { readonly sourceHash: string })[],
  mode: 'refresh' | 'preserve' | 'fill-creator' = 'refresh'
) {
  // Facts can pin a chat_run while it is live. Later registrations have different source
  // payloads, so keep the first hash and version that KnowledgeAtomicReadGateway checks.
  await db
    .insertInto('object_ref')
    .values(sources.map(source => ({
      id: randomUUID(),
      tenant_id: tenantId,
      workspace_id: null,
      object_type: source.objectType,
      object_id: source.objectId,
      source_kind: source.sourceKind,
      source_provider: 'sara-chat',
      source_external_id: null,
      source_account_id: null,
      owner_user_id: source.ownerUserId,
      creator_user_id: source.creatorUserId,
      active_hat_id: null,
      source_hash: source.sourceHash,
      source_version: 1,
      visibility_scope: source.visibilityScope,
      privacy_flags: sql`${JSON.stringify(source.privacyFlags)}::jsonb`,
      no_ai_usage: source.noAiUsage,
      ai_enrichment_state: source.noAiUsage ? 'blocked_by_policy' : 'pending',
      enrichment_error: null,
      deleted_at: null,
      created_at: new Date(),
      updated_at: source.observedAt,
    })))
    .onConflict(conflict => {
      const key = conflict.columns(['tenant_id', 'object_type', 'object_id'])
      if (mode === 'preserve') return key.doNothing()
      const creator = sql`COALESCE(object_ref.creator_user_id, excluded.creator_user_id)`
      if (mode === 'fill-creator') return key.doUpdateSet({ creator_user_id: sql`excluded.creator_user_id` })
        .where('object_ref.creator_user_id', 'is', null)
      return key.doUpdateSet({
        source_kind: sql`excluded.source_kind`,
        source_provider: sql`excluded.source_provider`,
        owner_user_id: sql`excluded.owner_user_id`,
        creator_user_id: sql`CASE WHEN object_ref.object_type = 'chat_message'
          THEN ${creator} ELSE excluded.creator_user_id END`,
        source_hash: sql`CASE WHEN object_ref.object_type = 'chat_run'
          THEN object_ref.source_hash ELSE excluded.source_hash END`,
        source_version: sql`CASE WHEN object_ref.object_type <> 'chat_run'
          AND object_ref.source_hash IS DISTINCT FROM excluded.source_hash
          THEN object_ref.source_version + 1 ELSE object_ref.source_version END`,
        visibility_scope: sql`CASE WHEN object_ref.object_type = 'chat_run'
          AND object_ref.visibility_scope IN ('restricted', 'audit_only')
          THEN object_ref.visibility_scope ELSE excluded.visibility_scope END`,
        privacy_flags: sql`CASE WHEN object_ref.object_type = 'chat_run'
          THEN excluded.privacy_flags || object_ref.privacy_flags ELSE excluded.privacy_flags END`,
        no_ai_usage: sql`CASE WHEN object_ref.object_type = 'chat_run'
          THEN object_ref.no_ai_usage OR excluded.no_ai_usage ELSE excluded.no_ai_usage END`,
        ai_enrichment_state: sql`CASE WHEN excluded.no_ai_usage THEN 'blocked_by_policy'
          WHEN object_ref.object_type = 'chat_run' THEN object_ref.ai_enrichment_state
          WHEN object_ref.source_hash IS DISTINCT FROM excluded.source_hash THEN 'stale'
          ELSE object_ref.ai_enrichment_state END`,
        enrichment_error: null,
        deleted_at: sql`CASE WHEN object_ref.object_type = 'chat_run' THEN object_ref.deleted_at ELSE NULL END`,
        updated_at: sql`excluded.updated_at`,
      })
    })
    .execute()
}

export interface CanonicalChatMessagePayloadRow {
  readonly id: string
  readonly thread_id: string
  readonly role: 'user' | 'assistant' | 'system'
  readonly content: string | null
  readonly reasoning_content: string | null
  readonly agent_session_id: string | null
  readonly agent_session_run_id: string | null
  readonly chat_turn_id: string | null
  readonly ai_context_enabled: boolean
  readonly ai_context_toggled_at: Date | string | null
  readonly ai_context_toggled_by: string | null
  readonly created_at: Date | string
}

/** Exact canonical payload whose hash identifies the current original chat-message source. */
export function chatMessageSourcePayload(
  message: Readonly<CanonicalChatMessagePayloadRow>
): Readonly<Record<string, unknown>> {
  const context = messageContext(message)
  return {
    id: message.id,
    thread_id: message.thread_id,
    role: message.role,
    content: message.content,
    reasoning_content: message.reasoning_content,
    agent_session_id: message.agent_session_id,
    agent_session_run_id: message.agent_session_run_id,
    chat_turn_id: message.chat_turn_id,
    ai_context_enabled: context.enabled,
    ai_context_toggled_at: context.toggled_at,
    ai_context_toggled_by: context.toggled_by,
    created_at: new Date(message.created_at).toISOString(),
  }
}

function messageContext(
  message:
    | {
        ai_context_enabled: boolean
        ai_context_toggled_at: Date | string | null
        ai_context_toggled_by: string | null
      }
    | undefined
) {
  return {
    enabled: message?.ai_context_enabled !== false,
    toggled_at: message?.ai_context_toggled_at
      ? new Date(message.ai_context_toggled_at).toISOString()
      : null,
    toggled_by: message?.ai_context_toggled_by ?? null,
  }
}

export function hashCanonicalJson(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(sortJson(value)))
    .digest('hex')
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson)
  if (value && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((result, key) => {
        result[key] = sortJson((value as Record<string, unknown>)[key])
        return result
      }, {})
  }
  return value
}
