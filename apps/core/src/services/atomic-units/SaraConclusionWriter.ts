import { exactProgramOriginal, hasProgramReadIssue, PROGRAM_SOURCE_REQUIRED } from './ProgramMemoryEvidence'
import { readKnowledge } from '../../db/repositories/knowledgeRead'
import { withLegacyToolNames } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { agentSessionScope, listFindingQuoteSourceCandidates, listRunningToolArtifactSourcesPage, readFindingQuoteStepResults,
  runAuthoredArtifactTools, sourceRegistrationReadWriterStep } from '../../db/repositories/agentSession'
import { DEFAULT_PAGE_SIZE } from '../../db/paging'
import { readableChatMemoryThreads } from '../../db/repositories/atomicUnitContext'
import { proactiveWakeDisclosure } from '../ProactivePolicy'
import { ReadAdapterRequestError } from '../read-adapters/ReadAdapter'
import { readActiveAtomicRelationHead, readRetractedAtomicAssertion } from '../../db/repositories/atomicUnitMaterialization'
import { semanticMemoryLearningAllowed } from '../../settings/semantic-memory/SemanticMemoryLearningPolicy'
import {
  hashCanonicalJson, registerCanonicalChatMessageSource, registerKnowledgeThreadSubject,
  registerRunningRunSource, registerRunningToolArtifact, createChatAtomicUnitSourceRegistrationService,
} from '../chat/ChatAtomicUnitSourceRegistrationService'
import { chatSourceAdmissionSql } from '../chat/ChatMessageSender'
import { authorizeHistoricalToolArtifact, authorizeShortenedHistoricalMailArtifacts } from '../chat/memory-pass/ChatMemoryPassExternalSource'
import { collectProactiveMailObservations, proactiveMailEvidenceRef, readProactiveMailEvidence, revalidateProactiveMailSource, type ProactiveMailSource } from '../chat/ProactiveMailEvidence'
import { decodeRunQuoteResult, findQuoteSpan, findRunQuoteText, listDocumentQuoteCandidatesByQuote, readRunDocumentQuote, runQuoteMetadataFields,
  workspaceQuoteContent, workspaceQuoteNotes } from '../chat/RunDocumentQuoteEvidence'
import { EmailRetrievalGatewayService, ProcessingEmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import { redactSensitiveText } from '../logging/SensitiveLogRedaction'
import {
  createChatRegistry,
  ensureStatementUserSubject,
  materializationOutcome,
  materializeGovernedChatCandidate,
  normalizedStatement,
  readChatSourceSenderClass,
  readSourceContext,
  resolveChatAuthority,
  resolveObjectRefId,
  type ChatAtomicUnitMaterializationOutcome,
} from '../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
import { validateAtomicUnitCandidate, type AtomicUnitCandidateValidationContext } from './AtomicUnitCandidateValidator'
import { createAtomicUnitFingerprintRuntime } from './AtomicUnitRuntimeFactory'
import { stableOperationId, TENANT_WORKSPACE_KEY } from './AtomicUnitStore'
import { evidenceRefAddress, ObjectRefSchema, type AtomicEvidenceRefV1, type AtomicUnitCandidateV1, type ObjectRef } from './AtomicUnitTypes'
import { KyselyEmailInboundGateVerdictReader } from './EmailInboundGateVerdictReader'
import { requireKnowledgeRunAuthority, type KnowledgeRunScope } from './KnowledgeRunAuthority'
import { KnowledgeRetractionService } from './KnowledgeRetractionService'
import { chatMemoryPassTransaction } from '../chat/memory-pass/ChatMemoryPassLease'
import { requireChatMemoryPassAuthority, type ChatMemoryPassAuthority } from '../chat/memory-pass/ChatMemoryPassAuthority'
import { chatProgramMemorySourcesCurrent, chatProgramResultContains, readChatProgramMemorySteps, type ChatProgramMemoryStep, type ChatProgramMemoryLineage } from '../../ai-employees/canonical/runtime/chatMemoryPassWire'

const producer = 'sara.conclusion.v1'
const label = { key: 'chat.source_fact', version: 3 } as const

type ChatConclusionSenderClass = Awaited<ReturnType<typeof readChatSourceSenderClass>>

export type SaraConclusionInput = {
  readonly statement: string
  readonly correctsUnitId?: string
  readonly sourceReadDb?: Kysely<Database>
  /** Authority already read by the caller for this same scope; revalidated inside the write fence. */
  readonly authority?: RunAuthority
  /** Source-sender class already read with that authority; the write fence still revalidates authority. */
  readonly sender?: ChatConclusionSenderClass
} & ({
  readonly scope: KnowledgeRunScope
  readonly memoryPass?: never
  readonly thought?: {
    readonly number: number
    readonly title: string
    readonly sources: readonly string[]
    readonly quote: string
  }
  readonly preparedQuote?: PreparedSaraConclusionQuote
} | {
  readonly scope?: never
  readonly thought?: never
  readonly preparedQuote?: never
  readonly memoryPass: {
    readonly authority: ChatMemoryPassAuthority
    readonly steps: readonly (Pick<ChatProgramMemoryStep, 'id' | 'replyId'> & { readonly quote?: string })[]
    readonly explicitlyRequested: boolean
  }
})

type SaraConclusionOutcome = ChatAtomicUnitMaterializationOutcome & {
  readonly correction?: { readonly targetUnitId?: string; readonly superseded: boolean }
}

const runQuoteSourceKinds = ['mail', 'document', 'web', 'search', 'created_document', 'earlier_runs'] as const
type RunQuoteSourceKind = typeof runQuoteSourceKinds[number]
type RunQuoteSourceCount = { readonly checked: number; readonly truncated: number }
export type RunQuoteSources = Readonly<Record<RunQuoteSourceKind, RunQuoteSourceCount> & { note: string }>

const noRunQuoteSources: RunQuoteSources = {
  mail: { checked: 0, truncated: 0 },
  document: { checked: 0, truncated: 0 },
  web: { checked: 0, truncated: 0 },
  search: { checked: 0, truncated: 0 },
  created_document: { checked: 0, truncated: 0 },
  earlier_runs: { checked: 0, truncated: 0 },
  note: 'For truncated reads, only retained source references and search notes could be checked.',
}

/** Count the source steps covered by the lookup without examining the quote or returning source data. */
export async function describeRunQuoteSources(db: Kysely<Database>, scope: KnowledgeRunScope): Promise<RunQuoteSources> {
  const { tenantId, userId, sessionId, runId, stepId, threadId } = scope
  const readableToolKeys = withLegacyToolNames(['workspace_read', 'read_source', 'connected_system_read', 'connected_result_read'])
  const mailToolKeys = ['email_thread_lookup_one', 'email_thread_lookup_many', 'email_thread_search_text',
    'email_message_lookup_one', 'email_message_lookup_many', 'email_message_search', 'email_message_search_text']
  const webToolKeys = ['web_fetch', 'fetch_url', 'web_browse', 'web_page_read']
  const historicalReadToolKeys = [...readableToolKeys, ...mailToolKeys, ...webToolKeys, 'web_search']
  // Match the history window and admission scope in listRunningToolArtifactSourcesPage.
  // my_topics scans every eligible earlier tool result. knowledge_remember uses the read-tool catalog.
  const { rows } = await sql<{ kind: RunQuoteSourceKind; checked: string; truncated: string }>`
    WITH writer AS (
      SELECT step.created_at, step.step_index, step.tool_key, run.started_at
      FROM agent_session_step step
      JOIN agent_session_run run ON run.tenant_id = step.tenant_id AND run.id = step.run_id AND run.session_id = step.session_id
      WHERE step.tenant_id = ${tenantId}::uuid AND step.session_id = ${sessionId}::uuid
        AND step.run_id = ${runId}::uuid AND step.id = ${stepId}::uuid
    ), current_steps AS (
      SELECT step.tool_key,
        coalesce(step.input_json, '{}'::jsonb) || coalesce(step.normalized_input_json, '{}'::jsonb) AS args,
        step.result_json->'persistence'->>'reason' = 'step_result_budget_exceeded' AS truncated
      FROM writer
      JOIN agent_session_step step ON step.tenant_id = ${tenantId}::uuid AND step.session_id = ${sessionId}::uuid
        AND step.run_id = ${runId}::uuid AND step.id <> ${stepId}::uuid
      WHERE step.result_status = 'success' AND step.tool_key IS NOT NULL
        AND step.created_at >= writer.started_at AND step.created_at <= writer.created_at
        AND (step.step_index < writer.step_index OR (step.status = 'completed' AND step.completed_at <= writer.created_at))
    ), classified AS (
      SELECT CASE
        WHEN tool_key IN ('artifact_create', 'artifact_update') THEN 'created_document'
        WHEN tool_key = ANY(${mailToolKeys}::text[])
          OR (tool_key = ANY(${readableToolKeys}::text[]) AND dimensions.domain IN ('email', 'mail')) THEN 'mail'
        WHEN tool_key = ANY(${readableToolKeys}::text[]) AND dimensions.domain IN ('document', 'asset') THEN 'document'
        WHEN tool_key = 'web_search' OR (tool_key = ANY(${readableToolKeys}::text[]) AND args->>'read_mode' = 'search') THEN 'search'
        WHEN tool_key = ANY(${webToolKeys}::text[])
          OR (tool_key = ANY(${readableToolKeys}::text[]) AND dimensions.domain = 'web') THEN 'web'
      END AS kind, truncated
      FROM current_steps
      CROSS JOIN LATERAL (SELECT coalesce(args->>'domain', args->>'source', args->>'object_type') AS domain) dimensions
    ), earlier_runs AS MATERIALIZED (
      SELECT run.id, run.tenant_id, run.session_id, greatest(run.started_at, message.created_at) AS from_at,
        writer.started_at AS until_at, writer.tool_key = 'my_topics' AS all_tools
      FROM writer
      JOIN chat_turn turn ON turn.tenant_id = ${tenantId}::uuid AND turn.thread_id = ${threadId ?? null}::uuid
      JOIN LATERAL (
        SELECT prior.id, prior.tenant_id, prior.session_id, prior.started_at, prior.scope_kind
        FROM agent_session_run prior
        WHERE prior.tenant_id = turn.tenant_id AND prior.chat_turn_id = turn.id
          AND prior.id <> ${runId}::uuid AND prior.started_at <= writer.started_at AND prior.finished_at <= writer.started_at
        OFFSET 0
      ) run ON true
      JOIN agent_session session ON session.tenant_id = run.tenant_id AND session.id = run.session_id
      JOIN chat_threads thread ON thread.tenant_id = turn.tenant_id AND thread.id = turn.thread_id
      JOIN chat_messages message ON message.id = turn.user_message_id AND message.thread_id = turn.thread_id
      WHERE coalesce(run.scope_kind, '') <> 'chat_memory_pass'
        AND session.session_type = 'chat' AND session.source_entity_type = 'chat_thread' AND session.source_entity_id::text = turn.thread_id::text
        AND turn.agent_session_id = session.id AND turn.agent_id = session.agent_id AND turn.requested_by_user_id = ${userId}::uuid
        AND message.role IN ('user', 'system') AND message.ai_context_enabled = true
        AND message.deleted_at IS NULL AND message.superseded_by_message_id IS NULL
        AND thread.is_archived = false AND (thread.visibility = 'tenant' OR thread.owner_user_id = ${userId}::uuid)
        AND NOT EXISTS (
          SELECT 1
          FROM (VALUES ('chat_run', run.id), ('chat_turn', turn.id), ('chat_message', message.id),
            ('chat_thread', turn.thread_id)) AS candidate(object_type, object_id)
          JOIN LATERAL (
            SELECT 1 FROM object_ref withheld WHERE withheld.tenant_id = run.tenant_id
              AND withheld.object_type = candidate.object_type AND withheld.object_id = candidate.object_id
              AND (withheld.no_ai_usage OR withheld.deleted_at IS NOT NULL
                OR withheld.visibility_scope IN ('restricted', 'audit_only'))
            OFFSET 0
          ) withheld ON true
        )
    )
    SELECT kind, count(*) AS checked, count(*) FILTER (WHERE truncated) AS truncated
    FROM classified WHERE kind IS NOT NULL GROUP BY kind
    UNION ALL
    SELECT 'earlier_runs', count(*), count(*) FILTER (
      WHERE step.result_json->'persistence'->>'reason' = 'step_result_budget_exceeded')
    FROM earlier_runs run
    JOIN LATERAL (
      SELECT prior.session_id, prior.result_status, prior.tool_key, prior.created_at, prior.result_json
      FROM agent_session_step prior
      WHERE prior.tenant_id = run.tenant_id AND prior.run_id = run.id
      OFFSET 0
    ) step ON true
    WHERE step.session_id = run.session_id AND step.result_status = 'success' AND step.tool_key IS NOT NULL
      AND (run.all_tools OR step.tool_key = ANY(${historicalReadToolKeys}::text[]))
      AND step.created_at >= run.from_at AND step.created_at <= run.until_at
  `.execute(db)
  const counts = { ...noRunQuoteSources }
  for (const { kind, checked, truncated } of rows)
    counts[kind] = { checked: Number(checked), truncated: Number(truncated) }
  return counts
}

export function formatRunQuoteSources(sources: RunQuoteSources): string {
  const counts = runQuoteSourceKinds.map(kind => `${kind} ${sources[kind].checked}/${sources[kind].truncated}`)
  return `Run sources (checked/truncated): ${counts.join(', ')}. ${sources.note}`
}

/** Persist SARA's inference from an authenticated live tool step as a sourced observation. */
export async function writeSaraConclusion(
  db: Kysely<Database>,
  input: SaraConclusionInput,
): Promise<SaraConclusionOutcome> {
  const { scope, statement, thought, memoryPass } = input
  const runSourcesBeforeLookup = thought?.quote.trim() ? { run_sources: noRunQuoteSources } : {}
  if ([statement, ...(thought ? [thought.title, thought.quote] : [])].some(text => redactSensitiveText(text) !== text))
    return { status: 'rejected', reason: 'RUN_STATEMENT_SENSITIVE_CONTENT', ...runSourcesBeforeLookup }
  if ((thought || memoryPass) && !statement.trim())
    return { status: 'rejected', reason: 'CONCLUSION_STATEMENT_REQUIRED', ...runSourcesBeforeLookup }
  if (thought && !thought.quote.trim()) return { status: 'rejected', reason: 'SAME_RUN_TOOL_QUOTE_REQUIRED' }
  if (thought && db.isTransaction && !input.preparedQuote)
    throw new Error('SARA_CONCLUSION_QUOTE_MUST_BE_PREPARED_BEFORE_TRANSACTION')
  const prepared = thought && scope
    ? input.preparedQuote ?? await prepareSaraConclusionQuote(input.sourceReadDb ?? db, scope, thought.quote)
    : undefined
  const write = async (trx: Kysely<Database>): Promise<SaraConclusionOutcome> => {
    const outcome = await persistSaraConclusion(trx, input, prepared)
    if (outcome.status !== 'rejected' || !thought || !scope) return outcome
    return { ...outcome, run_sources: (prepared && !('error' in prepared) ? prepared.runSources : undefined)
      ?? await describeRunQuoteSources(trx, scope) }
  }
  return db.isTransaction ? write(db) : chatMemoryPassTransaction(db, write, 'read committed')
}

async function persistSaraConclusion(
  db: Kysely<Database>,
  { scope, statement, thought, correctsUnitId, memoryPass, authority: preloadedAuthority, sender: preloadedSender }: SaraConclusionInput,
  prepared: PreparedSaraConclusionQuote | undefined,
): Promise<SaraConclusionOutcome> {
  const passSource = memoryPass?.authority.source
  const readProgramSteps = async (tx: Kysely<Database>): Promise<ChatProgramMemoryStep[] | undefined> => {
    if (!memoryPass || !passSource || !memoryPass.steps.length) return
    await requireChatMemoryPassAuthority(tx, memoryPass.authority)
    const rows = await readChatProgramMemorySteps(tx, passSource, [...new Set(memoryPass.steps.map(step => step.replyId))])
    const selected: ChatProgramMemoryStep[] = []
    for (const address of memoryPass.steps) {
      const row = rows.find(row => row.id === address.id && row.replyId === address.replyId)
      if (!row?.evidence || (address.quote && !chatProgramResultContains(row.evidence.result, address.quote)) ||
          !await chatProgramMemorySourcesCurrent(tx, passSource, row)) return
      selected.push(row)
    }
    return selected
  }
  const programSteps = memoryPass ? await readProgramSteps(db) : undefined
  if (memoryPass && !programSteps) return { status: 'rejected', reason: 'SOURCE_NOT_FOUND_OR_NOT_READABLE' }
  // A guest result and SARA's interpretation of it cannot by themselves
  // establish a fact about a failed or incorrectly presented read.
  const unsupported = (steps: ChatProgramMemoryStep[]) => steps.some((step, index) => {
    const quote = memoryPass?.steps[index]?.quote
    if (!hasProgramReadIssue(step.evidence!.reads)) return step.failedProgramInReply && !quote
    return !step.evidence!.sources.sourceRefs.length || !exactProgramOriginal(step.evidence!.reads, statement, quote)
  })
  if (programSteps && unsupported(programSteps))
    return { status: 'abstained', reason: PROGRAM_SOURCE_REQUIRED }
  const programStep = programSteps?.[0]
  const authority = preloadedAuthority ?? (prepared && !('error' in prepared) ? prepared.authority : undefined)
    ?? (scope ? await requireKnowledgeRunAuthority(db, scope) : { origin: 'chat' as const, agentId: programStep!.agentId })
  if (scope && !thought && 'programReadIssue' in authority && authority.programReadIssue)
    return { status: 'abstained', reason: PROGRAM_SOURCE_REQUIRED }
  const { tenantId, userId, sessionId, runId, stepId, turnId, threadId, sourceMessageId } = scope ?? {
    tenantId: passSource!.tenantId, userId: passSource!.requestedByUserId, sessionId: passSource!.sessionId,
    runId: passSource!.sourceRunId, stepId: programStep!.id, turnId: passSource!.turnId,
    threadId: passSource!.threadId, sourceMessageId: passSource!.userMessageId,
  }
  if (!(await semanticMemoryLearningAllowed(db, tenantId, 'research_results',
    memoryPass ? memoryPass.explicitlyRequested : authority.origin === 'chat')))
    return { status: 'rejected', reason: 'RESEARCH_LEARNING_DISABLED_OR_INSTRUCTION_REQUIRED' }

  const sender = preloadedSender !== undefined ? preloadedSender
    : prepared && !('error' in prepared) ? prepared.sender
    : authority.origin === 'chat'
      ? await readChatSourceSenderClass(db, threadId!, sourceMessageId!, tenantId)
      : undefined
  if (sender === null || (sender === 'machine' && !('plannerQuestion' in authority && authority.plannerQuestion)))
    return { status: 'rejected', reason: 'RUN_SOURCE_UNAVAILABLE' }

  let read: ThoughtQuoteRead | undefined
  if (prepared && thought && scope) {
    if ('error' in prepared) throw prepared.error
    if (prepared.scope !== scope || prepared.quote !== thought.quote ||
        prepared.origin !== authority.origin || prepared.agentId !== authority.agentId)
      return { status: 'rejected', reason: 'RUN_SOURCE_UNAVAILABLE' }
    const result = 'reason' in prepared.read ? prepared.read
      : await revalidateThoughtQuote(db, scope, thought.quote, prepared.read)
    if ('reason' in result) return { status: 'rejected', reason: result.reason }
    read = result
  }
  const sourceQuote = read?.sourceQuote ?? thought?.quote
  if (sourceQuote && redactSensitiveText(sourceQuote) !== sourceQuote)
    return { status: 'rejected', reason: 'RUN_STATEMENT_SENSITIVE_CONTENT' }

  const threadScoped = authority.origin === 'chat' && sender !== 'owner'
  const subject: ObjectRef = threadScoped
    ? { tenant_id: tenantId, object_type: 'chat_thread', object_id: threadId! }
    : { tenant_id: tenantId, object_type: 'user', object_id: userId }
  if (threadScoped) await registerKnowledgeThreadSubject(db, tenantId, subject.object_id)
  else await ensureStatementUserSubject(db, tenantId, userId)

  if (scope) await registerRunningRunSource(db, scope)
  if (memoryPass && passSource && programSteps) {
    const registration = createChatAtomicUnitSourceRegistrationService(db)
    if (!await registration.registerMemoryPassChatNote(memoryPass.authority))
      return { status: 'rejected', reason: 'RUN_SOURCE_UNAVAILABLE' }
    for (const step of new Map(programSteps.map(step => [step.runId, step])).values()) {
      if (step.runId === runId) continue
      if (!(await registration.registerExplicitTurn({ tenantId, threadId: passSource.threadId,
        turnId: step.turnId, runId: step.runId, userMessageId: step.userMessageId, finalMessageId: step.replyId })).ok)
        return { status: 'rejected', reason: 'RUN_SOURCE_UNAVAILABLE' }
    }
  }

  const run: ObjectRef = { tenant_id: tenantId, object_type: 'chat_run', object_id: runId }
  const [writer, source, subjectRefId, terminalArtifactId] = await Promise.all([
    scope ? sourceRegistrationReadWriterStep(agentSessionScope(tenantId, db), sessionId, runId, stepId) : { created_at: programStep!.createdAt },
    readSourceContext(db, run),
    resolveObjectRefId(db, subject),
    resolveObjectRefId(db, run),
  ])
  if (!source?.visible || !subjectRefId || !terminalArtifactId)
    return { status: 'rejected', reason: 'RUN_SOURCE_UNAVAILABLE' }

  const observedAt = writer.created_at.toISOString()
  const toolEvidence: AtomicEvidenceRefV1 = {
    object: run,
    source_version: source.sourceVersion,
    source_hash: source.sourceHash,
    locator: { type: 'tool_artifact', artifact_ref: run, result_path: ['steps', `step-${read?.stepId ?? stepId}`, 'tool_result'] },
    provenance: { source: 'sara', form: 'inferred', origin: authority.origin },
    observed_at: read?.observedAt.toISOString() ?? observedAt,
    role: 'supporting',
    visibility_scope: source.visibilityScope,
    sensitivity: 'normal',
    trust_tier: source.trustTier,
    allowed_use: ['candidate_generation', 'context', 'memory'],
  }
  const programProofs = await Promise.all((programSteps ?? []).map(async step => {
    const quote = memoryPass?.steps.find(address => address.id === step.id)?.quote
    const object: ObjectRef = { ...run, object_id: step.runId }
    const context = step.runId === runId ? source : await readSourceContext(db, object)
    if (!context?.visible) return null
    return { ...toolEvidence, object, source_version: context.sourceVersion, source_hash: context.sourceHash,
      visibility_scope: context.visibilityScope, trust_tier: context.trustTier,
      sensitivity: context.sensitivity === 'restricted' || context.sensitivity === 'sensitive' ? context.sensitivity : 'normal',
      locator: { type: 'tool_artifact', artifact_ref: object,
        result_path: ['steps', `step-${step.id}`, 'chat_program_evidence'] },
      observed_at: step.createdAt.toISOString(), ...(quote && { quote }) } satisfies AtomicEvidenceRefV1
  }))
  if (programProofs.some(proof => !proof)) return { status: 'rejected', reason: 'RUN_SOURCE_UNAVAILABLE' }
  const evidence: AtomicEvidenceRefV1 = programProofs[0] ?? (read?.mail && thought
    ? { ...proactiveMailEvidenceRef(read.mail, sourceQuote), role: 'supporting' }
    : { ...(read?.citation ?? toolEvidence), ...(sourceQuote !== undefined && { quote: sourceQuote }) })
  const sourceRefs = programProofs.length ? programProofs.filter((proof): proof is NonNullable<typeof proof> => proof !== null)
    : read?.nativeEvidence ? [evidence, read.nativeEvidence] : [evidence]
  const value = statement
  // Keep the historical value addressable by owner retractions.
  const legacyValue = thought ? `SARA (Proactive) concluded on the topic «${thought.title}»: ${statement}` : `SARA concluded: ${statement}`
  const meaning: AtomicUnitCandidateV1['meaning'] = {
    subject,
    label,
    unit_type: 'observation',
    value: { type: 'string', value },
    qualifiers: { schema_id: 'statement.v1', schema_version: 1, fields: { speaker: 'sara' } },
    observed_at: observedAt,
  }
  const primaryScope = { class: threadScoped ? 'thread' as const : 'user' as const, ref: subject }
  const runtime = createAtomicUnitFingerprintRuntime(db)
  await runtime.ensureTenantKey(tenantId)
  const { fingerprints } = runtime
  const fingerprintFor = (meaning: AtomicUnitCandidateV1['meaning']) =>
    fingerprints.semanticFingerprint({ tenantId, workspaceKey: TENANT_WORKSPACE_KEY, primaryScope, meaning })
  const [semanticFingerprint, evidenceAddress, originalFingerprint, legacyFingerprint] = await Promise.all([
    fingerprintFor(meaning),
    fingerprints.evidenceAddressHash(tenantId, evidence),
    fingerprintFor({ ...meaning, value: { type: 'string', value: statement },
      qualifiers: { schema_id: 'statement.v1', schema_version: 1, fields: {} } }),
    fingerprintFor({ ...meaning, value: { type: 'string', value: legacyValue } }),
  ])
  const isRetracted = async () => Boolean(await readRetractedAtomicAssertion(
    db, tenantId, subjectRefId, label.key, normalizedStatement(statement).toLocaleLowerCase(),
    evidenceAddress.value, semanticFingerprint.value,
    [originalFingerprint.value, legacyFingerprint.value], normalizedStatement(legacyValue).toLocaleLowerCase()))
  if (await isRetracted()) return { status: 'rejected', reason: 'OWNER_RETRACTION_KEPT' }

  const id = stableOperationId(producer, { tenantId, runId, stepId, fingerprint: semanticFingerprint.value,
    ...(memoryPass && { program_steps: memoryPass.steps }),
    ...(thought && read && { read_step_id: read.stepId ?? null, quote: sourceQuote,
      ...(read.citation && !read.stepId && { read_source_ref: read.sourceRef }) }),
    ...(correctsUnitId && { correctsUnitId }) })
  const previous = correctsUnitId ? await db.selectFrom('atomic_unit_candidate as candidate')
    .innerJoin(readKnowledge('operation').as('operation'), join => join
      .onRef('operation.tenant_id', '=', 'candidate.tenant_id').onRef('operation.workspace_key', '=', 'candidate.workspace_key')
      .onRef('operation.operation_id', '=', 'candidate.decision_operation_id'))
    .leftJoin(readKnowledge('head').as('head'), join => join
      .onRef('head.tenant_id', '=', 'operation.tenant_id').onRef('head.workspace_key', '=', 'operation.workspace_key')
      .onRef('head.head_key_hash', '=', 'operation.target_head_key'))
    .select(['candidate.inherited_policy_json', 'operation.target_head_key', 'head.cardinality_key'])
    .where('candidate.tenant_id', '=', tenantId).where('candidate.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('candidate.id', '=', id).executeTakeFirst() : undefined
  const target = correctsUnitId
    ? await new KnowledgeRetractionService(db).readReceiptUnit({ tenantId, userId, unitId: correctsUnitId })
    : null
  const targetHead = !previous && target?.activated && target.source_state === 'active' &&
      target.label_key === label.key && target.label_schema_version === label.version &&
      writer.created_at.getTime() > Date.parse(target.observed_at)
    ? await lockOwnConclusionHead(db, { tenantId, userId }, subjectRefId, target.unit_id) : undefined
  const previousTargetId = previous?.inherited_policy_json.correction_target_unit_id
  const correctionTargetUnitId = previous
    ? (typeof previousTargetId === 'string' ? previousTargetId : undefined) : target?.unit_id
  const candidate: AtomicUnitCandidateV1 = {
    id,
    tenant_id: tenantId,
    state: 'pending',
    meaning,
    scopes: { primary: primaryScope, additional: [] },
    source_refs: sourceRefs,
    evidence_refs: programProofs.length ? sourceRefs : [evidence],
    contradiction_refs: [],
    proposed_support: 'supported',
    confidence: { kind: 'model_self_assessment' },
    persistence_intent: 'thread_scoped',
    origin: { kind: 'deterministic', key: producer, version: '1' },
    origin_run: run,
    origin_turn: turnId ? { tenant_id: tenantId, object_type: 'chat_turn', object_id: turnId } : run,
    terminal_artifact: run,
    semantic_fingerprint: semanticFingerprint.value,
    idempotency_key: `${producer}:${id}`,
    reason_code: 'model_extraction',
    limitations: [],
  }
  const reasonCode = 'SARA_CONCLUSION_TOOL_STEP'
  const originFence = {
    originRunId: runId,
    terminalArtifactId,
    terminalSequence: 1,
    cancellationVersion: 0,
    ownershipEpoch: writer.created_at.getTime(),
  }
  const validationContext: AtomicUnitCandidateValidationContext = {
    subject_resolution: 'resolved',
    scope_resolution: 'resolved',
    coverage: 'complete',
    confirmation: 'unreviewed',
    temporal_applicability: 'current',
    actor_competent: true,
    policy_gate_satisfied: true,
    evidence: Object.fromEntries(sourceRefs.map(ref => [
      evidenceRefAddress(ref), {
        source_class: 'source_explicit',
        freshness: 'current',
        source_lineage: ref.source_hash!,
        no_ai_usage: false,
        locator_valid: true,
      } as const,
    ])),
  }
  const validation = validateAtomicUnitCandidate(candidate, { ...validationContext, expected_tenant_id: tenantId })
  if (!validation.ok) return { status: 'rejected', reason: `SARA_CONCLUSION_POLICY:${validation.reasons[0]}` }

  const programLineage = new Map<string, ChatProgramMemoryLineage>()
  if (passSource) for (const step of programSteps ?? []) {
    const lineage = programLineage.get(step.runId) ?? { thread_id: passSource.threadId, session_id: passSource.sessionId, steps: [] }
    lineage.steps.push({ step_id: step.id, reply_id: step.replyId })
    programLineage.set(step.runId, lineage)
  }
  const result = await materializeGovernedChatCandidate({
    db,
    tenantId,
    fingerprints,
    candidate: validation.candidate,
    originFence,
    inheritedPolicy: {
      schema: producer,
      origin_fence: originFence,
      extraction_confidence: validation.candidate.confidence,
      source_actor_user_id: userId,
      writer_run_id: runId,
      writer_step_id: stepId,
      writer_turn_id: turnId ?? null,
      ...(programSteps && { program_sources: programSteps.map(step => ({ run_id: step.runId, step_id: step.id,
        source_refs: step.evidence!.sources.sourceRefs, broker_receipt_ids: step.evidence!.sources.dealReceipts })) }),
      agent_id: authority.agentId,
      ...(correctionTargetUnitId && { correction_target_unit_id: correctionTargetUnitId }),
      ...(thought && read && {
        topic_number: thought.number,
        topic_sources: thought.sources,
        ...(read.stepId && { source_step_id: read.stepId }),
        ...(read.sourceRef && { read_source_ref: read.sourceRef }),
      }),
    },
    validationContext,
    includeRememberReceipt: !thought && !memoryPass,
    preserveDuplicateObservationTime: true,
    runEvidenceObservedAt: read?.observedAt ?? writer.created_at,
    ...(programLineage.size && { programLineage }),
    ...(read?.mail && { mailSources: [read.mail] }),
    readOriginFence: async trx => {
      if (scope) {
        const live = await requireKnowledgeRunAuthority(trx, scope)
        if (!thought && 'programReadIssue' in live && live.programReadIssue) return undefined
      }
      if (memoryPass) {
        const live = await readProgramSteps(trx)
        if (!live || unsupported(live)) return undefined
      }
      return originFence
    },
    // The writer's observation has its own identity even if the owner stated the same wording.
    createRegistry: async (current, duplicate) => {
      if (targetHead) return createChatRegistry(fingerprints, current, targetHead)
      const naturalKey = `${producer}:${semanticFingerprint.value}`
      if (previous) return createChatRegistry(fingerprints, current, {
        cardinality_key: previous.cardinality_key ?? naturalKey,
        head_key_hash: previous.target_head_key,
      })
      const duplicateHead = duplicate && await readActiveAtomicRelationHead(db, {
        tenantId, unitId: duplicate.id, subjectRefId, primaryScopeRefId: subjectRefId, labelKey: label.key,
      })
      if (duplicateHead) return createChatRegistry(fingerprints, current, duplicateHead)

      const registry = await createChatRegistry(fingerprints, current, { cardinality_key: naturalKey })
      // A revision leaves the natural slot attached to the new value even when an ordinary
      // save or stale correction submits the original wording again.
      const naturalHead = await readKnowledge('head').select(db).select('current_unit_id')
        .where('tenant_id', '=', tenantId).where('workspace_key', '=', TENANT_WORKSPACE_KEY)
        .where('head_key_hash', '=', Buffer.from(registry.resolve(current).targetHeadKeyHash, 'hex'))
        .forUpdate().executeTakeFirst()
      return naturalHead?.current_unit_id && naturalHead.current_unit_id !== duplicate?.id
        ? createChatRegistry(fingerprints, current, { cardinality_key: `${naturalKey}:${id}` }) : registry
    },
    ...(correctsUnitId && { replacement: targetHead
      ? { relation: 'updates', incomingSourceAt: writer.created_at } : { relation: 'new' } }),
    revalidate: async () => {
      const retracted = await isRetracted()
      return { eligible: !retracted, disposition: retracted ? 'rejected' : undefined,
        reasonCode: retracted ? 'OWNER_RETRACTION_KEPT' : reasonCode }
    },
    resolveAuthority: current => ({
      ...resolveChatAuthority(current),
      authorityClass: 'source_explicit',
      confirmationState: 'unreviewed',
      reasonCodes: [reasonCode],
    }),
  })
  const outcome = materializationOutcome(result, 'SARA_CONCLUSION_RECONCILIATION')
  if (outcome.status !== 'activated' && outcome.status !== 'stored') return outcome
  return {
    ...outcome,
    ...(outcome.status === 'activated' && { statement: value }),
    ...(correctsUnitId && { correction: {
      targetUnitId: target?.unit_id,
      superseded: Boolean(target && (result.reasonCode === 'KNOWLEDGE_NEWER_SOURCE_UPDATE' ||
        (targetHead && result.duplicateMerged && result.head?.currentUnitId === result.unitId && result.unitId !== target.unit_id))),
    } }),
  }
}

async function lockOwnConclusionHead(db: Kysely<Database>, scope: Pick<KnowledgeRunScope, 'tenantId' | 'userId'>, subjectRefId: string, unitId: string) {
  const { tenantId, userId } = scope
  // Creation provenance is immutable. A subsequent evidence merge cannot make another writer's
  // assertion become a SARA conclusion that this actor may replace.
  const produced = await readKnowledge('unit').selectAs(db, 'unit')
    .innerJoin(readKnowledge('operation').as('operation'), join => join
      .onRef('operation.tenant_id', '=', 'unit.tenant_id').onRef('operation.workspace_key', '=', 'unit.workspace_key')
      .onRef('operation.operation_id', '=', 'unit.creation_operation_id'))
    .innerJoin('atomic_unit_candidate as candidate', join => join
      .onRef('candidate.tenant_id', '=', 'operation.tenant_id').onRef('candidate.workspace_key', '=', 'operation.workspace_key')
      .onRef('candidate.id', '=', 'operation.candidate_id').onRef('candidate.created_at', '=', 'operation.candidate_created_at'))
    .select('unit.id').where('unit.tenant_id', '=', tenantId).where('unit.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('unit.id', '=', unitId).where('unit.subject_object_ref_id', '=', subjectRefId)
    .where('unit.primary_scope_object_ref_id', '=', subjectRefId)
    .where(sql<string>`candidate.inherited_policy_json->>'schema'`, '=', producer)
    .where(sql<string>`candidate.inherited_policy_json->>'source_actor_user_id'`, '=', userId)
    .executeTakeFirst()
  if (!produced) return undefined

  const head = await readActiveAtomicRelationHead(db, {
    tenantId, unitId, subjectRefId, primaryScopeRefId: subjectRefId, labelKey: label.key,
  })
  if (!head) return undefined
  const assessment = await readKnowledge('head').selectAs(db, 'head')
    .innerJoin(readKnowledge('assessment').as('assessment'), join => join
      .onRef('assessment.tenant_id', '=', 'head.tenant_id').onRef('assessment.workspace_key', '=', 'head.workspace_key')
      .onRef('assessment.unit_id', '=', 'head.current_unit_id').onRef('assessment.id', '=', 'head.current_assessment_id'))
    .select('assessment.resolved_authority_class').where('head.tenant_id', '=', tenantId)
    .where('head.workspace_key', '=', TENANT_WORKSPACE_KEY).where('head.head_key_hash', '=', head.head_key_hash)
    .executeTakeFirst()
  if (assessment && ['source_explicit', 'model_inferred', 'corroborated_observation'].includes(assessment.resolved_authority_class))
    return head
}

type ThoughtQuoteRead = {
  stepId?: string
  observedAt: Date
  sourceRef?: string
  sourceQuote?: string
  mail?: ProactiveMailSource
  citation?: AtomicEvidenceRefV1
  nativeEvidence?: AtomicEvidenceRefV1
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function observedTextSource(value: unknown, quote: string, sourceRef?: string): { sourceRef?: string; quote: string } | undefined {
  if (typeof value === 'string') {
    const match = findQuoteSpan(value, quote)
    return match && { sourceRef, quote: match.quote }
  }
  const fields = record(value)
  const ref = [fields.ref, fields.source_ref, fields.message_ref, fields.final_url, fields.url]
    .find((item): item is string => typeof item === 'string' && item.length > 0) ?? sourceRef
  const children = Array.isArray(value) ? value : Object.entries(fields)
    .filter(([key]) => !runQuoteMetadataFields.has(key)).map(([, child]) => child)
  for (const child of children) {
    const observed = observedTextSource(child, quote, ref)
    if (observed) return observed
  }
  return undefined
}

const mailMessageRef = /^email_message:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu

function thoughtCitation(object: ObjectRef, source: NonNullable<Awaited<ReturnType<typeof readSourceContext>>>,
  locator: AtomicEvidenceRefV1['locator'], quote: string, origin: RunAuthority['origin'] = 'chat'): AtomicEvidenceRefV1 {
  return {
    object, locator, quote, source_hash: source.sourceHash, source_version: source.sourceVersion,
    provenance: { source: 'sara', form: 'inferred', origin },
    observed_at: source.observedAt.toISOString(), role: 'supporting', visibility_scope: source.visibilityScope,
    sensitivity: source.sensitivity === 'restricted' || source.sensitivity === 'sensitive' ? source.sensitivity : 'normal',
    trust_tier: source.trustTier, allowed_use: ['candidate_generation', 'context', 'memory'],
  }
}

function thoughtChatMessageQuery(db: Kysely<Database>, scope: KnowledgeRunScope,
  threadId: string, sourceMessageId: string, proactiveWake: boolean) {
  const { sessionId } = scope
  return readableChatMemoryThreads(db, scope)
    .innerJoin('chat_messages as message', 'message.thread_id', 'thread.id')
    .innerJoin('chat_messages as current', join => join.onRef('current.thread_id', '=', 'thread.id')
      .on('current.id', '=', sourceMessageId))
    .where('thread.id', '=', threadId).where('thread.is_archived', '=', false)
    .where(eb => eb.or([
      eb.and([eb('message.role', '=', 'user'), eb('message.semantic_type', '=', 'plain'),
        chatSourceAdmissionSql('message.message_params')]),
      ...(proactiveWake ? [eb.and([eb('message.id', '=', sourceMessageId), eb('message.role', '=', 'system'),
        eb('message.semantic_type', '=', 'system_notice'), eb('message.message_key', '=', 'chat.runtime.proactiveWake'),
        eb('message.agent_session_id', '=', sessionId)])] : []),
    ]))
    .where('message.ai_context_enabled', '=', true).where('message.deleted_at', 'is', null)
    .where('message.superseded_by_message_id', 'is', null)
    .whereRef('message.created_at', '<=', 'current.created_at')
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM object_ref withheld WHERE withheld.tenant_id=thread.tenant_id
        AND ((withheld.object_type='chat_thread' AND withheld.object_id=thread.id)
          OR (withheld.object_type='chat_turn' AND withheld.object_id=message.chat_turn_id)
          OR (withheld.object_type='chat_message' AND withheld.object_id=message.id))
        AND (withheld.no_ai_usage OR withheld.deleted_at IS NOT NULL OR withheld.visibility_scope IN ('restricted','audit_only'))
    )`)
}

async function readChatMessageQuote(db: Kysely<Database>, scope: KnowledgeRunScope, quote: string, proactiveWake: boolean,
  discloseWake: (messageId: string) => ReturnType<typeof proactiveWakeDisclosure>) {
  const { threadId, sourceMessageId } = scope
  if (!threadId || !sourceMessageId) return
  const message = await thoughtChatMessageQuery(db, scope, threadId, sourceMessageId, proactiveWake)
    .where(sql<boolean>`position(${quote} in message.content)>0`)
    .select(['message.id', 'message.content', 'message.role'])
    .orderBy(sql`message.id = ${sourceMessageId}::uuid`, 'desc')
    .orderBy('message.created_at', 'desc').orderBy('message.id', 'desc')
    .executeTakeFirst()
  if (!message) return
  const start = message.content?.indexOf(quote) ?? -1
  if (!message.content || start < 0) return
  const wakeCarrier = message.role === 'system'
  if (wakeCarrier) {
    // A part of a wake can be withheld: only the text disclosed now proves a quote. A quote that
    // stands in a withheld part is answered exactly like one that stands nowhere.
    const current = await discloseWake(message.id)
    if (!current?.text.includes(quote)) return
  }
  // Citation offsets are UTF-16. PostgreSQL position() counts Unicode code points from one.
  return { messageId: message.id, wakeCarrier, start, position: [...message.content.slice(0, start)].length + 1 }
}

type RunAuthority = Awaited<ReturnType<typeof requireKnowledgeRunAuthority>>
export type PreparedSaraConclusionQuote = {
  scope: KnowledgeRunScope
  quote: string
  origin: RunAuthority['origin']
  agentId: string
  authority: RunAuthority
  sender?: ChatConclusionSenderClass
  read: PreparedThoughtQuote | { reason: string }
  /** Counted here for a refused quote, so the write transaction does not count it under its own locks. */
  runSources?: RunQuoteSources
} | { error: unknown }

type PreparedThoughtQuote =
  | { messageId: string; wakeCarrier: boolean; start: number; position: number }
  | (ThoughtQuoteRead & {
    stepId: string
    budgetCut?: true
    stepQuote?: 'spec' | 'notes'
    artifact: {
      runId: string
      sessionId: string
      agentId: string
      threadId: string | null
      turnId: string | null
      history: boolean
    }
    thoughtRef?: string
  })

/** Discover the quote and inspect its sources before the caller acquires any write locks. */
export async function prepareSaraConclusionQuote(
  db: Kysely<Database>, scope: KnowledgeRunScope, quote: string,
): Promise<PreparedSaraConclusionQuote> {
  return (await prepareSaraConclusionQuotes(db, scope, [quote])).get(quote)!
}

/** All quotes of one call are looked for together: authority, sender, the wake disclosure, the passes
 * over the stored tool results and the source count are read once, not once per quote. */
export async function prepareSaraConclusionQuotes(
  db: Kysely<Database>, scope: KnowledgeRunScope, quotes: readonly string[],
): Promise<ReadonlyMap<string, PreparedSaraConclusionQuote>> {
  const asked = [...new Set(quotes)]
  const prepared = new Map<string, PreparedSaraConclusionQuote>()
  if (!asked.length) return prepared
  try {
    const authority = await requireKnowledgeRunAuthority(db, scope)
    const allowed = await semanticMemoryLearningAllowed(db, scope.tenantId, 'research_results', authority.origin === 'chat')
    const sender = allowed && authority.origin === 'chat'
      ? await readChatSourceSenderClass(db, scope.threadId!, scope.sourceMessageId!, scope.tenantId) : undefined
    const refusal = !allowed ? { reason: 'RESEARCH_LEARNING_DISABLED_OR_INSTRUCTION_REQUIRED' }
      : sender === null || (sender === 'machine' && !authority.plannerQuestion) ? { reason: 'RUN_SOURCE_UNAVAILABLE' }
      : undefined
    const outcomes: ReadonlyMap<string, ThoughtQuoteOutcome> = refusal
      ? new Map(asked.map(quote => [quote, { read: refusal }]))
      : await readThoughtFindingQuotes(db, scope, asked, authority.origin)
    let sources: Promise<RunQuoteSources> | undefined
    for (const quote of asked) {
      try {
        const outcome = outcomes.get(quote)!
        if ('error' in outcome) throw outcome.error
        const { read } = outcome
        const runSources = 'reason' in read ? await (sources ??= describeRunQuoteSources(db, scope)) : undefined
        prepared.set(quote, { scope, quote, origin: authority.origin, agentId: authority.agentId, authority, sender, read,
          ...(runSources && { runSources }) })
      } catch (error) {
        prepared.set(quote, { error })
      }
    }
  } catch (error) {
    // Surface preparation failure only if this finding still needs to be written.
    for (const quote of asked) prepared.set(quote, { error })
  }
  return prepared
}

type ThoughtQuoteOutcome = { read: PreparedThoughtQuote | { reason: string } } | { error: unknown }

async function readThoughtFindingQuotes(db: Kysely<Database>,
  scope: KnowledgeRunScope, quotes: readonly string[],
  origin: RunAuthority['origin'],
): Promise<ReadonlyMap<string, ThoughtQuoteOutcome>> {
  const { tenantId, userId, sessionId, runId, stepId, threadId } = scope
  const repositoryScope = agentSessionScope(tenantId, db)
  const writer = await sourceRegistrationReadWriterStep(repositoryScope, sessionId, runId, stepId)
  const current = { createdAt: writer.created_at, startedAt: writer.started_at, stepIndex: writer.step_index }
  const outcomes = new Map<string, ThoughtQuoteOutcome>()
  const reasons = new Map(quotes.map(quote => [quote, 'TOPIC_QUOTE_NOT_OBSERVED']))

  const disclosures = new Map<string, ReturnType<typeof proactiveWakeDisclosure>>()
  const discloseWake = (messageId: string) => {
    let disclosure = disclosures.get(messageId)
    if (!disclosure) disclosures.set(messageId, disclosure = proactiveWakeDisclosure(db, tenantId, threadId!, userId, messageId))
    return disclosure
  }
  for (const quote of quotes) {
    try {
      const message = await readChatMessageQuote(db, scope, quote, origin === 'proactive_wake', discloseWake)
      if (message) outcomes.set(quote, { read: message })
    } catch (error) {
      outcomes.set(quote, { error })
    }
  }

  for (const lookup of ['current', 'history'] as const) {
    if (lookup === 'history' && !threadId) continue
    const open = quotes.filter(quote => !outcomes.has(quote))
    if (!open.length) break
    let reads: Awaited<ReturnType<typeof openFindingReads>>
    try {
      reads = await openFindingReads(db, scope, current, lookup, open)
    } catch (error) {
      for (const quote of open) outcomes.set(quote, { error })
      break
    }
    for (const quote of open) {
      try {
        const found = await readQuoteFromReads(db, scope, quote, lookup, current.startedAt, origin, reads(quote),
          reason => reasons.set(quote, reason))
        if (found) outcomes.set(quote, { read: found })
      } catch (error) {
        outcomes.set(quote, { error })
      }
    }
  }
  for (const quote of quotes)
    if (!outcomes.has(quote)) outcomes.set(quote, { read: { reason: reasons.get(quote)! } })
  return outcomes
}

/** One pass over the stored results for all open quotes. A result is then loaded once, and only when a
 * quote can stand in it or it was shortened; one set check asks the documents for all quotes. */
async function openFindingReads(db: Kysely<Database>, scope: KnowledgeRunScope,
  current: { createdAt: Date; startedAt: Date; stepIndex: number }, lookup: 'current' | 'history', quotes: readonly string[]) {
  const { tenantId } = scope
  const repositoryScope = agentSessionScope(tenantId, db)
  const history = lookup === 'history'
  // In earlier turns a shortened read can only prove a quote through its mail or its documents.
  const selection = history
    ? { includeEarlierToolResults: true, budgetCutDomains: ['email', 'document'] } as const
    : { sameRunOnly: true } as const
  const candidates = await listFindingQuoteSourceCandidates(repositoryScope, scope, quotes,
    { ...current, ...selection, includeBudgetCutReads: true }, lookup)
  type Candidate = (typeof candidates)[number]
  const decode = (step: Candidate & { result_json: Record<string, any> | null }) => {
    const raw = step.result_json?.tool_result
    const decoded = decodeRunQuoteResult(raw)
    const plainText = typeof decoded === 'string' ? decoded : undefined
    const resultList = Array.isArray(decoded) ? decoded : undefined
    const payload = record(decoded)
    const body = record(payload.result)
    const data = Object.keys(body).length ? body : payload
    if ([payload.status, data.status].some(status =>
      ['error', 'failed', 'rejected', 'denied', 'blocked'].includes(String(status)))) return []
    const args = { ...step.input_json, ...step.normalized_input_json }
    const domain = args.domain ?? args.source ?? args.object_type
    const workspaceRead = ['workspace_read', 'read_source'].includes(step.tool_key)
    const budgetCut = record(step.result_json?.persistence).reason === 'step_result_budget_exceeded'
    const returnedRefs = (budgetCut && payload !== data ? [payload, data] : [data]).flatMap(body => {
      const refs = record(body.provenance).source_refs
      return Array.isArray(refs) ? refs.filter((item): item is string => typeof item === 'string') : []
    })
    return [{ step, raw, plainText, resultList, payload, data, args, domain, workspaceRead, budgetCut, returnedRefs,
      shortenedMail: budgetCut && workspaceRead && domain === 'email' }]
  }
  const loaded = new Map<string, ReturnType<typeof decode>>()
  const askedDocuments = new Set<string>()
  const documentCandidates = new Map(quotes.map(quote => [quote, new Set<string>()]))

  return async function* pagesFor(quote: string) {
    const index = quotes.indexOf(quote)
    const mine = candidates.filter(step => step.budget_cut || step.quote_matches[index] === true)
    for (let at = 0; at < mine.length; at += DEFAULT_PAGE_SIZE) {
      const page = mine.slice(at, at + DEFAULT_PAGE_SIZE)
      const missing = page.filter(step => !loaded.has(step.id))
      if (missing.length) {
        const results = await readFindingQuoteStepResults(repositoryScope, missing.map(step => step.id))
        for (const step of missing) loaded.set(step.id, decode({ ...step, result_json: results.get(step.id) ?? null }))
      }
      const reads = page.flatMap(step => loaded.get(step.id)!)
      // One set check each for the page's documents and mails, before any rights check or load per read.
      const documentRefs = [...new Set(reads.flatMap(read => read.budgetCut && read.workspaceRead && read.domain === 'document'
        ? read.returnedRefs : []))].filter(ref => !askedDocuments.has(ref))
      if (documentRefs.length) {
        const holding = await listDocumentQuoteCandidatesByQuote(db, { tenantId, refs: documentRefs, quotes })
        for (const [asked, refs] of holding) for (const ref of refs) documentCandidates.get(asked)!.add(ref)
        for (const ref of documentRefs) askedDocuments.add(ref)
      }
      yield { reads, quoteDocuments: documentCandidates.get(quote)! }
    }
  }
}

async function readQuoteFromReads(db: Kysely<Database>, scope: KnowledgeRunScope, quote: string,
  lookup: 'current' | 'history', startedAt: Date, origin: RunAuthority['origin'],
  pages: ReturnType<Awaited<ReturnType<typeof openFindingReads>>>,
  refuse: (reason: string) => void,
): Promise<PreparedThoughtQuote | undefined> {
  const { tenantId, userId } = scope
  const history = lookup === 'history'
  const mailObservations = new Map<string, Awaited<ReturnType<typeof collectProactiveMailObservations>>>()
  // Several reads return the same document. One that was opened without the quote is not opened
  // again; only misses are remembered, every hit is read and checked where it is used.
  const documentsWithout = new Set<string>()
  const readDocumentQuote = async (refs: readonly string[]) => {
    const unread = refs.filter(ref => !documentsWithout.has(ref))
    const found = await readRunDocumentQuote(db, { tenantId, userId, refs: unread, quote })
    if (!found) for (const ref of unread) documentsWithout.add(ref)
    return found
  }
  for await (const { reads, quoteDocuments } of pages) {
    // An earlier shortened mail read proves a quote only through one of its mails.
    const shortenedRefs = history ? reads.flatMap(read => read.shortenedMail
      ? read.returnedRefs.filter(ref => mailMessageRef.test(ref)) : []) : []
    const quoteMails = shortenedRefs.length
      ? (await new EmailRetrievalGatewayService(db).readStoredMessageQuoteCandidates({
        tenantId, userId, refs: shortenedRefs, quote })).matchingRefs
      : new Set<string>()
    const lacksQuoteMail = (refs: readonly string[]) => !refs.some(ref => quoteMails.has(ref))
    let historicalMail: Awaited<ReturnType<typeof authorizeShortenedHistoricalMailArtifacts>> | undefined
    for (const { step, raw, plainText, resultList, payload, data, args, domain, workspaceRead, budgetCut, returnedRefs,
      shortenedMail } of reads) {
      const documentRead = workspaceRead && domain === 'document'
      const authored = !history && runAuthoredArtifactTools.some(key => key === step.tool_key)
      const artifact = { runId: step.run_id, sessionId: step.session_id, agentId: step.agent_id,
        threadId: step.thread_id, turnId: step.turn_id, history }
      const receiptBase = { stepId: step.id, observedAt: step.created_at, artifact,
        ...(budgetCut && { budgetCut: true as const }) }
      if (authored) {
        const text = findRunQuoteText(step.input_json?.spec, quote)
        const span = text === undefined ? undefined : findQuoteSpan(text, quote)
        if (span) return { ...receiptBase, sourceQuote: span.quote, stepQuote: 'spec' }
        continue
      }
      // Only returned content proves a quote. Arguments and provenance/coverage metadata are not evidence.
      const defaultRef = [data.ref, data.final_url, data.url]
        .find((item): item is string => typeof item === 'string')
      const observed = budgetCut ? undefined : observedTextSource([
        ...workspaceQuoteContent(data, plainText),
        ...(history ? [resultList, data.warnings, record(record(data.read_adapter_meta).answerability).directive] : []),
      ], quote, defaultRef)
      if (!observed && !history && step.tool_key === 'workspace_read') {
        const note = observedTextSource(workspaceQuoteNotes(record(payload.result), payload), quote)
        if (note) return { ...receiptBase, sourceQuote: note.quote, stepQuote: 'notes' }
      }
      if (budgetCut && !documentRead && !shortenedMail) continue
      if (history && shortenedMail && lacksQuoteMail(returnedRefs)) continue
      const historicalContent = history && !budgetCut && !observed ? observedTextSource(Object.fromEntries(
        Object.entries(data).filter(([key]) => ![
          'input', 'arguments', 'request', 'selector', 'selectors', 'provenance', 'read_adapter_meta', 'coverage', 'meta',
          'argument_repairs', 'next_action', 'status', 'schema', 'tool', 'tool_name', 'canonical_receipt',
        ].includes(key))), quote, defaultRef) : undefined
      if (!budgetCut && !observed && !historicalContent) continue
      // A shortened document read proves a quote only through its documents: look there first
      // and check the rights of the read only when one of them holds the quote.
      const shortenedDocument = budgetCut && documentRead
        ? await readDocumentQuote(returnedRefs.filter(ref => quoteDocuments.has(ref))) : undefined
      if (shortenedDocument === null) continue
      if (history) {
        const historicalScope = { tenantId, requestedByUserId: userId, before: startedAt, quote }
        if (shortenedMail) {
          historicalMail ??= await authorizeShortenedHistoricalMailArtifacts(db, historicalScope, reads.flatMap(read => {
            if (!read.shortenedMail || lacksQuoteMail(read.returnedRefs)) return []
            return [{ stepId: read.step.id, sourceRunId: read.step.run_id, toolKey: read.step.tool_key,
              args: read.args, text: typeof read.raw === 'string' ? read.raw : JSON.stringify(read.raw ?? null) }]
          }))
        }
        const authorized = shortenedMail ? historicalMail?.get(step.id) : await authorizeHistoricalToolArtifact(db, {
          ...historicalScope, sourceRunId: step.run_id, toolKey: step.tool_key, args,
          text: typeof raw === 'string' ? raw : JSON.stringify(raw ?? null),
        })
        if (typeof authorized === 'object') throw authorized.error
        if (!authorized) {
          if (!budgetCut) refuse('RUN_SOURCE_UNAVAILABLE')
          continue
        }
      }

      const observedRef = (observed ?? historicalContent)?.sourceRef ?? (returnedRefs.length === 1 ? returnedRefs[0] : undefined)
        ?? (!budgetCut && plainText && typeof args.record_ref === 'string' ? args.record_ref : undefined)
      const document = documentRead
        ? shortenedDocument ?? await readDocumentQuote(observedRef ? [observedRef] : []) : null
      if (documentRead && !document) continue
      const sourceRef = document?.ref ?? observedRef
      const sourceQuote = document?.quote ?? observed?.quote ?? historicalContent?.quote
      const receipt = {
        ...receiptBase, sourceRef, sourceQuote,
      }
      if (history) {
        const object: ObjectRef = { tenant_id: tenantId, object_type: 'chat_run', object_id: step.run_id }
        const source = await readSourceContext(db, object)
        if (source && (!source.visible || ['restricted', 'audit_only'].includes(source.visibilityScope))) {
          refuse('RUN_SOURCE_UNAVAILABLE')
          continue
        }
      }

      const returnedMail = returnedRefs.filter(ref => mailMessageRef.test(ref))
      if (domain === 'email' || domain === 'mail' || /^email_(?:thread|message)_/u.test(step.tool_key) ||
          /^email_(?:thread|message):/u.test(sourceRef ?? '') || (!sourceRef && returnedMail.length)) {
        let selectedRefs = sourceRef && mailMessageRef.test(sourceRef) ? [sourceRef] : returnedMail
        const origin = history
          ? { ...scope, runId: step.run_id, sessionId: step.session_id, turnId: step.turn_id, stepId: undefined }
          : scope
        let observations: Awaited<ReturnType<typeof collectProactiveMailObservations>> | undefined
        let unreadableObservation = false
        if (budgetCut && selectedRefs.length) {
          const key = JSON.stringify([origin.runId, origin.sessionId, origin.turnId, origin.stepId])
          observations = mailObservations.get(key)
          if (!observations) {
            observations = await collectProactiveMailObservations(db, { ...origin, quote, selectedRefs })
            mailObservations.set(key, observations)
          }
          const observedRefs = selectedRefs.filter(ref => observations.has(ref))
          const { readableRefs, matchingRefs } = await new ProcessingEmailRetrievalGatewayService(db)
            .readStoredMessageQuoteCandidates({ tenantId, userId, refs: observedRefs, quote,
              ...(!history && { matchWhitespace: true as const }) })
          // Restricted observations still deny the finding even though their text is unavailable.
          unreadableObservation = observedRefs.some(ref => !readableRefs.has(ref))
          selectedRefs = observedRefs.filter(ref => matchingRefs.has(ref))
        }
        if (!budgetCut || selectedRefs.length || unreadableObservation)
          refuse('MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED')
        for (const ref of selectedRefs) {
          const mail = await readProactiveMailEvidence(db, { ...origin, quote, selectedRefs: [ref] }, db, observations)
          if (mail.status === 'rejected') {
            if (mail.reason !== 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED') refuse(mail.reason)
            continue
          }
          const source = mail.sources[0]
          if (!source) continue
          const labels = (await new KyselyEmailInboundGateVerdictReader(db)
            .readMailLabels({ tenantId, authorizedMessageIds: [source.object.object_id] })).get(source.object.object_id)
          if (!labels || labels.length) {
            refuse(labels?.includes('spam') ? 'MAIL_SPAM' : 'MAIL_SOURCE_NOT_ADMITTED')
            continue
          }
          return { ...receipt, sourceRef: ref, sourceQuote: source.text.slice(source.quoteStart, source.quoteEnd), mail: source }
        }
        continue
      }

      if (domain === 'my_background_work' && args.read_mode === 'topics') {
        const thoughtRef = sourceRef ?? (typeof args.record_ref === 'string' ? args.record_ref : undefined)
        const { readThoughtSource } = await import('../ProactiveThoughtService')
        const readable = thoughtRef && await readThoughtSource(db, { tenantId, userId }, thoughtRef)
        if (!readable) {
          refuse('TOPIC_SOURCE_NOT_READABLE')
          continue
        }
        return { ...receipt, sourceRef: readable.ref, thoughtRef: readable.ref }
      }

      const [objectType, objectId] = sourceRef?.split(':') ?? []
      const object = ObjectRefSchema.safeParse({ tenant_id: tenantId, object_type: objectType, object_id: objectId })
      const source = object.success ? await readSourceContext(db, object.data) : undefined
      if (!object.success || !source) {
        if (!documentRead) return receipt
        refuse('RUN_SOURCE_UNAVAILABLE')
        continue
      }
      if (!source.visible || ['restricted', 'audit_only'].includes(source.visibilityScope)) {
        refuse('RUN_SOURCE_UNAVAILABLE')
        continue
      }
      const nativeEvidence: AtomicEvidenceRefV1 = document
        // The quote was found at this place of the stored text: the document is cited as a saved statement cites it.
        ? thoughtCitation(object.data, source, { type: 'text_span', segment_ref: object.data,
          start_offset: document.startOffset, end_offset: document.startOffset + document.quote.length },
        document.quote, origin)
        : {
          object: object.data, source_hash: source.sourceHash, source_version: source.sourceVersion,
          locator: { type: 'whole_object' }, role: 'contextual', observed_at: source.observedAt.toISOString(),
          visibility_scope: source.visibilityScope, sensitivity: source.sensitivity === 'restricted' || source.sensitivity === 'sensitive'
            ? source.sensitivity : 'normal',
          trust_tier: source.trustTier, allowed_use: ['candidate_generation', 'context', 'memory'],
        }
      return { ...receipt, nativeEvidence }
    }
  }
  return undefined
}

async function revalidateThoughtQuote(db: Kysely<Database>, scope: KnowledgeRunScope, quote: string,
  prepared: PreparedThoughtQuote): Promise<ThoughtQuoteRead | { reason: string }> {
  const { tenantId, userId, sessionId, threadId, sourceMessageId } = scope
  const unavailable = { reason: 'RUN_SOURCE_UNAVAILABLE' }

  if ('messageId' in prepared) {
    if (!threadId || !sourceMessageId) return unavailable
    const { messageId, wakeCarrier, start, position } = prepared
    const message = await thoughtChatMessageQuery(db, scope, threadId, sourceMessageId, wakeCarrier)
      .where('message.id', '=', messageId).where('message.role', '=', wakeCarrier ? 'system' : 'user')
      .where(sql<boolean>`position(${quote} in message.content) = ${position}`)
      .select('message.id').forUpdate('message').executeTakeFirst()
    if (!message) return unavailable
    const registered = await registerCanonicalChatMessageSource(db, {
      tenantId, userId, messageId, ...(wakeCarrier && { proactiveWake: { threadId, sessionId } }),
    })
    if (!registered.ok) return unavailable
    const object: ObjectRef = { tenant_id: tenantId, object_type: 'chat_message', object_id: messageId }
    const source = await readSourceContext(db, object)
    if (!source?.visible || ['restricted', 'audit_only'].includes(source.visibilityScope)) return unavailable
    return {
      observedAt: source.observedAt, sourceRef: `chat_message:${messageId}`,
      citation: thoughtCitation(object, source, { type: 'text_span', segment_ref: object,
        start_offset: start, end_offset: start + quote.length }, quote, wakeCarrier ? 'proactive_wake' : 'chat'),
    }
  }

  const { artifact, stepId, observedAt, thoughtRef, budgetCut, stepQuote, ...read } = prepared
  const repositoryScope = agentSessionScope(tenantId, db)
  const writer = await sourceRegistrationReadWriterStep(repositoryScope, sessionId, scope.runId, scope.stepId)
  const exact = await listRunningToolArtifactSourcesPage(repositoryScope, scope, quote, {
    createdAt: writer.created_at, startedAt: writer.started_at, stepIndex: writer.step_index,
    ...(artifact.history ? { includeEarlierToolResults: true } : { sameRunOnly: true }),
    ...(budgetCut && { includeBudgetCutReads: true as const }),
  }, { sourceRunId: artifact.runId, stepId })
  const step = exact.rows[0]
  if (!step || step.session_id !== artifact.sessionId || step.agent_id !== artifact.agentId ||
      step.thread_id !== artifact.threadId || step.turn_id !== artifact.turnId ||
      step.created_at.getTime() !== observedAt.getTime()) return unavailable
  if (stepQuote) {
    const payload = record(decodeRunQuoteResult(step.result_json?.tool_result))
    const values = stepQuote === 'spec' ? step.input_json?.spec : workspaceQuoteNotes(record(payload.result), payload)
    const text = findRunQuoteText(values, quote, stepQuote === 'notes' ? runQuoteMetadataFields : undefined)
    if (text === undefined || findQuoteSpan(text, quote)?.quote !== read.sourceQuote) return unavailable
  }

  if (read.mail) {
    if (await revalidateProactiveMailSource(db, scope, read.mail))
      return { reason: 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED' }
    const id = read.mail.object.object_id
    const labels = (await new KyselyEmailInboundGateVerdictReader(db)
      .readMailLabels({ tenantId, authorizedMessageIds: [id] })).get(id)
    if (!labels || labels.length)
      return { reason: labels?.includes('spam') ? 'MAIL_SPAM' : 'MAIL_SOURCE_NOT_ADMITTED' }
  }

  const thoughtNumber = thoughtRef && /^topic:([1-9]\d*)$/u.exec(thoughtRef)?.[1]
  if (thoughtNumber) {
    const { readOwnBackgroundBinding } = await import('../read-adapters/BackgroundWorkReadAdapter')
    const binding = await readOwnBackgroundBinding(db, scope).catch(error => {
      if (error instanceof ReadAdapterRequestError && error.code === 'not_found') return null
      throw error
    })
    const thought = binding && await db.selectFrom('agent_session_pending_event').select('id')
      .where('tenant_id', '=', tenantId).where('session_id', '=', binding.settings.session_id)
      .where('event_type', '=', 'proactive.topic').where('dedupe_key', '=', `proactive:topic:${thoughtNumber}`)
      .where(sql<boolean>`event_payload->>'schema' = 'sara.topic.v1'`).forShare().executeTakeFirst()
    if (!thought) return { reason: 'TOPIC_SOURCE_NOT_READABLE' }
  }

  if (read.nativeEvidence) {
    const evidence = read.nativeEvidence
    const current = await db.selectFrom('object_ref').select(['id', 'source_hash', 'source_version', 'visibility_scope'])
      .where('tenant_id', '=', tenantId).where('object_type', '=', evidence.object.object_type)
      .where('object_id', '=', evidence.object.object_id)
      .where('deleted_at', 'is', null).where('no_ai_usage', '=', false).forShare().executeTakeFirst()
    if (!current || current.source_hash.toLowerCase() !== evidence.source_hash ||
        String(current.source_version) !== evidence.source_version || current.visibility_scope !== evidence.visibility_scope)
      return unavailable
    if (evidence.role === 'supporting')
      return { ...read, stepId, observedAt, citation: evidence, nativeEvidence: undefined }
  }

  let citation: AtomicEvidenceRefV1 | undefined
  if (artifact.history) {
    const object: ObjectRef = { tenant_id: tenantId, object_type: 'chat_run', object_id: artifact.runId }
    if (!await readSourceContext(db, object)) {
      const sourcePayload = { run_id: artifact.runId, session_id: artifact.sessionId,
        actor_user_id: userId, agent_id: artifact.agentId }
      await registerRunningToolArtifact(db, scope, {
        sourceRunId: artifact.runId, sourceScope: { threadId: artifact.threadId, turnId: artifact.turnId },
        sourceHash: hashCanonicalJson(sourcePayload), sourcePayload, createdAt: observedAt,
      })
    }
    const source = await readSourceContext(db, object)
    if (!source?.visible || ['restricted', 'audit_only'].includes(source.visibilityScope)) return unavailable
    citation = thoughtCitation(object, source,
      { type: 'tool_artifact', artifact_ref: object, result_path: ['steps', `step-${stepId}`, 'tool_result'] }, read.sourceQuote ?? quote)
  }

  return { ...read, stepId, observedAt, citation }
}
