import { readKnowledge } from '../../db/repositories/knowledgeRead'
import { CHAT_OWNER_FEEDBACK_MESSAGE_KEY } from '@sara/contracts'
import { readChatOwnerFeedback } from '../chat/ChatOwnerFeedbackSource'
import { isDeepStrictEqual } from 'node:util'
import {
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from '../chat/ChatAtomicUnitMaterializationContract'
import { z } from 'zod'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { readActiveAtomicRelationHead, readRetractedAtomicAssertion } from '../../db/repositories/atomicUnitMaterialization'
import { readThreadDecisionTargetsPage } from '../../db/repositories/atomicUnitMemoryTargets'
import { readAtomicUnitGovernedFence } from './AtomicUnitGovernedSemanticAdapter'
import {
  createChatAtomicUnitSourceRegistrationService,
  registerCanonicalChatMessageSource,
} from '../chat/ChatAtomicUnitSourceRegistrationService'
import { chatMessageSender, chatMessageSenderRole, isOwnerSenderClass } from '../chat/ChatMessageSender'
import type { AgreementCommitResult, CommitAgreementInput, CommitAgreementContext, MemoryDecisionCorrection } from '../chat/memoryContracts'
import { readMemoryPassOwnerSource, requireChatMemoryPassAuthority, type ChatMemoryPassAuthority } from '../chat/memory-pass/ChatMemoryPassAuthority'
import { redactSensitiveText } from '../logging/SensitiveLogRedaction'
import {
  createChatRegistry,
  ensureStatementUserSubject,
  materializeGovernedChatCandidate,
  readChatMemoryConstraintHeads,
  readSourceContext,
} from '../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
import { semanticMemoryLearningAllowed } from '../../settings/semantic-memory/SemanticMemoryLearningPolicy'
import { getAtomicUnitProductionRuntime } from './AtomicUnitProductionRuntime'
import { createAtomicUnitFingerprintRuntime } from './AtomicUnitRuntimeFactory'
import { stableOperationId, TENANT_WORKSPACE_KEY } from './AtomicUnitStore'
import {
  CHAT_MEMORY_AGREEMENT_PRODUCER,
  evidenceRefAddress,
  ObjectRefSchema,
  StringValueSchema,
  TypedValueSchema,
  type AtomicEvidenceRefV1,
  type AtomicUnitCandidateV1,
  type ObjectRef,
  type SourceClass,
} from './AtomicUnitTypes'
import { KnowledgeRetractionService } from './KnowledgeRetractionService'
import { ObjectWikiItemActionError } from '../semantic-memory/wiki/ObjectWikiItemActionContracts'
import { renderTypedValue } from './AtomicUnitProjectionRenderer'
import { explicitMemoryOwnerClass } from './MemoryWriteJudgment'
import { ensureFixedRuleNumber, fixedRuleIsCurrent, fixedRuleReceiptFields } from '../chat/memory-pass/ChatMemoryPassReceipt'

const producer = CHAT_MEMORY_AGREEMENT_PRODUCER
const agreementLabel = 'chat.confirmed_decision'
const noteLabel = 'sara.chat_note'
export const FIXED_CHAT_RULE_LABEL = 'chat.stable_constraint'
const messageIdSchema = z.string().uuid()

type FixedRuleScope = 'thread' | 'user'
export type FixedRuleHead = { unitId: string; version: number; scope: FixedRuleScope; value: string }

export interface FixedRuleConfirmation {
  scope: FixedRuleScope
  value: string
  proposalMessageId: string
  proposalQuote: string
  confirmationMessageId: string
  confirmationQuote: string
  heads: readonly FixedRuleHead[]
  policyFilteredCount: number
  target?: FixedRuleHead
  replayedTargetId?: string
}

function fixedRuleCandidateId(
  source: ChatMemoryPassAuthority['source'],
  proof: Pick<FixedRuleConfirmation, 'scope' | 'proposalMessageId' | 'value' | 'confirmationMessageId'>,
  targetUnitId?: string,
) {
  return stableOperationId('chat-memory-confirmed-rule-v1', {
    tenantId: source.tenantId, threadId: source.threadId, proposedId: proof.proposalMessageId,
    confirmingId: proof.confirmationMessageId, value: proof.value, scope: proof.scope, targetUnitId,
  })
}

export async function readConfirmedRuleReplay(
  db: Kysely<Database>, { source }: ChatMemoryPassAuthority,
  proof: Pick<FixedRuleConfirmation, 'proposalMessageId' | 'value' | 'confirmationMessageId'>,
  heads: readonly FixedRuleHead[], targetUnitId: string,
) {
  const matching = heads.filter(head => head.value === proof.value)
  if (!matching.length) return
  const operations = await readKnowledge('operation').select(db).select('unit_id')
    .where('tenant_id', '=', source.tenantId).where('workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('candidate_id', 'in', matching.map(head => fixedRuleCandidateId(source, { ...proof, scope: head.scope }, targetUnitId)))
    .where('outcome', '=', 'activated').execute()
  const activeMatches = matching.filter(head => operations.some(operation => operation.unit_id === head.unitId))
  if (activeMatches.length === 1) return activeMatches[0]
}

export async function readFixedRuleHeads(
  db: Kysely<Database>, { source }: ChatMemoryPassAuthority, exactUnitIds?: readonly string[],
): Promise<{ heads: FixedRuleHead[]; policyFilteredCount: number } | undefined> {
  if (exactUnitIds?.length === 0) return { heads: [], policyFilteredCount: 0 }
  const rules = await readChatMemoryConstraintHeads(db, {
    tenantId: source.tenantId, userId: source.requestedByUserId, threadId: source.threadId,
  }, exactUnitIds)
  if (!rules) return
  const heads: FixedRuleHead[] = []
  for (const { assertion, head, scope } of rules.units) {
    const ownScope = scope.scope_type === 'user' && scope.scope_id === source.requestedByUserId ? 'user'
      : scope.scope_type === 'chat_thread' && scope.scope_id === source.threadId ? 'thread' : undefined
    if (!ownScope) continue
    const value = StringValueSchema.safeParse(assertion.value)
    if (!value.success || head.exposure_state !== 'active') return
    heads.push({ unitId: assertion.unit_id, version: head.head_version, scope: ownScope, value: value.data.value })
  }
  return { heads: heads.sort((left, right) => left.unitId.localeCompare(right.unitId)),
    policyFilteredCount: rules.policyFilteredCount }
}

const contextSubjects = {
  task: 'task',
  initiative: 'initiative',
  company: 'company',
  person: 'contact',
  contact: 'contact',
} as const

export class AgreementCommitError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'AgreementCommitError'
  }
}

function agreementSourceRestricted(context: NonNullable<Awaited<ReturnType<typeof readSourceContext>>>): boolean {
  return !context.visible || context.deleted || context.noAiUsage ||
    context.visibilityScope === 'restricted' || context.visibilityScope === 'audit_only' ||
    context.sensitivity === 'sensitive' || context.sensitivity === 'restricted'
}

export async function agreementSourceAllowed(db: Kysely<Database>, ref: ObjectRef): Promise<boolean> {
  const context = await readSourceContext(db, ref)
  return !context || !agreementSourceRestricted(context)
}

/** Before provider egress, honor existing policy even if a source has yet to be registered. */
export async function agreementJudgmentSourcesAllowed(
  db: Kysely<Database>, { source }: ChatMemoryPassAuthority, proposalId: string, confirmationId: string,
): Promise<boolean> {
  const refs: Pick<ObjectRef, 'object_type' | 'object_id'>[] = [
    { object_type: 'chat_thread', object_id: source.threadId },
    { object_type: 'chat_run', object_id: source.sourceRunId },
    { object_type: 'chat_turn', object_id: source.turnId },
    { object_type: 'chat_message', object_id: proposalId },
    { object_type: 'chat_message', object_id: confirmationId },
  ]
  const admitted = await Promise.all(refs.map(ref => agreementSourceAllowed(db, { ...ref, tenant_id: source.tenantId })))
  return admitted.every(Boolean)
}

type DecisionReceipt = NonNullable<Awaited<ReturnType<KnowledgeRetractionService['readReceiptUnit']>>>

/** Bind the AU4 evidence to the current source rows before judgment and again before correction. */
export async function readMemoryDecisionEvidence(
  db: Kysely<Database>, authority: ChatMemoryPassAuthority, assertion: DecisionReceipt, lock = false,
) {
  const { source } = authority
  if (!assertion.activated || assertion.exposure_state !== 'active' || assertion.source_state === 'inactive' ||
      assertion.sources_available !== assertion.sources_total) return
  if (lock) {
    const refs = [...new Set([...assertion.lineage.sources, ...assertion.lineage.evidence_refs].map(ref => ref.object_ref_id))]
    const messages = [...new Set(assertion.lineage.evidence_refs.filter(ref => ref.object_type === 'chat_message').map(ref => ref.object_id))]
    if (messages.length) {
      const locked = await db.selectFrom('chat_messages').select('id').where('thread_id', '=', source.threadId)
        .where('id', 'in', messages).orderBy('id').forShare().execute()
      if (locked.length !== messages.length) return
    }
    if (refs.length) {
      const locked = await db.selectFrom('object_ref').select('id').where('tenant_id', '=', source.tenantId)
        .where('id', 'in', refs).orderBy('id').forShare().execute()
      if (locked.length !== refs.length) return
    }
  }
  const lineage = [...assertion.lineage.sources, ...assertion.lineage.evidence_refs]
  const verified = await Promise.all(lineage.map(async ref => {
    const refObject = ObjectRefSchema.safeParse({ tenant_id: source.tenantId, object_type: ref.object_type, object_id: ref.object_id })
    if (!refObject.success || ref.source_state === 'no_longer_available') return false
    const context = await readSourceContext(db, refObject.data)
    return Boolean(context && !agreementSourceRestricted(context) && context.sourceVersion === ref.source_version &&
      context.sourceHash === ref.source_hash)
  }))
  if (verified.some(allowed => !allowed)) return
  const chatEvidence = assertion.lineage.evidence_refs.filter(ref => ref.object_type === 'chat_message')
  if (!chatEvidence.length) return
  const evidence = await Promise.all(chatEvidence.map(async ref => {
    const message = await db.selectFrom('chat_messages').select(['content', 'created_at', 'role', 'message_params'])
      .where('thread_id', '=', source.threadId).where('id', '=', ref.object_id).executeTakeFirst()
    if (!message?.content || (message.role !== 'user' && message.role !== 'assistant') ||
        !await readMemoryPassOwnerSource(db, authority, ref.object_id, message.content, undefined, undefined, message.role, true)) return
    return { id: ref.object_id, objectRefId: ref.object_ref_id, role: ref.role, sender: await chatMessageSender(db, { ...message, tenant_id: source.tenantId }),
      message: message.content, at: message.created_at.toISOString(), version: ref.source_version, hash: ref.source_hash }
  }))
  if (evidence.some(ref => !ref)) return
  return evidence.filter(ref => ref !== undefined)
}

/** Load the precise, policy-admitted decision and original evidence behind one offered target. */
export async function readMemoryDecisionTarget(db: Kysely<Database>, authority: ChatMemoryPassAuthority, unitId: string) {
  const { source } = authority
  const key = (await readThreadDecisionTargetsPage(db, source, null, { unitId })).rows[0]
  if (!key) return
  const lookup = { tenantId: source.tenantId, userId: source.requestedByUserId, unitId,
    objectType: key.subject_type, objectId: key.subject_id }
  const reader = new KnowledgeRetractionService(db)
  const assertion = await reader.readReceiptUnit(lookup)
  if (!assertion?.activated || assertion.exposure_state !== 'active' || assertion.source_state === 'inactive' ||
      assertion.sources_available !== assertion.sources_total) return
  const value = TypedValueSchema.safeParse(assertion.value)
  if (!value.success) return
  const proof = await readMemoryDecisionEvidence(db, authority, assertion)
  if (!proof) return
  if (key.label_key === 'chat.source_fact' && !proof.some(ref => ref.sender === 'owner')) return
  const prepared = await reader.prepareCorrection(lookup, source.threadId).catch(error => {
    if (error instanceof ObjectWikiItemActionError) return
    throw error
  })
  if (!prepared?.expected_head_versions || !Object.keys(prepared.expected_head_versions).length) return
  const fence = await readAtomicUnitGovernedFence(db, source.tenantId, unitId)
  if (!fence || fence.labelKey !== key.label_key) return
  return { unitId, label: key.label_key, value: renderTypedValue(value.data), subject: key.subject_type,
    subjectId: key.subject_id, at: assertion.observed_at, authority: assertion.assessment.authority_class,
    validFrom: assertion.valid_from, validUntil: assertion.valid_until, versions: prepared.expected_head_versions,
    policyRevision: fence.policyRevision, evidence: proof }
}

async function evidenceFor(
  ctx: CommitAgreementContext,
  object: ObjectRef,
  role: AtomicEvidenceRefV1['role'],
  provenance: NonNullable<AtomicEvidenceRefV1['provenance']>,
  quote?: string,
  startOffset = 0,
): Promise<AtomicEvidenceRefV1> {
  const context = await readSourceContext(ctx.trx, object)
  if (!context || agreementSourceRestricted(context)) {
    throw new AgreementCommitError('AGREEMENT_SOURCE_UNAVAILABLE')
  }
  return {
    object, role, provenance, quote,
    locator: quote
      ? { type: 'text_span', segment_ref: object, start_offset: startOffset, end_offset: startOffset + quote.length }
      : { type: 'whole_object' },
    source_version: context.sourceVersion,
    source_hash: context.sourceHash,
    observed_at: context.observedAt.toISOString(),
    visibility_scope: context.visibilityScope,
    sensitivity: 'normal',
    trust_tier: context.trustTier,
    allowed_use: [...context.allowedUse],
  }
}

/** The active pass supplies the judgment and the rule sentence. Saved messages supply the evidence. */
export async function commitAgreement(
  input: CommitAgreementInput,
  ctx: CommitAgreementContext & {
    judgedMessages?: { proposedMessage: string; confirmingMessage: string }
    fixedRule?: FixedRuleConfirmation
    decisionChange?: { correction: MemoryDecisionCorrection; value: string; targetLabel: string; direct: boolean;
      validTime?: NonNullable<AtomicUnitCandidateV1['meaning']['valid_time']> }
  },
): Promise<AgreementCommitResult> {
  const { authority, trx } = ctx
  const source = authority.source
  const decision = ctx.decisionChange
  const direct = decision?.direct === true
  if (!trx.isTransaction || input.tenantId !== source.tenantId || input.threadId !== source.threadId ||
      input.confirmingMessageId !== source.userMessageId || (input.sourceMessageId === input.confirmingMessageId) !== direct ||
      input.sourceMessageId === source.replyMessageId || !messageIdSchema.safeParse(input.sourceMessageId).success ||
      source.backgroundCheckpointId || source.splitHistorical || (decision && (ctx.fixedRule || input.relation !== 'updates'))) {
    throw new AgreementCommitError('AGREEMENT_SOURCE_FENCE_INVALID')
  }
  const { thread, turn } = await requireChatMemoryPassAuthority(trx, authority)
  const threadRef: ObjectRef = { tenant_id: source.tenantId, object_type: 'chat_thread', object_id: source.threadId }
  const relation = input.relation ?? 'new'
  const receipt = {
    // S4 stamps the model's receipt ref at the dispatch boundary.
    ref: '', kind: 'agreement', derivation: 'agent_confirmed', wording: 'literal', relation,
    scope: 'thread' as const, target_unit_id: relation === 'updates' ? input.targetUnitId ?? null : null,
    instruction_message_id: null, value: '', sources: [],
    subject: { type: 'chat_thread', label: '', resolved: true },
  }
  if (input.confirmation === 'none') {
    return { ...receipt, status: 'skipped', unitId: null, sessionNoteId: null, unit_id: null,
      action: 'unchanged', outcome: 'executed_no_effect' }
  }
  if (input.confirmation !== 'full' && input.confirmation !== 'partial')
    throw new AgreementCommitError('AGREEMENT_CONFIRMATION_INVALID')

  const originRun: ObjectRef = { ...threadRef, object_type: 'chat_run', object_id: source.sourceRunId }
  const originTurn: ObjectRef = { ...threadRef, object_type: 'chat_turn', object_id: source.turnId }
  if (!turn.completed_at || !(await getAtomicUnitProductionRuntime(trx).rollout.isExecutionAllowed({
    tenant_id: source.tenantId,
    capability_id: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
    capability_version: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
  }, 'materializer'))) throw new AgreementCommitError('CHAT_ATOMIC_UNIT_CAPABILITY_DISABLED')
  const protectedScope = await trx.selectFrom('object_ref').select(['deleted_at', 'no_ai_usage', 'visibility_scope'])
    .where('tenant_id', '=', source.tenantId).where(eb => eb.or([threadRef, originRun, originTurn].map(ref =>
      eb.and([eb('object_type', '=', ref.object_type), eb('object_id', '=', ref.object_id)]))))
    .orderBy('id').forUpdate().execute()
  if (protectedScope.some(ref => ref.deleted_at || ref.no_ai_usage ||
      ref.visibility_scope === 'restricted' || ref.visibility_scope === 'audit_only')) {
    throw new AgreementCommitError('AGREEMENT_SOURCE_UNAVAILABLE')
  }

  const messages = await trx.selectFrom('chat_messages').selectAll().where('thread_id', '=', source.threadId)
    .where('id', 'in', [input.sourceMessageId, input.confirmingMessageId]).orderBy('id').forNoKeyUpdate().execute()
  const proposed = messages.find(message => message.id === input.sourceMessageId)
  const confirming = messages.find(message => message.id === input.confirmingMessageId)
  if (!proposed?.content?.trim() || !confirming?.content?.trim() || confirming.role !== 'user' ||
      (proposed.role !== 'user' && proposed.role !== 'assistant') || proposed.created_at > confirming.created_at) {
    throw new AgreementCommitError('AGREEMENT_SOURCE_UNAVAILABLE')
  }
  const feedback = readChatOwnerFeedback(confirming)
  if (confirming.message_key === CHAT_OWNER_FEEDBACK_MESSAGE_KEY &&
      (feedback?.verdict !== 'up' || proposed.id !== feedback.targetMessageId || proposed.role !== 'assistant'))
    throw new AgreementCommitError('AGREEMENT_SOURCE_FENCE_INVALID')
  // Canonical message registration rechecks the locked messages' visibility and AI policy.
  for (const message of messages) {
    const registered = await registerCanonicalChatMessageSource(trx, {
      tenantId: source.tenantId, userId: source.requestedByUserId, messageId: message.id,
    })
    if (!registered.ok) throw new AgreementCommitError('AGREEMENT_SOURCE_UNAVAILABLE')
  }
  const [proposalClass, confirmerClass] = await Promise.all([
    chatMessageSender(trx, { ...proposed, tenant_id: source.tenantId }),
    chatMessageSender(trx, { ...confirming, tenant_id: source.tenantId }),
  ])
  if ((!direct && proposalClass !== 'self' && proposalClass !== 'agent') || confirmerClass !== input.confirmerClass ||
      (decision && (confirmerClass !== 'owner' || explicitMemoryOwnerClass(confirming) !== 'owner')) ||
      !(await readMemoryPassOwnerSource(trx, authority, proposed.id, proposed.content,
        undefined, undefined, proposed.role, true)) ||
      !(await readMemoryPassOwnerSource(trx, authority, confirming.id, confirming.content,
        undefined, undefined, 'user', true))) {
    throw new AgreementCommitError('AGREEMENT_SOURCE_FENCE_INVALID')
  }
  const confirmed = isOwnerSenderClass(confirmerClass)
  if (confirmed && (!ctx.judgedMessages || ctx.judgedMessages.proposedMessage !== proposed.content ||
      ctx.judgedMessages.confirmingMessage !== confirming.content)) {
    throw new AgreementCommitError('AGREEMENT_SOURCE_FENCE_INVALID')
  }
  const confirmationQuote = input.confirmationQuote ?? confirming.content
  const confirmationStart = confirming.content.indexOf(confirmationQuote)
  if (!confirmationQuote || confirmationStart < 0) {
    throw new AgreementCommitError('AGREEMENT_QUOTE_NOT_IN_MESSAGE')
  }
  const confirmation = !confirmed ? 'unconfirmed' : input.confirmation === 'partial' ? 'confirmed_restricted' : 'confirmed'
  const excerptStart = input.excerpt ? proposed.content.indexOf(input.excerpt) : -1
  const fixedRule = ctx.fixedRule
  const literalValue = excerptStart < 0 ? proposed.content : proposed.content.slice(excerptStart, excerptStart + input.excerpt!.length)
  const value = feedback && !fixedRule ? literalValue : decision?.value ?? fixedRule?.value ?? literalValue
  if (value.length > 8192) throw new AgreementCommitError('AGREEMENT_VALUE_TOO_LONG')
  if ([proposed.content, confirming.content, value].some(text => redactSensitiveText(text) !== text)) {
    throw new AgreementCommitError('AGREEMENT_SOURCE_SENSITIVE')
  }
  if (confirmed && !await semanticMemoryLearningAllowed(trx, source.tenantId, 'chat_statements', true)) {
    throw new AgreementCommitError('MEMORY_LEARNING_DISABLED')
  }
  if (confirmed && relation === 'updates' && !messageIdSchema.safeParse(input.targetUnitId).success) {
    throw new AgreementCommitError('AGREEMENT_UPDATE_TARGET_MISSING')
  }
  if (!await createChatAtomicUnitSourceRegistrationService(trx).registerMemoryPassChatNote(authority)) {
    throw new AgreementCommitError('AGREEMENT_SOURCE_FENCE_INVALID')
  }

  const ruleReplacementId = fixedRule?.target?.unitId ?? fixedRule?.replayedTargetId
  if (fixedRule && (confirmerClass !== 'owner' || explicitMemoryOwnerClass(confirming) !== 'owner' ||
      source.compactionId || source.recoveryAttempt || excerptStart < 0 ||
      fixedRule.proposalMessageId !== proposed.id || fixedRule.proposalQuote !== input.excerpt ||
      fixedRule.confirmationMessageId !== confirming.id || fixedRule.confirmationQuote !== confirmationQuote ||
      ruleReplacementId !== input.targetUnitId ||
      (relation === 'updates') !== Boolean(ruleReplacementId) || fixedRule.target && fixedRule.target.scope !== fixedRule.scope)) {
    throw new AgreementCommitError('FIXED_RULE_CONFIRMATION_STALE')
  }
  const ruleScope: ObjectRef | undefined = !fixedRule ? undefined : fixedRule.scope === 'thread' ? threadRef
    : { ...threadRef, object_type: 'user', object_id: source.requestedByUserId }
  if (ruleScope?.object_type === 'user')
    await ensureStatementUserSubject(trx, source.tenantId, source.requestedByUserId)
  const contextType = String(thread.context_type)
  const subjectType = confirmed && Object.hasOwn(contextSubjects, contextType)
    ? contextSubjects[contextType as keyof typeof contextSubjects] : undefined
  const subject: ObjectRef = ruleScope ?? (subjectType && thread.context_id
    ? { ...threadRef, object_type: subjectType, object_id: thread.context_id } : threadRef)
  const subjectRef = await trx.selectFrom('object_ref').select('id')
    .where('tenant_id', '=', source.tenantId).where('object_type', '=', subject.object_type)
    .where('object_id', '=', subject.object_id).where('deleted_at', 'is', null).where('no_ai_usage', '=', false)
    .where(eb => eb.or([eb('visibility_scope', '=', 'tenant'),
      eb.and([eb('visibility_scope', '=', 'scope'), eb('owner_user_id', '=', source.requestedByUserId)])]))
    .forShare().executeTakeFirst()
  if (!subjectRef) throw new AgreementCommitError('AGREEMENT_SUBJECT_UNAVAILABLE')
  const replace = !fixedRule && confirmed && relation === 'updates'
  if (replace) {
    const target = await readKnowledge('unit').selectAs(trx, 'unit')
      .innerJoin('object_ref as scope', join => join.onRef('scope.tenant_id', '=', 'unit.tenant_id')
        .onRef('scope.id', '=', 'unit.primary_scope_object_ref_id'))
      .select('unit.id').where('unit.tenant_id', '=', source.tenantId)
      .where('unit.workspace_key', '=', TENANT_WORKSPACE_KEY).where('unit.id', '=', input.targetUnitId!)
      .where('unit.label_key', '=', decision?.targetLabel ?? agreementLabel)
      .$if(decision?.targetLabel !== 'chat.source_fact', qb => qb.where('unit.label_schema_version', '=', 2))
      .where('unit.subject_object_ref_id', '=', subjectRef.id)
      .where('scope.object_type', '=', 'chat_thread').where('scope.object_id', '=', source.threadId)
      .executeTakeFirst()
    if (!target) throw new AgreementCommitError('AGREEMENT_UPDATE_TARGET_MISSING')
  }

  const proposalRole = chatMessageSenderRole(proposed)
  const confirmingRole = chatMessageSenderRole(confirming)
  const proposalRef: ObjectRef = { ...threadRef, object_type: 'chat_message', object_id: proposed.id }
  const confirmRef: ObjectRef = { ...threadRef, object_type: 'chat_message', object_id: confirming.id }
  const [proposalEvidence, confirmationEvidence, runEvidence, turnEvidence] = await Promise.all([
    direct ? undefined : evidenceFor(ctx, proposalRef, confirmed && !fixedRule ? 'supporting' : 'contextual', {
      source: proposalClass === 'self' ? 'sara' : 'agent', form: 'literal', origin: 'chat',
      sender: { class: proposalClass, ...(proposalRole ? { role: proposalRole } : {}) },
    }, fixedRule ? fixedRule.proposalQuote : proposed.content, fixedRule ? excerptStart : 0),
    evidenceFor(ctx, confirmRef, confirmed ? 'independent_confirmation' : 'contextual', {
      source: confirmed ? 'owner' : 'agent', form: 'literal', origin: 'chat',
      sender: { class: confirmerClass, ...(confirmingRole ? { role: confirmingRole } : {}) },
    }, fixedRule || direct ? confirmationQuote : confirming.content, fixedRule || direct ? confirmationStart : 0),
    evidenceFor(ctx, originRun, confirmed ? 'contextual' : 'supporting', {
      source: 'sara', form: 'inferred', origin: 'chat',
    }),
    evidenceFor(ctx, originTurn, 'contextual', { source: 'sara', form: 'inferred', origin: 'chat' }),
  ])
  const messageEvidence = proposalEvidence ? [proposalEvidence, confirmationEvidence] : [confirmationEvidence]
  const qualifiers = fixedRule ? { schema_id: 'empty.v1', schema_version: 1, fields: {} } as const
    : { schema_id: 'agreement.v1', schema_version: 1, fields: { confirmation, confirmed_by_class: confirmerClass } } as const
  const candidateId = fixedRule ? fixedRuleCandidateId(source, fixedRule, ruleReplacementId) : stableOperationId(producer, {
    tenantId: source.tenantId, threadId: source.threadId, proposedId: proposed.id, confirmingId: confirming.id, value, qualifiers,
  })
  const ruleReceipt = async (unitId: string, action: 'updated' | 'stored' | 'unchanged'): Promise<AgreementCommitResult> => {
    const owner = { tenantId: source.tenantId, userId: source.requestedByUserId }
    const rule = await new KnowledgeRetractionService(trx).readReceiptUnit({ ...owner, unitId })
    if (!rule?.activated || rule.exposure_state !== 'active')
      throw new AgreementCommitError('FIXED_RULE_NOT_ACTIVE_VERBATIM')
    const number = await ensureFixedRuleNumber(trx, owner, unitId)
    const fixedRuleReceipt = fixedRuleReceiptFields(rule, number)
    if (!fixedRuleReceipt || fixedRuleReceipt.wording !== value || !fixedRuleIsCurrent(fixedRuleReceipt, Date.now()))
      throw new AgreementCommitError('FIXED_RULE_NOT_ACTIVE_VERBATIM')
    return {
      ...receipt, status: 'stored', kind: 'rule', value, action,
      outcome: action === 'unchanged' ? 'executed_no_effect' : 'executed',
      derivation: 'agent_confirmed', wording: fixedRule!.proposalQuote === value ? 'literal' : 'normalized', scope: fixedRule!.scope,
      unitId, unit_id: unitId, sessionNoteId: null, activated: true, fixed_rule: fixedRuleReceipt,
      subject: { type: fixedRule!.scope === 'user' ? 'user_profile' : 'chat_thread', label: '', resolved: true },
      instruction_message_id: confirming.id, thread_id: source.threadId, run_id: source.sourceRunId, turn_id: source.turnId,
      sources: [
        { type: 'chat_message', id: confirming.id, thread_id: source.threadId, quote: confirmationQuote,
          source_start: confirmationStart, source_end: confirmationStart + confirmationQuote.length },
        { type: 'chat_message', id: proposed.id, thread_id: source.threadId, quote: fixedRule!.proposalQuote,
          source_start: excerptStart, source_end: excerptStart + fixedRule!.proposalQuote.length },
      ],
    }
  }
  const selectedRuleHead = fixedRule && (fixedRule.target ??
    fixedRule.heads.find(head => head.scope === fixedRule.scope && head.value === value))
  const ruleTarget = selectedRuleHead && await readActiveAtomicRelationHead(trx, {
    tenantId: source.tenantId, unitId: selectedRuleHead.unitId, labelKey: FIXED_CHAT_RULE_LABEL,
    subjectRefId: subjectRef.id, primaryScopeRefId: subjectRef.id,
  })
  const currentRuleHeads = fixedRule && await readFixedRuleHeads(trx, authority)
  if ((selectedRuleHead && !ruleTarget) || (fixedRule &&
      (!currentRuleHeads || currentRuleHeads.policyFilteredCount !== fixedRule.policyFilteredCount ||
        !isDeepStrictEqual(currentRuleHeads.heads, fixedRule.heads))))
    throw new AgreementCommitError('FIXED_RULE_TARGET_STALE')
  if (fixedRule?.replayedTargetId) {
    const replay = await readConfirmedRuleReplay(trx, authority, fixedRule, fixedRule.heads, fixedRule.replayedTargetId)
    if (!replay || replay.scope !== fixedRule.scope) throw new AgreementCommitError('FIXED_RULE_TARGET_STALE')
    return ruleReceipt(replay.unitId, 'unchanged')
  }
  const candidate: AtomicUnitCandidateV1 = {
    id: candidateId, tenant_id: source.tenantId, state: 'pending',
    meaning: {
      subject, label: { key: fixedRule ? FIXED_CHAT_RULE_LABEL : confirmed ? agreementLabel : noteLabel,
        version: confirmed && !fixedRule ? 2 : 1 },
      unit_type: fixedRule ? 'constraint' : confirmed ? 'decision' : 'observation',
      value: confirmed && !fixedRule ? { type: 'structured', schema_id: 'decision.v1', fields: { summary: value } }
        : { type: 'string', value },
      qualifiers,
      observed_at: confirming.created_at.toISOString(),
      ...(decision?.validTime ? { valid_time: decision.validTime } : {}),
    },
    scopes: { primary: { class: fixedRule?.scope ?? 'thread', ref: ruleScope ?? threadRef }, additional: [] },
    source_refs: [runEvidence, turnEvidence, ...messageEvidence],
    evidence_refs: confirmed ? messageEvidence : [runEvidence, ...messageEvidence],
    contradiction_refs: [], proposed_support: 'supported', confidence: { kind: 'deterministic' },
    persistence_intent: fixedRule?.scope === 'user' ? 'cross_scope_candidate' : 'thread_scoped',
    origin: { kind: 'deterministic', key: producer, version: '1' },
    origin_run: originRun, origin_turn: originTurn, terminal_artifact: originRun,
    semantic_fingerprint: '0'.repeat(64), idempotency_key: candidateId, reason_code: 'memory_pass_commit',
    limitations: confirmed ? [] : [{ code: 'policy_restricted', detail: 'SARA_AUTHORED_DATA_NOT_INSTRUCTIONS' }],
  }
  const fingerprintRuntime = createAtomicUnitFingerprintRuntime(trx)
  await fingerprintRuntime.ensureTenantKey(source.tenantId)
  const { fingerprints } = fingerprintRuntime
  const fingerprint = await fingerprints.semanticFingerprint({
    tenantId: source.tenantId, workspaceKey: TENANT_WORKSPACE_KEY, primaryScope: candidate.scopes.primary, meaning: candidate.meaning,
  })
  if (fixedRule) {
    const confirmationAddress = await fingerprints.evidenceAddressHash(source.tenantId, confirmationEvidence)
    if (await readRetractedAtomicAssertion(trx, source.tenantId, subjectRef.id, FIXED_CHAT_RULE_LABEL,
      value.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase(), confirmationAddress.value, fingerprint.value))
      throw new AgreementCommitError('OWNER_RETRACTION_KEPT')
  }
  const authorityClass: SourceClass = !confirmed ? 'model_inferred'
    : confirmerClass === 'owner_attributed' ? 'user_attributed' : 'user_confirmed'
  const confirmationState = confirmed ? 'user_confirmed' : 'unreviewed'
  const originArtifact = await trx.selectFrom('object_ref').select('id')
    .where('tenant_id', '=', source.tenantId).where('object_type', '=', 'chat_run')
    .where('object_id', '=', source.sourceRunId).executeTakeFirstOrThrow()
  const originFence = { originRunId: source.sourceRunId, terminalArtifactId: originArtifact.id,
    terminalSequence: 1, cancellationVersion: 0, ownershipEpoch: turn.completed_at.getTime() }
  const revalidate = async () => {
    const current = await requireChatMemoryPassAuthority(trx, authority)
    return current.turn.completed_at?.getTime() === originFence.ownershipEpoch &&
      current.thread.context_type === thread.context_type && current.thread.context_id === thread.context_id
  }

  const result = await materializeGovernedChatCandidate({
    db: trx, fingerprints, candidate: { ...candidate, semantic_fingerprint: fingerprint.value }, tenantId: source.tenantId,
    preserveDuplicateObservationTime: true,
    inheritedPolicy: {
      schema: fixedRule ? 'sara.chat-confirmed-rule-materialization.v1'
        : confirmed ? 'sara.chat-agreement-materialization.v1' : 'sara.chat-note-materialization.v1',
      producer_key: producer, derivation: 'agent_confirmed',
      source_actor_user_id: source.requestedByUserId, source_run_id: source.sourceRunId, source_turn_id: source.turnId,
      thread_id: source.threadId, origin_fence: originFence, confirmation_message_id: confirming.id,
      ...(confirmed ? {} : { author: 'sara', instruction_authority: false, model_only: true, sara_chat_note_verified: true }),
    },
    validationContext: {
      chat_agreement_verified: confirmed, sara_chat_note_verified: !confirmed,
      subject_resolution: 'resolved', scope_resolution: 'resolved',
      coverage: 'complete', confirmation: confirmationState, actor_competent: confirmed,
      origin_terminal_state: 'successful',
      evidence: Object.fromEntries(candidate.source_refs.map(ref => [evidenceRefAddress(ref), {
        source_class: ref === confirmationEvidence ? authorityClass
          : !confirmed || fixedRule ? 'model_inferred' : 'source_explicit',
        freshness: 'current' as const, source_lineage: ref.source_hash!, no_ai_usage: false, locator_valid: true,
      }])),
    },
    originFence,
    readOriginFence: async () => await revalidate() ? originFence : undefined,
    createRegistry: record => createChatRegistry(fingerprints, record, ruleTarget || undefined),
    replacement: fixedRule ? { relation, correctionCue: Boolean(fixedRule.target), turnAt: turn.created_at } : undefined,
    revalidate: async () => {
      const eligible = await revalidate()
      return { eligible, disposition: eligible ? undefined : 'rejected',
        reasonCode: eligible ? 'AGREEMENT_SOURCE_VERIFIED' : 'AGREEMENT_SOURCE_FENCE_INVALID' }
    },
    resolveAuthority: () => ({
      activation: 'activate', headAction: 'select', strictWinner: false,
      authorityClass, supportState: 'supported', confirmationState, confidenceKind: 'deterministic', limitations: [],
      reasonCodes: [fixedRule ? 'FIXED_RULE_CONFIRMATION_VERIFIED'
        : confirmed ? 'AGREEMENT_CONFIRMATION_VERIFIED' : 'SARA_CHAT_NOTE_OBSERVATION_ONLY'],
    }),
  })
  if (!result.unitId || result.disposition !== 'accepted' || !['activated', 'duplicate_merged'].includes(result.outcome)) {
    throw new AgreementCommitError(result.reasonCode)
  }
  if (fixedRule) return ruleReceipt(result.unitId, result.outcome === 'duplicate_merged' ? 'unchanged'
    : fixedRule.target ? 'updated' : 'stored')

  if (replace) {
    const action = await new KnowledgeRetractionService(trx).correctCurrent({
      tenantId: source.tenantId, userId: source.requestedByUserId, unitId: input.targetUnitId!,
      objectType: subject.object_type, objectId: subject.object_id,
      requestId: decision?.correction.requestId ?? stableOperationId('chat-memory-agreement-correction-v1', {
        candidateId, targetUnitId: input.targetUnitId,
      }),
      correctionText: value, existingReplacementUnitId: result.unitId, reasonMessageId: confirming.id,
      decisionCorrection: decision?.correction,
    }).catch(error => {
      if (decision && error instanceof ObjectWikiItemActionError) throw new AgreementCommitError(error.code)
      throw error
    })
    if (action.state !== 'completed' || action.semantic.status !== 'unit_correct' ||
        action.semantic.details.replacementUnitId !== result.unitId) {
      throw new AgreementCommitError('AGREEMENT_UPDATE_FAILED')
    }
  }
  return {
    ...receipt, status: confirmed ? 'stored' : 'note',
    unitId: confirmed ? result.unitId : null, sessionNoteId: confirmed ? null : result.unitId,
    unit_id: result.unitId, action: replace ? 'updated' : 'stored', outcome: 'executed',
    wording: decision && !(direct ? confirming.content : proposed.content).includes(value) ? 'normalized' : 'literal',
    ...(confirmed ? {} : { author: 'sara' as const, instruction_authority: false as const }),
    activated: true, kind: confirmed ? 'agreement' : 'chat_note', value,
    relation: confirmed ? relation : 'new',
    target_unit_id: replace ? input.targetUnitId! : null,
    thread_id: source.threadId, run_id: source.sourceRunId, turn_id: source.turnId,
    subject: { type: subject.object_type, label: '', resolved: true }, instruction_message_id: confirming.id,
    sources: messageEvidence.map(ref => ({
      type: 'chat_message', id: ref.object.object_id, thread_id: source.threadId, quote: ref.quote!,
    })),
  }
}
