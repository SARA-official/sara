import { isQueuedChatMemoryWrite } from '../../runtime/chatToolWave'
import { readKnowledge } from '../../../../db/repositories/knowledgeRead'
import { agentSessionScope, getCurrentKnowledgeWriteChatSource, listKnowledgeWriteChatQuoteSources, normalizeKnowledgeWriteChatQuote } from '../../../../db/repositories/agentSession'
import { knowledgeRememberError, findKnowledgeRememberError } from '../../../../services/prepared-work/knowledgeRememberErrors'
import { requireKnowledgeRunAuthority, KnowledgeRunAuthorityError, type KnowledgeRunScope } from '../../../../services/atomic-units/KnowledgeRunAuthority'
import { semanticMemoryLearningAllowed } from '../../../../settings/semantic-memory/SemanticMemoryLearningPolicy'
import { createHash } from 'node:crypto'
import { DEFAULT_TIME_ZONE } from '@sara/contracts'
import { detectCurrentMessageLanguage, loadCanonicalPromptPreferences } from '../../promptContext'
import { formatLocalTimeLabel } from './localTimeFields'
import type { FixedRuleReceipt, ToolKnowledgeReceiptFields } from '../../../../services/chat/memory-pass/ChatMemoryPassReceipt'

import { memoryInspectionProvenance } from '../../../../services/atomic-units/AtomicUnitMemoryInspectionService'
import { renderTypedValue } from '../../../../services/atomic-units/AtomicUnitProjectionRenderer'
import { StatementQualifierSetSchema, TypedValueSchema } from '../../../../services/atomic-units/AtomicUnitTypes'
import { governedChatRequestId } from '../../../../services/atomic-units/GovernedChatAction'
import { KnowledgeRetractionService } from '../../../../services/atomic-units/KnowledgeRetractionService'
import type { RunQuoteSources } from '../../../../services/atomic-units/SaraConclusionWriter'
import { TENANT_WORKSPACE_KEY } from '../../../../services/atomic-units/AtomicUnitStoreDomain'
import { PROGRAM_SOURCE_REQUIRED } from '../../../../services/atomic-units/ProgramMemoryEvidence'
import { explicitMemoryOwnerClass, judgeStatementOwnerAttribution, type MemoryWriteJudgmentInput } from '../../../../services/atomic-units/MemoryWriteJudgment'
import { ownerForeignSegments, quoteInsideForeign } from '../../../../services/atomic-units/OwnerMessageSegments'
import { chatMessageSender, chatMessageSenderRole, isAgentSenderClass } from '../../../../services/chat/ChatMessageSender'
import type { RememberedAtomicUnitReceipt } from '../../../../services/prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'
import { redactSensitiveForPersistence, redactSensitiveText } from '../../../../services/logging/SensitiveLogRedaction'
import { tenantAccessService } from '../../../../services/TenantAccessService'
import { exposedToolSchemas, knowledgeCorrectionExecutionSchema, knowledgeRememberExecutionSchema, type KnowledgeRememberArguments } from '../schemas'
import { notFoundError, occError, policyDeniedError } from './errors'
import { canonicalAgentToolErrorFromDefinition } from '../contracts/errors'
import { KNOWLEDGE_CHANGE_ERRORS } from './knowledgeChangeErrorDefinitions'
import { literalRememberedPreferenceClause } from './literalRememberedPreferenceClause'
import { judgePreferenceDuration, readPrecedingAnswer } from '../../../../services/atomic-units/preferenceDuration'
import { resultPayloadString, validationError, type CanonicalAgentExecutorContext } from './shared'
import { timeStepAwait } from '../../runtime/stepTimings'

const CORRECTION_COMMAND_PREFIX = 'Korrigiere:'

function literalCorrectionClause(userQuote: string): string | null {
  const leadingWhitespace = userQuote.length - userQuote.trimStart().length
  if (!userQuote.slice(leadingWhitespace).startsWith(CORRECTION_COMMAND_PREFIX)) {
    return userQuote
  }
  const clause = userQuote
    .slice(leadingWhitespace + CORRECTION_COMMAND_PREFIX.length)
    .trim()
  return clause || null
}

type ReceiptSource = { source_message_id: string | null; thread_id: string | null; source_quote: string | null }
type KnowledgeEntry = { unit_id: string | null;
  action: 'stored' | 'confirmed' | 'updated' | 'withdrawn' | 'rejected' | 'unconfirmed';
  kind: string | null; value: unknown; source: ReceiptSource; activated?: boolean;
  fixed_rule?: FixedRuleReceipt;
  provenance?: ReturnType<typeof memoryInspectionProvenance>;
  subject_unresolved?: { kind: string; name: string; candidate_count?: number };
  subject_resolution_error?: { code: 'SUBJECT_LOOKUP_FAILED'; kind: string; cause_code?: string };
  error_code?: string; message?: string } & Partial<ToolKnowledgeReceiptFields>
type ReceiptState = { replyFailure?: 'schema_validation_failed'; source?: ReceiptSource; withdrawn?: KnowledgeEntry; userMessage?: string | null;
  saraCorrection?: boolean; saraCorrectionWritePending?: boolean }

const receiptKinds = {
  observation: ['Fakt', 'Fact'],
  fact: ['Fakt', 'Fact'],
  rule: ['Regel', 'Rule'],
  constraint: ['Regel', 'Rule'],
  preference: ['Vorliebe', 'Preference'],
  working_method: ['Arbeitsmethode', 'Working method'],
  working_note: ['Arbeitsmethode', 'Working method'],
} as const

const receiptSources = {
  owner: ['von dir gesagt', 'stated by you'],
  sara: ['von SARA', 'from SARA'],
  mail: ['Mail', 'Mail'],
  document: ['Dokument', 'Document'],
  web: ['Recherche', 'Research'],
  tool: ['Werkzeug', 'Tool'],
  record: ['Datensatz', 'Record'],
} as const

export function formatCanonicalKnowledgeReceipt(entry: ToolKnowledgeReceiptFields & {
  action: string; kind: string; provenance?: { source?: string | null }; fixed_rule?: FixedRuleReceipt; thisChatOnly?: boolean
}, locale: 'de' | 'en'): string {
  const de = locale === 'de'
  const languageIndex = de ? 0 : 1
  const actions = { stored: ['Gemerkt', 'Saved'], confirmed: ['Schon bekannt, bestätigt', 'Already known, confirmed'],
    updated: ['Berichtigt', 'Corrected'] } as const
  const action = actions[entry.action as keyof typeof actions]?.[languageIndex] ?? actions.stored[languageIndex]
  const kind = receiptKinds[entry.kind as keyof typeof receiptKinds]?.[languageIndex] ?? (de ? 'Wissen' : 'Knowledge')
  const source = receiptSources[(entry.provenance?.source ?? entry.said_by) as keyof typeof receiptSources]?.[languageIndex]
    ?? (de ? 'aus einer Quelle' : 'from a source')
  const format = (instant: string) => `${formatLocalTimeLabel(instant, DEFAULT_TIME_ZONE, false)} (${de ? 'Wien' : 'Vienna'})`
  const from = `${de ? 'Gilt ab' : 'Valid from'} ${format(entry.valid_from)}`
  const until = entry.valid_until === null ? (de ? 'bis auf Widerruf' : 'until withdrawn')
    : `${de ? 'bis' : 'until'} ${format(entry.valid_until)}`
  const rule = entry.fixed_rule ? `${de ? 'Regelnummer' : 'Rule number'} ${entry.fixed_rule.rule_number} · ` : ''
  return `${action}: ${entry.wording} · ${kind} · ${de ? 'Quelle' : 'Source'}: ${source} · ${rule}${from} ${until}${entry.thisChatOnly ? (de ? ', nur in diesem Chat' : ', in this chat only') : ''} · ${de ? 'Gespeichert am' : 'Saved at'} ${format(entry.saved_at)}`
}

async function readKnowledgeSaveMetadata(ctx: CanonicalAgentExecutorContext, unitId: string) {
  return readKnowledge('unit').selectAs(ctx.db, 'unit')
    .select(['unit.created_at', 'unit.observed_at', 'unit.valid_from', 'unit.valid_until'])
    .select(eb => eb.exists(eb.selectFrom(readKnowledge('head').table).select('current_unit_id')
      .whereRef('tenant_id', '=', 'unit.tenant_id').whereRef('workspace_key', '=', 'unit.workspace_key')
      .whereRef('current_unit_id', '=', 'unit.id').where('exposure_state', '=', 'active')).as('activated'))
    .where('unit.tenant_id', '=', ctx.input.tenantId).where('unit.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('unit.id', '=', unitId).executeTakeFirst()
}
const UNCONFIRMED_SAVE_MESSAGE = 'Das Speichern konnte nicht bestätigt werden. Prüfe den aktuellen Stand, bevor du es erneut versuchst.'
const ROLLED_BACK_CORRECTION_MESSAGE = 'Das Speichern ist ausgefallen, nichts wurde gespeichert oder geändert. Versuche denselben Aufruf noch einmal.'
const RETRY_CORRECTION_ACTION = 'Retry the same knowledge_correct call with the same arguments.'

/** Actual tool outcomes only; a successful write receipt also requires a verified active head. */
export async function executeCanonicalAgentKnowledgeRetractionTool(ctx: CanonicalAgentExecutorContext): Promise<string | null> {
  if (ctx.input.toolName === 'knowledge_remember')
    return timeStepAwait('knowledge.remember.total', () => executeWithKnowledgeReceipt(ctx))
  return executeWithKnowledgeReceipt(ctx)
}

async function executeWithKnowledgeReceipt(ctx: CanonicalAgentExecutorContext): Promise<string | null> {
  const state: ReceiptState = {}
  let raw: string | null
  try { raw = await executeKnowledgeTool(ctx, state) }
  catch (error) {
    const code = error instanceof Error ? error.message : ''
    if (ctx.input.toolName === 'knowledge_remember' && findKnowledgeRememberError(code)) {
      raw = resultPayloadString({ status: 'unconfirmed', ...knowledgeRememberError(code) })
    } else {
      const failure = error as { code?: unknown; name?: unknown; message?: unknown } | null | undefined
      const name = typeof failure?.name === 'string' ? redactSensitiveText(failure.name) : 'Error'
      // Preserve SQLSTATE, including numeric-leading codes. 57014 alone also covers manual cancellation.
      const causeCode = failure?.code === '57014' && /\bstatement timeout\b/i.test(code)
        ? 'DB_STATEMENT_TIMEOUT'
        : typeof failure?.code === 'string' && /^(?:[A-Z][A-Z0-9_]{0,127}|[0-9][A-Z0-9]{4})$/.test(failure.code)
          ? failure.code : name
      const { toolName, runtime } = ctx.input
      console.warn('[knowledge.write.unclassified_error]', {
        tool: toolName, step_id: runtime?.stepId ?? runtime?.toolCallId, run_id: runtime?.runId, name,
        message: typeof failure?.message === 'string' ? redactSensitiveText(failure.message) : null,
      })
      const retryable = state.saraCorrectionWritePending === true
      raw = resultPayloadString({ status: 'unconfirmed', error_code: 'KNOWLEDGE_WRITE_OUTCOME_UNVERIFIED',
        cause_code: causeCode, retryable_by_agent: retryable,
        message: retryable ? ROLLED_BACK_CORRECTION_MESSAGE : UNCONFIRMED_SAVE_MESSAGE,
        ...(retryable ? { corrective_action: RETRY_CORRECTION_ACTION } : {}) })
    }
  }
  if (raw === null) return null
  const result = JSON.parse(raw)
  if (ctx.input.toolName === 'knowledge_remember' &&
      (result.error_code || ['rejected', 'abstained', 'unconfirmed'].includes(result.status))) {
    Object.assign(result, knowledgeRememberError(
      result.error_code ?? result.reason ?? 'KNOWLEDGE_WRITE_NOT_ACCEPTED', result.message))
  }
  const entries: KnowledgeEntry[] = []
  const action = result.governed_action
  const details = action?.semantic?.details
  const runtime = ctx.input.runtime
  const source = state.source ?? { source_message_id: null, thread_id: null, source_quote: null }
  const remembered = ctx.input.toolName === 'knowledge_remember'
  const writerOutcome = remembered || state.saraCorrection
  const rolledBackCorrection = state.saraCorrectionWritePending && result.retryable_by_agent === true
  const preparing = ['prepare_retract', 'prepare_correct'].includes((ctx.parsed.data as { action?: string }).action ?? '')
  const exactRetry = action?.exactRetry === true || details?.exactRetry === true
  const unitId = writerOutcome
    ? result.unitId ?? result.stored_unit_id
    : action?.action === 'correct' ? details?.replacementUnitId : null
  if (preparing) { /* Preparation is not a persisted knowledge change. */ }
  else if (!exactRetry && details?.historicalLifecycleUnchanged !== true && action?.action === 'retract' && action.state === 'completed' && state.withdrawn) {
    entries.push(state.withdrawn)
  } else if (!exactRetry && typeof unitId === 'string' && ctx.input.userId && runtime?.runId &&
      (['activated', 'confirmed', 'stored', 'correction_required'].includes(result.status) ||
       (action?.action === 'correct' && action.state === 'completed'))) {
    const target = { tenantId: ctx.input.tenantId, userId: ctx.input.userId, unitId }
    let assertion: (RememberedAtomicUnitReceipt & { activated: boolean }) | null = null
    let dates: Awaited<ReturnType<typeof readKnowledgeSaveMetadata>> = undefined
    let fixedRule: FixedRuleReceipt | undefined
    try {
      const writerReceipt = result.rememberReceipt as RememberedAtomicUnitReceipt | undefined
      if (writerReceipt) {
        dates = await timeStepAwait('knowledge.remember.receipt_head', () => readKnowledgeSaveMetadata(ctx, unitId))
        if (dates) assertion = { ...writerReceipt, activated: dates.activated }
      } else if (!writerOutcome) {
        const corrected = await new KnowledgeRetractionService(ctx.db).readReceiptUnit(target)
        if (corrected) {
          dates = await readKnowledgeSaveMetadata(ctx, unitId)
          assertion = { ...corrected, confirmed: false, provenance: memoryInspectionProvenance(corrected,
            new Map(source.source_message_id ? [[source.source_message_id, 'user']] : [])) }
          if (corrected.label_key === 'chat.stable_constraint') {
            const number = await readKnowledge('ruleNumber').select(ctx.db).select('rule_number')
              .where('tenant_id', '=', target.tenantId).where('user_id', '=', target.userId)
              .where('unit_id', '=', unitId).executeTakeFirst()
            if (number) {
              const { fixedRuleReceiptFields } = await import('../../../../services/chat/memory-pass/ChatMemoryPassReceipt')
              fixedRule = fixedRuleReceiptFields(corrected, number.rule_number)
            }
          }
        }
      }
    } catch { /* A missing receipt read never turns an unknown result into a rejected write. */ }
    const typed = assertion ? TypedValueSchema.safeParse(assertion.value) : null
    if (!assertion || !typed?.success) {
      entries.push({ unit_id: unitId, action: 'unconfirmed', activated: false,
        kind: null, value: null, source, error_code: 'KNOWLEDGE_RECEIPT_DETAIL_UNAVAILABLE',
        message: UNCONFIRMED_SAVE_MESSAGE })
    } else {
      const confirmed = result.status === 'confirmed' || assertion.confirmed
      const workingMethod = assertion.label_key === 'sara.working_note'
      const qualifier = StatementQualifierSetSchema.safeParse(assertion.qualifiers)
      const unresolved = qualifier.success ? qualifier.data.fields.subject_unresolved : undefined
      const resolutionError = qualifier.success ? qualifier.data.fields.subject_resolution_error : undefined
      const updated = action?.action === 'correct' || (state.saraCorrection && result.replaced_unit_id)
      entries.push({ unit_id: unitId, action: updated ? 'updated' : confirmed && assertion.activated ? 'confirmed' : 'stored',
        activated: assertion.activated === true, kind: workingMethod ? 'working_method' : assertion.unit_type,
        value: assertion.value, source, provenance: assertion.provenance,
        wording: redactSensitiveText(fixedRule?.wording ?? renderTypedValue(typed.data)),
        saved_at: dates?.created_at.toISOString(),
        valid_from: fixedRule?.valid_from ?? (dates?.valid_from ?? dates?.observed_at)?.toISOString(),
        valid_until: fixedRule?.valid_until ?? dates?.valid_until?.toISOString() ?? null,
        said_by: assertion.provenance.source === 'owner' || assertion.provenance.source === 'sara'
          ? assertion.provenance.source : 'source',
        ...(fixedRule ? { fixed_rule: fixedRule } : {}),
        ...(unresolved ? { subject_unresolved: unresolved } : {}),
        ...(resolutionError ? { subject_resolution_error: resolutionError,
          message: 'Zuordnung fehlgeschlagen (technisch). Der Fakt ist gespeichert; die Zahl passender Kontakte ist unbekannt.' } : {}),
        ...(!assertion.activated ? { message: 'Stored as inactive history; this is not active knowledge.' } : {}) })
    }
  } else if (result.status === 'unconfirmed' || result.error_code === 'KNOWLEDGE_WRITE_OUTCOME_UNVERIFIED') {
    entries.push({ unit_id: null, action: 'unconfirmed', activated: false, kind: null, value: null, source,
      error_code: result.error_code ?? 'KNOWLEDGE_WRITE_OUTCOME_UNVERIFIED',
      message: rolledBackCorrection ? ROLLED_BACK_CORRECTION_MESSAGE : UNCONFIRMED_SAVE_MESSAGE })
  } else if (result.error_code || ['rejected', 'abstained'].includes(result.status) || (action && action.state !== 'completed')) {
    entries.push({ unit_id: null, action: 'rejected', activated: false, kind: null, value: null, source,
      error_code: result.error_code ?? result.reason ?? 'KNOWLEDGE_WRITE_NOT_ACCEPTED',
      message: result.message ?? result.reason ?? 'The proposed knowledge change was not accepted.' })
  }
  // Ignore an upstream receipt sentence: only the exact readable persisted value can form it.
  const { reply_contract: replyContract, canonical_receipt: _receipt, receipt_rule: _rule,
    remembered_sentence: _remembered, rememberReceipt: _writerReceipt, ...rest } = result
  const active = entries.find(entry => entry.activated && ['stored', 'confirmed', 'updated'].includes(entry.action))
  const sentence = active?.wording
  const unknown = entries.some(entry => entry.action === 'unconfirmed')
  let canonicalReceipt: string | undefined
  let receiptLocale: 'de' | 'en' | undefined
  if (active && typeof active.kind === 'string' && sentence && active.saved_at && active.valid_from && active.said_by) {
    const currentLanguage = detectCurrentMessageLanguage(state.userMessage ?? '')
    const profileLanguage = currentLanguage ? null : await loadCanonicalPromptPreferences(ctx.db, ctx.input.tenantId, ctx.input.userId)
    const language = currentLanguage ?? profileLanguage?.user_language.primary_language ?? profileLanguage?.user_language.ui_locale
    receiptLocale = language?.split('-')[0] === 'de' ? 'de' : 'en'
    canonicalReceipt = formatCanonicalKnowledgeReceipt({ ...active, kind: active.kind, wording: sentence,
      saved_at: active.saved_at, valid_from: active.valid_from, valid_until: active.valid_until ?? null,
      said_by: active.said_by, thisChatOnly: result.applies_to === 'this_chat_only' }, receiptLocale)
  }
  return resultPayloadString({ ...rest,
    ...(state.replyFailure ? { reply_failure: state.replyFailure } : {}),
    ...(writerOutcome ? { activated: Boolean(active), ...(unknown ? { status: 'unconfirmed' } :
      active?.action === 'confirmed' ? { status: 'confirmed' } :
      active?.action === 'stored' ? { status: 'activated' } :
      entries.some(entry => entry.action === 'stored' && !entry.activated) ? { status: 'stored' } : {}) } : {}),
    ...(canonicalReceipt ? { remembered_sentence: sentence, canonical_receipt: canonicalReceipt, receipt_locale: receiptLocale,
      receipt_rule: 'The server appends the verified save receipt itself. Do not write or repeat the receipt line; mention the saved content in your own words only if the owner needs it.' }
      : writerOutcome && entries.length && !rolledBackCorrection
        ? { receipt_rule: 'No active stored assertion was verified. Do not claim a save or claim that nothing was written when the result is unconfirmed.' } : {}),
    entries: redactSensitiveForPersistence(entries.map(entry => {
      const fields = ctx.input.toolName === 'knowledge_retract' ? entry : {
        saved_at: null, valid_from: null, valid_until: null, said_by: null, wording: null, ...entry,
      }
      if (rolledBackCorrection)
        return { ...fields, retryable_by_agent: true, corrective_action: RETRY_CORRECTION_ACTION }
      return remembered && entry.error_code ? { ...fields, ...knowledgeRememberError(entry.error_code, entry.message) } : fields
    })),
    ...(replyContract ? { reply_contract: { ...replyContract,
      acknowledge: entries.some(entry => entry.action === 'withdrawn') ? 'completed_retraction_only' : 'no_new_verified_change',
      withdrawn_entries_rule: 'Describe only the actual withdrawn entries and their values from entries; never infer another withdrawn statement from the request or prose.' } } : {}) })
}

async function executeKnowledgeTool(ctx: CanonicalAgentExecutorContext, receipt: ReceiptState): Promise<string | null> {
  if (!['knowledge_retract', 'knowledge_remember', 'knowledge_correct'].includes(ctx.input.toolName)) return null
  const { tenantId, userId, runtime } = ctx.input
  const operation = ctx.input.toolName === 'knowledge_retract' ? 'Knowledge withdrawal' : 'Knowledge changes'
  const step = runtime?.stepId ?? runtime?.toolCallId
  if (ctx.input.toolName === 'knowledge_remember') return executeKnowledgeRemember(ctx, receipt)
  const chatSource = userId && runtime?.chatTurnId && runtime.chatThreadId && runtime.sourceMessageId && step
    ? { userId, turnId: runtime.chatTurnId, threadId: runtime.chatThreadId, sourceMessageId: runtime.sourceMessageId,
        sessionId: runtime.sessionId, runId: runtime.runId, queuedMemoryAfterReply: isQueuedChatMemoryWrite(ctx.input.toolName, runtime) }
    : null
  const readCurrent = (source: NonNullable<typeof chatSource>) =>
    getCurrentKnowledgeWriteChatSource(agentSessionScope(tenantId, ctx.db), source)
  const correctionInput = ctx.input.toolName === 'knowledge_correct'
    ? knowledgeCorrectionExecutionSchema.safeParse(ctx.parsed.data) : null
  const correctSaraConclusion = async (unitId: string, statement: string, userQuoteStatus?: 'not_owner_quote') => {
    if (!userId || !runtime?.stepId || !runtime.runLeaseOwner || !Number.isSafeInteger(runtime.runLeaseGeneration))
      return policyDeniedError('Correcting a SARA conclusion requires a live authorized run.')
    const scope: KnowledgeRunScope = { tenantId, userId, sessionId: runtime.sessionId, runId: runtime.runId,
      queuedMemoryAfterReply: chatSource?.queuedMemoryAfterReply,
      stepId: runtime.stepId, leaseOwner: runtime.runLeaseOwner, leaseGeneration: runtime.runLeaseGeneration!,
      threadId: runtime.chatThreadId, turnId: runtime.chatTurnId, sourceMessageId: runtime.sourceMessageId }
    const { writeSaraConclusion } = await import('../../../../services/atomic-units/SaraConclusionWriter')
    if (!userQuoteStatus && chatSource) receipt.userMessage = (await readCurrent(chatSource))?.content
    receipt.saraCorrection = true
    receipt.source = { source_message_id: null, thread_id: scope.threadId ?? null, source_quote: null }
    receipt.saraCorrectionWritePending = true
    const { correction, ...outcome } = await writeSaraConclusion(ctx.db, {
      scope, statement, correctsUnitId: unitId,
    })
    receipt.saraCorrectionWritePending = false
    const result = userQuoteStatus ? { ...outcome, user_quote_status: userQuoteStatus } : outcome
    if (!correction) return resultPayloadString(result)
    const { targetUnitId, superseded } = correction
    return resultPayloadString({ ...result, stored_as: 'sara_conclusion',
      ...(targetUnitId && { correction_target_unit_id: targetUnitId }),
      ...(superseded ? { replaced_unit_id: targetUnitId }
        : { message: targetUnitId === outcome.unitId
          ? 'This wording is already stored in the referenced SARA conclusion.'
          : targetUnitId
            ? 'The referenced entry was left unchanged. This wording was saved as a separate SARA conclusion.'
            : 'No readable entry was resolved. This wording was saved as a SARA conclusion.' }),
    })
  }
  try {
    // A verified run can correct SARA's own conclusions. A quoted owner correction still needs a user turn.
    const ownCorrection = correctionInput?.data
    if (ownCorrection && ownCorrection.action !== 'prepare_correct' &&
        ownCorrection.user_quote === undefined && ownCorrection.statement !== undefined) {
      return await correctSaraConclusion(ownCorrection.unit_id, ownCorrection.statement)
    }
    if (!chatSource) return policyDeniedError(`${operation} requires the active authenticated user chat turn.`)
    const { userId, threadId: chatThreadId, sourceMessageId, turnId: chatTurnId, runId, sessionId } = chatSource
    const access = await tenantAccessService.resolveTenantContextFresh({ userId, requestedTenantId: tenantId })
    if (access.tenantId !== tenantId || !['admin', 'user'].includes(access.tenantRole ?? '')) {
      return policyDeniedError(`${operation} requires membership in the current workspace.`)
    }
    const current = await readCurrent(chatSource)
    if (!current) return policyDeniedError('The current authenticated user turn is no longer active.')
    receipt.userMessage = current.content
    const userQuote = (ctx.parsed.data as { user_quote?: unknown }).user_quote
    receipt.source = { source_message_id: sourceMessageId, thread_id: chatThreadId,
      source_quote: ctx.input.toolName === 'knowledge_retract' && typeof userQuote === 'string' &&
        current.content?.includes(userQuote) ? userQuote : null }
    const literalQuote = (quote: string | undefined): quote is string =>
      typeof quote === 'string' && quote.trim().length > 0 && Boolean(current.content?.includes(quote))
    if (correctionInput) {
      if (!correctionInput.success) return validationError('Provide the exact unit and your new wording or the literal current owner correction.')
      const payload = correctionInput.data
      const target = { tenantId, userId, unitId: payload.unit_id }
      if (payload.action === 'prepare_correct') {
        const prepared = await new KnowledgeRetractionService(ctx.db).prepareCorrection(target)
        return resultPayloadString({ status: 'prepared', correction: {
          unit_id: prepared.unit_id,
          subject: prepared.subject,
          history_preserved: prepared.history_preserved,
          next_action: { tool: 'knowledge_correct', required: ['unit_id', 'user_quote'],
            server_resolves_current_fence: true },
        } })
      }
      const handleUnverifiedOwnerQuote = (message: string) => payload.statement === undefined
        ? policyDeniedError(message)
        : correctSaraConclusion(payload.unit_id, payload.statement, 'not_owner_quote')
      if (!literalQuote(payload.user_quote))
        return await handleUnverifiedOwnerQuote('Correction requires the exact current authenticated owner quote.')
      const { readChatSourceSenderClass } =
        await import('../../../../services/prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
      if (await readChatSourceSenderClass(ctx.db, chatThreadId, sourceMessageId, tenantId) !== 'owner')
        return await handleUnverifiedOwnerQuote('Correction requires the exact current authenticated owner quote.')
      const profile = await ctx.db.selectFrom('user_profiles').select(['display_name', 'full_name'])
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId).executeTakeFirst()
      const currentContent = current.content ?? ''
      if (quoteInsideForeign(currentContent, payload.user_quote,
          ownerForeignSegments(currentContent, [], [profile?.display_name, profile?.full_name])))
        return await handleUnverifiedOwnerQuote('The quoted words are attributed to a different source.')
      receipt.source.source_quote = payload.user_quote
      // The full command was proved against the authenticated current user message above. AU7
      // receives the exact literal clause after the command, never model-written replacement text.
      const correctionText = literalCorrectionClause(payload.user_quote)
      if (!correctionText) return validationError('The correction command must contain a literal correction sentence.')
      // The AI employee executes this correction, the owner's verified
      // message is the approval. History records the agent label and the approval reference, so
      // the same wording is never attributed to the owner as if he had edited it himself.
      const agent = await ctx.db.selectFrom('agent').select('name')
        .where('tenant_id', '=', tenantId).where('id', '=', ctx.input.agentId).executeTakeFirst()
      if (!agent?.name)
        return policyDeniedError('A correction requires the current AI employee identity that executes it.')
      const requestId = governedChatRequestId('correct', { sessionId, runId, stepId: step }, payload.unit_id)
      const { KnowledgeRememberService } = await import('../../../../services/atomic-units/KnowledgeRememberService')
      return resultPayloadString({ status: 'ok', governed_action: await new KnowledgeRememberService(ctx.db)
        .correct({ ...target, requestId, correctionText,
          agentOrigin: { agent_label: agent.name, approval_ref: `chat_message:${sourceMessageId}` } }) })
    }
    const parsed = exposedToolSchemas.knowledge_retract.safeParse(ctx.parsed.data)
    if (!parsed.success) return validationError('Use the exact unit_id and action; retract requires the literal current user_quote. The server resolves current head fences.')
    const payload = parsed.data
    if (payload.action === 'retract' && (!payload.user_quote?.trim() || !current.content?.includes(payload.user_quote))) {
      return policyDeniedError('Withdrawal requires a literal quote from the current user request; the model must establish explicit forget intent.')
    }
    const service = new KnowledgeRetractionService(ctx.db)
    const target = { tenantId, userId, unitId: payload.unit_id }
    const binding = await service.authorizeChatWithdrawal({ ...target, threadId: chatThreadId,
      turnId: chatTurnId, runId, sessionId,
      sourceMessageId, sourceCreatedAt: current.created_at,
      request: current.content ?? '' })
    if (binding.status === 'rejected') {
      const definition = KNOWLEDGE_CHANGE_ERRORS.find(row => row.code === binding.code)
      return resultPayloadString({ status: 'rejected', ...(definition
        ? canonicalAgentToolErrorFromDefinition(definition, binding.code, binding.message)
        : { error_code: binding.code, message: binding.message }) })
    }
    receipt.withdrawn = { unit_id: binding.unit_id, action: 'withdrawn', kind: binding.kind,
      value: binding.value, source: binding.source,
      ...(!binding.source.source_quote ? { message: 'The withdrawn persisted statement is verified; its original literal source quote is unavailable in the current authorized conversation.' } : {}) }
    const fresh = await readCurrent(chatSource)
    if (!fresh || fresh.content !== current.content) return policyDeniedError('The authenticated withdrawal turn changed; no knowledge was withdrawn.')
    if (payload.action === 'prepare_retract') {
      const preparedResult = await service.prepare(target)
      if (!('expected_head_versions' in preparedResult)) {
        return validationError('This historical unit has no retractable current head.')
      }
      const { expected_head_versions: _headFence, ...prepared } = preparedResult
      return resultPayloadString({ status: 'prepared', retraction: { ...prepared,
        next_action: { tool: 'knowledge_retract', action: 'retract',
          required: ['unit_id', 'user_quote'], server_resolves_current_heads: true } } })
    }
    const requestId = governedChatRequestId('retract', { sessionId, runId, stepId: step }, payload.unit_id)
    // OCC values are not model arguments. Resolve the complete current fence through the
    // same authorized reader; AU7 still compares that exact fence under its write locks.
    const prepared = await service.prepare(target)
    if (!('expected_head_versions' in prepared)) {
      return validationError('This historical unit has no retractable current head.')
    }
    const governedAction = await service.retract({ ...target,
      requestId, expectedHeadVersions: prepared.expected_head_versions,
      expectedRevision: 'expected_revision' in prepared ? prepared.expected_revision : null })
    return resultPayloadString({ status: 'ok', governed_action: governedAction,
      ...(governedAction.action === 'retract' && governedAction.state === 'completed'
        ? { reply_contract: {
            acknowledge: 'completed_retraction_only',
            language_rule: 'Write ordinary prose in the current user language. Internal action, lifecycle and label codes are data, never reply wording. Describe withdrawal and retained history in that language; do not copy retracted, invalidated, inactive, superseded, unit_retract or chat.source_fact into the visible answer or its details.',
            must_not_restate_unaffected_preferences: true,
            must_not_claim_new_save: true,
          } }
        : {}) })
  } catch (error) {
    if (error instanceof KnowledgeRunAuthorityError) return policyDeniedError(error.message)
    const status = (error as { statusCode?: number } | null | undefined)?.statusCode
    if (status === 400 || status === 422) return resultPayloadString({ status: 'rejected',
      error_code: /^[A-Z][A-Z0-9_]{0,127}$/.test(String((error as { code?: unknown }).code))
        ? (error as { code: string }).code : 'KNOWLEDGE_WRITE_INPUT_REJECTED',
      message: 'The proposed knowledge change failed validation; no write was accepted.' })
    if (status === 404) return notFoundError('No readable knowledge unit was found for this workspace.')
    if (status === 409 && receipt.saraCorrection)
      return occError('The unit or policy changed. Retry with the same unit_id and statement; the server resolves the current fence.')
    if (status === 409) return occError(ctx.input.toolName === 'knowledge_correct'
      ? 'The unit or policy changed. Retry with the same unit_id and exact current user_quote; the server resolves the current fence.'
      : 'The unit or policy changed; prepare the exact unit again before retrying.')
    if (status === 403) return policyDeniedError(ctx.input.toolName === 'knowledge_retract'
      ? 'Governed knowledge withdrawal is not enabled or permitted in this workspace.'
      : 'Governed knowledge changes are not enabled or permitted in this workspace.')
    throw error
  }
}

// Only quote, shape and classification failures change the attribution of a save.
const conclusionReasons = new Map<string, string>([
  ['SOURCE_QUOTE_REQUIRED', 'The supplied quote was empty.'],
  ['OWNER_QUOTE_AMBIGUOUS', 'The quote occurs more than once in the current message.'],
  ['CHAT_FOREIGN_SPEAKER', 'The quote is part of text attributed to someone else.'],
  ['SAME_RUN_TOOL_QUOTE_REQUIRED', 'The exact quote could not be matched to an eligible source.'],
  ['MAIL_QUOTE_SOURCE_AMBIGUOUS', 'The quote matches more than one eligible mail.'],
  ['CHAT_ATOMIC_UNIT_SOURCE_QUOTE_MISMATCH', 'The quote does not match the cited text.'],
  ['CHAT_ATOMIC_UNIT_SOURCE_SPAN_INVALID', 'The quote could not be located in the cited text.'],
  ['CHAT_ATOMIC_UNIT_SOURCE_NOT_EXPLICIT', 'The quote does not establish an explicit owner statement.'],
  ['CHAT_ATOMIC_UNIT_OWNER_SELF_STATEMENT_MISBOUND', 'The quote does not establish the proposed subject.'],
  ['PREFERENCE_LITERAL_QUOTE_REQUIRED', 'The quote does not contain a literal preference.'],
  ['FOREIGN_CONTENT_FACTS_ONLY', 'The source cannot establish an owner rule or preference.'],
  ['SUBJECT_UNRESOLVED', 'The proposed subject could not be identified.'],
  ['CHAT_ATOMIC_UNIT_SUBJECT_UNRESOLVED', 'The proposed subject could not be identified.'],
  ['CHAT_ATOMIC_UNIT_SUBJECT_UNREPRESENTED', 'The proposed subject could not be identified.'],
  ['CHAT_ATOMIC_UNIT_ABOUT_KIND_UNSUPPORTED', 'The proposed type of subject could not be applied.'],
  ['CHAT_ATOMIC_UNIT_SHAPE', 'The statement did not fit the source-backed form.'],
  ['CHAT_ATOMIC_UNIT_SOURCE_ASSERTION_INVALID', 'The statement did not fit the source-backed form.'],
  ['CHAT_ATOMIC_UNIT_SOURCE_LITERAL_TOO_LARGE', 'The quote did not fit the source-backed form.'],
  ['CHAT_ATOMIC_UNIT_UNSUPPORTED_STATEMENT', 'The statement did not fit the source-backed classification.'],
  ['CHAT_ATOMIC_UNIT_SOURCE_ACT_UNDECLARED', 'The quote did not establish the proposed kind of statement.'],
  ['CHAT_STATEMENT_LANGUAGE_MISMATCH', 'The statement and its evidence did not match in language.'],
  ['CHAT_SPEECH_ACT_NOT_KNOWLEDGE', 'The quote did not establish a durable statement.'],
  ['CHAT_INFERENCE_NOT_ADMITTED', 'The source supports this as an inference.'],
  ['CHAT_EXPLICIT_PREFERENCE_VALUE_MISMATCH', 'The quote did not substantiate the proposed preference.'],
  ['CHAT_EXPLICIT_STATEMENT_PROPOSAL_INVALID', 'The statement did not fit the source-backed form.'],
  ['CHAT_EXPLICIT_STATEMENT_PROPOSAL_UNREPRESENTED', 'The statement did not fit the source-backed classification.'],
  ['RUN_STATEMENT_PROPOSAL_INVALID', 'The statement did not fit the source-backed form.'],
])

function ownerQuoteLocation(content: string, normalizedQuote: string) {
  const normalized = normalizeKnowledgeWriteChatQuote(content)
  const start = normalized.indexOf(normalizedQuote)
  if (start < 0) return { kind: 'absent' } as const
  if (normalized.indexOf(normalizedQuote, start + 1) !== -1) return { kind: 'ambiguous' } as const

  const end = start + normalizedQuote.length
  let removed = 0
  let sourceStart = start
  let sourceEnd = end
  // Only runs of whitespace change the length. Map both UTF-16 boundaries to the original.
  for (const whitespace of content.matchAll(/\s{2,}/gu)) {
    const position = whitespace.index! - removed
    if (position >= end) break
    const excess = whitespace[0].length - 1
    if (position < start) sourceStart += excess
    sourceEnd += excess
    removed += excess
  }
  return { kind: 'match', sourceStart, sourceEnd, quote: content.slice(sourceStart, sourceEnd) } as const
}

async function executeKnowledgeRemember(ctx: CanonicalAgentExecutorContext, receipt: ReceiptState): Promise<string> {
  const { userId, tenantId, runtime } = ctx.input
  const parsed = knowledgeRememberExecutionSchema.safeParse(ctx.parsed.data)
  if (!parsed.success) return validationError('Supply a self-contained statement and any applicable evidence fields.')
  if (!userId || !runtime?.stepId || !runtime.runLeaseOwner || !Number.isSafeInteger(runtime.runLeaseGeneration))
    return policyDeniedError('Remembering requires a live authorized run.')
  const scope: KnowledgeRunScope = { tenantId, userId, sessionId: runtime.sessionId, runId: runtime.runId,
    queuedMemoryAfterReply: isQueuedChatMemoryWrite(ctx.input.toolName, runtime),
    stepId: runtime.stepId, leaseOwner: runtime.runLeaseOwner, leaseGeneration: runtime.runLeaseGeneration!,
    threadId: runtime.chatThreadId, turnId: runtime.chatTurnId, sourceMessageId: runtime.sourceMessageId }
  const { statement, quote } = parsed.data
  if ([statement, quote].some(text => text !== undefined && redactSensitiveText(text) !== text))
    return resultPayloadString({ status: 'rejected', reason: 'RUN_STATEMENT_SENSITIVE_CONTENT' })

  try {
    const authority = await timeStepAwait('knowledge.remember.run_authority', () => requireKnowledgeRunAuthority(ctx.db, scope))
    receipt.userMessage = authority.userMessage
    if (scope.queuedMemoryAfterReply && 'replySchemaFailed' in runtime && runtime.replySchemaFailed === true)
      receipt.replyFailure = 'schema_validation_failed'
    else if ('replyFailure' in authority) receipt.replyFailure = authority.replyFailure
    const { GovernedChatAtomicUnitMaterializer, readChatSourceSenderClass } =
      await import('../../../../services/prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
    const sender = authority.origin === 'chat'
      ? await timeStepAwait('knowledge.remember.current_source', () =>
          readChatSourceSenderClass(ctx.db, scope.threadId!, scope.sourceMessageId!, tenantId))
      : undefined
    if (sender === null || (sender === 'machine' && !authority.plannerQuestion))
      return resultPayloadString({ status: 'rejected', reason: 'RUN_SOURCE_UNAVAILABLE' })

    const readOwnerNames = async () => {
      const profile = await ctx.db.selectFrom('user_profiles').select(['display_name', 'full_name'])
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId).executeTakeFirst()
      return [profile?.display_name, profile?.full_name]
    }
    receipt.source = { source_message_id: null, thread_id: scope.threadId ?? null, source_quote: null }
    const conclude = async (reason?: string, sourceSummary: { run_sources?: RunQuoteSources } = {}) => {
      const { writeSaraConclusion } = await import('../../../../services/atomic-units/SaraConclusionWriter')
      const outcome = await timeStepAwait('knowledge.remember.conclusion', () =>
        writeSaraConclusion(ctx.db, { scope, statement, authority, sender }))
      if (outcome.status === 'rejected' || outcome.status === 'abstained')
        return resultPayloadString({ ...outcome, ...sourceSummary })
      receipt.source = { source_message_id: null, thread_id: scope.threadId ?? null, source_quote: null }
      return resultPayloadString({ ...outcome, ...sourceSummary, stored_as: 'sara_conclusion',
        ...(reason ? { reason_code: reason.split(':', 1)[0], reason: conclusionReasons.get(reason.split(':', 1)[0]!) } : {}) })
    }
    if (!quote?.trim()) {
      if ('programReadIssue' in authority && authority.programReadIssue)
        return resultPayloadString({ status: 'abstained', reason: PROGRAM_SOURCE_REQUIRED })
      if (await semanticMemoryLearningAllowed(ctx.db, tenantId, 'research_results', authority.origin === 'chat')) {
        const ownerNames = (await readOwnerNames()).filter((name): name is string => Boolean(name?.trim()))
        const attributed = await timeStepAwait('knowledge.remember.owner_attribution', () =>
          judgeStatementOwnerAttribution({ ...scope, statement, ownerNames }))
        if (attributed)
          return resultPayloadString({ status: 'rejected', error_code: 'QUOTE_NOT_IN_OWNER_MESSAGE' })
      }
      return await conclude(quote === undefined ? undefined : 'SOURCE_QUOTE_REQUIRED')
    }

    const currentSource = { tenantId, userId, threadId: scope.threadId!, turnId: scope.turnId!,
      runId: scope.runId, sourceMessageId: scope.sourceMessageId! }
    const agentSender = sender && isAgentSenderClass(sender) ? sender : undefined
    let chatQuote: { messageId: string; message?: string; sourceStart: number; quote: string; senderRole?: string;
      sourceAuthorshipEvidence?: MemoryWriteJudgmentInput['forwardedMail'] } | undefined
    let currentQuoteIssue: string | undefined
    if (sender === 'owner' || agentSender) {
      const { source, currentIssue } = await timeStepAwait(agentSender ? 'knowledge.remember.agent_quote' : 'knowledge.remember.owner_quote', async () => {
        const repositoryScope = agentSessionScope(tenantId, ctx.db)
        const sourceBinding = { ...currentSource, sessionId: scope.sessionId, queuedMemoryAfterReply: scope.queuedMemoryAfterReply }
        let candidates = await listKnowledgeWriteChatQuoteSources(repositoryScope, sourceBinding, quote)
        if (agentSender) {
          const current = await getCurrentKnowledgeWriteChatSource(repositoryScope, sourceBinding)
          if (!current) return {}
          const currentCandidate = candidates.find(candidate => candidate.id === currentSource.sourceMessageId)
          const earlier = candidates.filter(candidate => candidate.created_at < current.created_at ||
            (candidate.created_at.getTime() === current.created_at.getTime() && candidate.id < currentSource.sourceMessageId))
          candidates = currentCandidate ? [currentCandidate, ...earlier] : earlier
        }
        let currentIssue: string | undefined
        const normalizedQuote = normalizeKnowledgeWriteChatQuote(quote)
        let ownerNames: (string | null | undefined)[] | undefined
        for (const candidate of candidates) {
          if (candidate.id !== currentSource.sourceMessageId &&
              await chatMessageSender(ctx.db, { ...candidate, tenant_id: tenantId }) !== sender) continue
          const content = candidate.content ?? ''
          const match = ownerQuoteLocation(content, normalizedQuote)
          if (match.kind === 'absent') continue
          let issue: string | undefined
          if (match.kind === 'ambiguous') {
            issue = 'OWNER_QUOTE_AMBIGUOUS'
          } else if (agentSender) {
            return { source: { messageId: candidate.id, sourceStart: match.sourceStart, quote: match.quote,
              senderRole: chatMessageSenderRole(candidate) }, currentIssue }
          } else {
            ownerNames ??= await readOwnerNames()
            const segments = ownerForeignSegments(content, [], ownerNames)
            if (quoteInsideForeign(content, match.quote, segments) ||
                segments.some(segment => segment.start < match.sourceEnd && segment.end > match.sourceStart)) {
              issue = 'CHAT_FOREIGN_SPEAKER'
            } else {
              const senderClass = explicitMemoryOwnerClass(candidate)
              const sourceAuthorshipEvidence = senderClass && senderClass === sender
                ? { senderClass, segments } : undefined
              return { source: { messageId: candidate.id, message: content, sourceStart: match.sourceStart, quote: match.quote,
                sourceAuthorshipEvidence }, currentIssue }
            }
          }
          if (!agentSender && candidate.id === currentSource.sourceMessageId) currentIssue = issue
        }
        return { currentIssue }
      })
      chatQuote = source
      currentQuoteIssue = currentIssue
    }

    const classifier = runtime.knowledgeWriteContext?.classifierRuntime
    if ((agentSender || !chatQuote || !parsed.data.preference) &&
        (!classifier?.provider?.trim() || !classifier.model?.trim() || !classifier.promptVersion?.trim()))
      return policyDeniedError('The served model binding for this source-backed statement is unavailable.')
    const exactQuote = chatQuote?.quote ?? quote
    if (redactSensitiveText(exactQuote) !== exactQuote)
      return resultPayloadString({ status: 'rejected', reason: 'RUN_STATEMENT_SENSITIVE_CONTENT' })
    const source = chatQuote && chatQuote.messageId !== currentSource.sourceMessageId
      ? { ...currentSource, sourceMessageId: chatQuote.messageId, currentUserMessageId: currentSource.sourceMessageId }
      : currentSource

    if (agentSender && chatQuote) {
      receipt.source = { source_message_id: source.sourceMessageId, thread_id: source.threadId, source_quote: exactQuote }
      const { sourceStart, senderRole } = chatQuote
      const written = await timeStepAwait('knowledge.remember.writer', () =>
        new GovernedChatAtomicUnitMaterializer(ctx.db).materializeExplicitStatement({
          tenantId, requestedByUserId: userId, threadId: source.threadId, turnId: source.turnId, runId: source.runId,
          userMessageId: source.sourceMessageId, currentUserMessageId: source.currentUserMessageId,
          memorySourceSender: { class: agentSender, role: senderRole }, memorySourceForm: 'literal', memoryScope: 'thread',
          classifier: classifier!, proposal: { assertionId: 'statement', category: 'source_fact', labelKey: 'chat.source_fact',
            summary: exactQuote, sourceQuote: exactQuote, sourceStart, sourceEnd: sourceStart + exactQuote.length },
        }))
      if (written.rememberReceipt?.sourceQuote) receipt.source.source_quote = written.rememberReceipt.sourceQuote
      return resultPayloadString(written)
    }

    // A preference holds in every later chat. The memory pass asks how long the owner meant it, and so does this way.
    // A weekly priority carries its own end. An unclear or missing judgment leaves SARA's own classification.
    const duration = chatQuote?.message !== undefined && !agentSender && parsed.data.preference && !parsed.data.weekly_priority
      ? await timeStepAwait('knowledge.remember.preference_duration', async () => judgePreferenceDuration({ tenantId, userId,
          threadId: source.threadId, runId: source.runId, turnId: source.turnId, messageId: chatQuote!.messageId,
          message: chatQuote!.message!, quote: exactQuote,
          precedingAnswer: await readPrecedingAnswer(ctx.db, { threadId: source.threadId, messageId: chatQuote!.messageId }) })) : null
    const scopedPreference = duration === 'this_request_only' || duration === 'agreed_once' ? 'thread' as const
      // "Yes, keep it that way" has its content in SARA's sentence before. That sentence is saved as the agreed rule.
      : duration === 'agreed_rule' ? 'user' as const : undefined
    const proposal = rememberStatementProposal(scopedPreference
      ? { ...parsed.data, preference: undefined, category: 'constraint', label_key: 'chat.stable_constraint' } : parsed.data,
    exactQuote, chatQuote?.sourceStart ?? 0)
    if (chatQuote) {
      if (!(await semanticMemoryLearningAllowed(ctx.db, tenantId, 'chat_statements', true)))
        return resultPayloadString({ status: 'rejected', reason: 'MEMORY_LEARNING_DISABLED' })
      receipt.source = { source_message_id: source.sourceMessageId, thread_id: source.threadId, source_quote: exactQuote }
    } else {
      receipt.source.source_quote = quote
    }

    const outcome = await (async () => {
      if (!chatQuote) return timeStepAwait('knowledge.remember.writer', () =>
        new GovernedChatAtomicUnitMaterializer(ctx.db).materializeRunToolStatement({
          scope, classifier: classifier!, proposal, threadScoped: sender !== undefined && sender !== 'owner',
        }))
      if (parsed.data.preference && !scopedPreference) {
        const sourceQuote = literalRememberedPreferenceClause(exactQuote)
        if (!sourceQuote) return { status: 'rejected' as const, reason: 'PREFERENCE_LITERAL_QUOTE_REQUIRED' }
        const { KnowledgePreferenceService, KnowledgePreferenceError } =
          await import('../../../../services/atomic-units/KnowledgePreferenceService')
        try {
          return await timeStepAwait('knowledge.remember.writer', () => new KnowledgePreferenceService(ctx.db).remember({
            ...source, sourceQuote, dimension: parsed.data.preference!, weeklyPriority: parsed.data.weekly_priority,
            ...(source.currentUserMessageId ? { sourceStart: proposal.sourceStart + exactQuote.indexOf(sourceQuote) } : {}),
          }))
        } catch (error) {
          if (error instanceof KnowledgePreferenceError && error.code === 'PREFERENCE_LITERAL_QUOTE_REQUIRED')
            return { status: 'rejected' as const, reason: error.code }
          throw error
        }
      }
      const { KnowledgeRememberService } = await import('../../../../services/atomic-units/KnowledgeRememberService')
      const { sourceAuthorshipEvidence } = chatQuote
      return timeStepAwait('knowledge.remember.writer', () =>
        new KnowledgeRememberService(ctx.db).remember({
          ...source, classifierRuntime: classifier!, proposal, sourceAuthorshipEvidence,
          ...(proposal.labelKey === 'chat.stable_constraint' ? { memoryScope: scopedPreference ?? 'user' as const } : {}),
        }))
    })()

    if ((outcome.status === 'rejected' || outcome.status === 'abstained') && outcome.reason &&
        conclusionReasons.has(outcome.reason.split(':', 1)[0]!)) {
      const sourceSummary = 'run_sources' in outcome && outcome.run_sources ? { run_sources: outcome.run_sources } : {}
      if (outcome.reason === 'SAME_RUN_TOOL_QUOTE_REQUIRED' && sender === 'owner' && !currentQuoteIssue) {
        return resultPayloadString({ status: 'rejected', error_code: 'QUOTE_NOT_IN_OWNER_MESSAGE', ...sourceSummary })
      }
      if (outcome.reason === 'SAME_RUN_TOOL_QUOTE_REQUIRED' && agentSender === 'owner_delegate') {
        return resultPayloadString({ status: 'rejected', error_code: 'QUOTE_NOT_IN_DELEGATE_MESSAGE', ...sourceSummary })
      }
      const reason = outcome.reason === 'SAME_RUN_TOOL_QUOTE_REQUIRED'
        ? currentQuoteIssue ?? outcome.reason
        : outcome.reason
      return await conclude(reason, sourceSummary)
    }
    if (!chatQuote && receipt.source && 'rememberReceipt' in outcome && outcome.rememberReceipt?.sourceQuote)
      receipt.source.source_quote = outcome.rememberReceipt.sourceQuote
    return resultPayloadString(scopedPreference === 'thread' && ['activated', 'confirmed'].includes(outcome.status)
      ? { ...outcome, applies_to: 'this_chat_only',
          applies_to_note: 'Saved for this chat only, because the owner meant one piece of work. Do not say that it holds in later chats. If the owner wants that, save it again with a quote that says so.' }
      : outcome)
  } catch (error) {
    if (error instanceof KnowledgeRunAuthorityError) return policyDeniedError(error.message)
    throw error
  }
}

function rememberStatementProposal(input: KnowledgeRememberArguments, quote: string, start: number) {
  // The schema requires the model-owned pair for every quoted owner statement without preference.
  // A preference-bearing read-tool quote stays a foreign source fact; run-tool writes still reject
  // every non-source_fact label in the existing writer.
  const category = input.category ?? (input.preference !== undefined ? 'source_fact' as const : undefined)
  const labelKey = input.label_key ?? (input.preference !== undefined ? 'chat.source_fact' as const : undefined)
  if (!category || !labelKey) throw new Error('KNOWLEDGE_REMEMBER_CLASSIFICATION_REQUIRED')
  return { assertionId: 'statement', category, labelKey,
    summary: input.statement, sourceQuote: quote, sourceStart: start, sourceEnd: start + quote.length,
    about: input.about, validFrom: input.valid_from, validUntil: input.valid_until }
}
