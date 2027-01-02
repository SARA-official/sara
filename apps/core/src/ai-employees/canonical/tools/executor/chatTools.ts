import { agentSessionScope, knowledgeWriteChatMessageQuery, listKnowledgeRememberChatProofsPage } from '../../../../db/repositories/agentSession'
import { chatMessageSender } from '../../../../services/chat/ChatMessageSender'
import { renderTypedValue } from '../../../../services/atomic-units/AtomicUnitProjectionRenderer'
import { TypedValueSchema } from '../../../../services/atomic-units/AtomicUnitTypes'
import { isLegacyDeliveredChatMarker } from '../../runtime/chatTranscriptReceipt'
import { stripLeadingLegacySaraReplyHeader, stripTrailingHistoricalMetadataLine } from '../../runtime/chatWireCuts'
import { sanitizeAssistantPresentationText } from '../../../../coreengine/presenter/sanitizeAssistantOutput'
import { confirmedWriteDisplay } from '../../../../coreengine/presenter/confirmedWriteDisplay'
import { canonicalJson } from '../../../../toolbroker/capabilities/CapabilityGraphContracts'
import { coreEngine } from '../../../../coreengine/coreEngine'
import type { ChatSourceOmission } from '../../../../coreengine/types'
import { unlinkedChatSourceNames, isChatUtilityOutputContent, recordChatSourceOmission } from '../../../../services/chat/chatSemanticMessages'
import { detectCurrentMessageLanguage } from '../../promptContext'
import { timeStepAwait } from '../../runtime/stepTimings'
import { chatMessageCreateExecutionSchema } from '../schemas'
import { loadPresentationCompletionReply, plainResponseOptions } from './presentationCompletionReply'
import { literalRememberedPreferenceClause } from './literalRememberedPreferenceClause'
import { waitForChatDocumentPdfs } from './documentOutputReadiness'
import { resolveDocumentReadReference, presentDocumentReadLinks } from './references'
import { resolveRecordChangeReference } from './recordChangeReferences'
import { checkPresentationCompletionCounts, measuredPresentationFactsLine, removePresentationReplyInternalIds, verifyPresentationCompletionReply } from '../../../../services/audio-presentation/presentationCompletionReply'
import {
  ANSWER_CORE_DELIVERY_CHANGED,
  computeCanonicalCoreEngineIdempotencyKey,
  crypto,
  executionError,
  validationError,
  type CanonicalAgentExecutorContext,
  type CanonicalAgentExecutorInput,
} from './shared'

const CORE_TRACE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const ESBUILD_STOPPED_MESSAGES = new Set([
  'The service is no longer running',
  'The service was stopped',
  'The esbuild service is no longer running',
  'The esbuild service was stopped',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function safeCoreErrorClass(error: unknown): 'TransformError' | 'other' | 'unavailable' {
  const details = isRecord(error) && isRecord(error.details) ? error.details : null
  if (!details || typeof details.name !== 'string' || details.name.length === 0) {
    return 'unavailable'
  }
  return details.name === 'TransformError' ? 'TransformError' : 'other'
}

function safeCoreCauseCode(error: unknown): 'ESBUILD_SERVICE_STOPPED' | 'CHAT_RUN_COMMIT_STEP_MISMATCH' | null {
  if (
    isRecord(error) &&
    isRecord(error.details) &&
    error.details.name === 'Error' &&
    error.message === 'CHAT_RUN_COMMIT_STEP_MISMATCH'
  ) return 'CHAT_RUN_COMMIT_STEP_MISMATCH'
  if (safeCoreErrorClass(error) !== 'TransformError' || !isRecord(error)) return null

  const details = isRecord(error.details) ? error.details : null
  const messages = [error.message, details?.message]
  return messages.some(
    (message) => typeof message === 'string' && ESBUILD_STOPPED_MESSAGES.has(message)
  )
    ? 'ESBUILD_SERVICE_STOPPED'
    : null
}

function safeCoreCauseDetail(code: ReturnType<typeof safeCoreCauseCode>): string {
  if (code === 'CHAT_RUN_COMMIT_STEP_MISMATCH') {
    return 'The reply could not be matched to its exact running durable tool step.'
  }
  if (code === 'ESBUILD_SERVICE_STOPPED') return 'The build transformation service stopped.'
  return 'The underlying CoreEngine cause is not classified.'
}

function safeCoreTraceId(value: unknown): string | null {
  return typeof value === 'string' && CORE_TRACE_ID_PATTERN.test(value) ? value : null
}

type RememberReceiptStep = {
  step_tenant_id: string
  step_session_id: string
  step_run_id: string
  step_status: string
  step_tool_key: string
  result_status: string
  input_json: unknown
  result_json: unknown
  turn_id: string
  turn_tenant_id: string
  requested_by_user_id: string | null
  user_message_id: string
  source_message_id: string
  source_thread_id: string
  turn_thread_id: string
  source_role: string
  source_content: string | null
  superseded_by_message_id: string | null
  ai_context_enabled: boolean
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function decodedToolResult(value: unknown): Record<string, unknown> {
  const toolResult = record(value).tool_result
  if (isRecord(toolResult)) return toolResult
  if (typeof toolResult !== 'string') return {}
  try {
    const parsed = JSON.parse(toolResult)
    return record(parsed)
  } catch {
    return {}
  }
}

async function verifiedRememberReceipts(
  ctx: CanonicalAgentExecutorContext
): Promise<string[]> {
  const runtime = ctx.input.runtime
  const userId = ctx.input.userId
  const threadId = record(ctx.parsed.data).thread_id
  if (
    !runtime?.sessionId || !runtime.runId || !runtime.sourceMessageId || !runtime.chatTurnId ||
    !userId || typeof threadId !== 'string'
  ) return []

  const rows = await (async () => {
    const rows: Awaited<ReturnType<typeof listKnowledgeRememberChatProofsPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listKnowledgeRememberChatProofsPage(agentSessionScope(ctx.input.tenantId, ctx.db), { sessionId: runtime.sessionId, runId: runtime.runId, turnId: runtime.chatTurnId, threadId: threadId, userId: userId, sourceMessageId: runtime.sourceMessageId }, { after })
      rows.push(...page.rows)
      after = page.next
    } while (after)
    return rows
  })() as RememberReceiptStep[]

  const receipts = new Set<string>()
  const savedUnitIds = new Set<string>()
  for (const row of rows) {
    const input = record(row.input_json)
    const result = decodedToolResult(row.result_json)
    const sourceQuote = typeof input.source_quote === 'string' ? input.source_quote : ''
    const literalRemembered = sourceQuote
      ? literalRememberedPreferenceClause(sourceQuote)
      : null
    const remembered = typeof result.remembered_sentence === 'string'
      ? result.remembered_sentence : ''
    if (
      row.step_tenant_id !== ctx.input.tenantId ||
      row.turn_tenant_id !== ctx.input.tenantId ||
      row.step_session_id !== runtime.sessionId ||
      row.step_run_id !== runtime.runId ||
      row.step_status !== 'completed' ||
      row.result_status !== 'success' ||
      row.turn_id !== runtime.chatTurnId ||
      row.requested_by_user_id !== userId ||
      row.user_message_id !== runtime.sourceMessageId ||
      row.source_message_id !== runtime.sourceMessageId ||
      row.turn_thread_id !== threadId ||
      row.source_thread_id !== row.turn_thread_id ||
      row.source_role !== 'user' ||
      row.superseded_by_message_id !== null ||
      row.ai_context_enabled !== true
    ) continue
    const receiptLocale = result.receipt_locale
    if ((row.step_tool_key === 'knowledge_remember' || row.step_tool_key === 'knowledge_correct') &&
        (receiptLocale === 'de' || receiptLocale === 'en') && Array.isArray(result.entries)) {
      const [{ readSavedToolKnowledgeEntry }, { formatCanonicalKnowledgeReceipt }] = await Promise.all([
        import('../../../../services/chat/memory-pass/ChatMemoryPassReceipt'),
        import('./knowledgeRetractionTools'),
      ])
      for (const value of result.entries) {
        const entry = readSavedToolKnowledgeEntry(value)
        const source = record(record(value).source)
        if (!entry || source.thread_id !== threadId || entry.wording !== remembered ||
            (entry.action === 'updated' && row.step_tool_key !== 'knowledge_correct')) continue
        if (entry.said_by === 'owner') {
          if (typeof source.source_quote !== 'string' || !source.source_quote) continue
          if (source.source_message_id === row.source_message_id) {
            if (!row.source_content?.includes(source.source_quote)) continue
          } else {
            if (row.step_tool_key !== 'knowledge_remember' || typeof source.source_message_id !== 'string') continue
            const evidence = await knowledgeWriteChatMessageQuery(agentSessionScope(ctx.input.tenantId, ctx.db), { threadId, userId })
              .where('evidence.id', '=', source.source_message_id)
              .select(['evidence.content', 'evidence.role', 'evidence.created_at', 'evidence.message_params']).executeTakeFirst()
            if (!evidence?.content?.includes(source.source_quote) ||
                await chatMessageSender(ctx.db, { ...evidence, tenant_id: ctx.input.tenantId }) !== 'owner') continue
          }
        }
        const canonical = formatCanonicalKnowledgeReceipt(entry, receiptLocale)
        if (canonical !== result.canonical_receipt || savedUnitIds.has(entry.unit_id)) continue
        receipts.add(canonical)
        savedUnitIds.add(entry.unit_id)
      }
      continue
    }
    if (row.step_tool_key === 'knowledge_correct' || !sourceQuote || !row.source_content?.includes(sourceQuote)) continue
    if (input.kind !== 'fact' && input.kind !== 'preference') continue
    if (Array.isArray(result.entries)) {
      if (result.activated !== true || !['activated', 'confirmed'].includes(String(result.status)) ||
          typeof result.unitId !== 'string' || typeof result.canonical_receipt !== 'string') continue
      for (const value of result.entries) {
        const entry = record(value)
        const source = record(entry.source)
        if (entry.activated !== true || entry.unit_id !== result.unitId ||
            !['stored', 'confirmed'].includes(String(entry.action)) ||
            source.source_message_id !== runtime.sourceMessageId || source.thread_id !== threadId ||
            source.source_quote !== sourceQuote) continue
        const typed = TypedValueSchema.safeParse(entry.value)
        if (!typed.success) continue
        const statement = renderTypedValue(typed.data)
        const confirmed = entry.action === 'confirmed'
        const receipt = `${confirmed ? 'Schon bekannt, bestätigt' : 'Gemerkt'}: ${statement}`
        if (result.status !== (confirmed ? 'confirmed' : 'activated') ||
            remembered !== statement || result.canonical_receipt !== receipt) continue
        receipts.add(result.canonical_receipt)
      }
    } else if (input.kind === 'preference' && result.status === 'activated' &&
        result.subject_user_id === userId && literalRemembered &&
        (remembered === literalRemembered || remembered === sourceQuote)) {
      // Frozen preference results predate entries. Preserve their existing exact-quote contract.
      receipts.add(`Gemerkt: ${remembered}`)
    }
  }
  return [...receipts]
}

function rememberReceiptSentence(lineOrParagraph: string): string | null {
  // Match P7's formatting normalization and compare the complete receipt statement.
  const wording = lineOrParagraph.trimStart()
    .replace(/\*\*/g, '')
    .match(/^(?:[-+*•]\s*|[0-9]+[.)]\s+)?(?:Gemerkt|Schon bekannt, bestätigt|Saved):\s*([\s\S]+)$/iu)?.[1]
  if (!wording) return null

  // A middle dot inside the statement is content. Only skip the receipt metadata suffix.
  const sentence = wording
    .replace(/^SARA concluded:\s*/iu, '')
    .replace(/ · (?:(?:Fakt|Fact|Regel|Rule|Vorliebe|Preference|Arbeitsmethode|Working method|Wissen|Knowledge)(?= · |$)|(?:Quelle|Source): |(?:Gilt ab|Valid from|Gespeichert am|Saved at) )[^\r\n]*$/iu, '')
    .replace(/[„“”«»]/gu, '"')
    .replace(/[‚‘’‹›]/gu, "'")
    .replace(/[ \t]*\r?\n[ \t]*/g, ' ')
    .trim()
  return sentence || null
}

/** A save is confirmed beside the answer, in the server's words. A line of the answer that only repeats it is left out. */
function withoutRememberEchoes(content: string, verifiedReceipts: string[]): string {
  const receipts = new Set(verifiedReceipts)
  const receiptSentences = new Set(verifiedReceipts.map(rememberReceiptSentence))
  function isReceiptEcho(lineOrParagraph: string): boolean {
    if (receipts.has(lineOrParagraph)) return true
    const sentence = rememberReceiptSentence(lineOrParagraph)
    return sentence !== null && receiptSentences.has(sentence)
  }
  for (const receipt of receipts) {
    if (!receipt.includes('\n')) continue
    const escaped = receipt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const paragraph = new RegExp(`(^|\n\n|\n)${escaped}(?=\n|$)(\n\n|\n|$)`, 'g')
    let beforeRemoval: string
    do {
      beforeRemoval = content
      // Preserve the surrounding paragraph break while removing the whole receipt.
      content = content.replace(paragraph, (_match, before: string, after: string) =>
        before && after ? (before.length >= after.length ? before : after) : '')
    } while (content !== beforeRemoval)
  }
  const withoutDuplicates = content
    .split('\n\n')
    .map((block) => {
      if (isReceiptEcho(block)) return { removed: true, value: '' }
      const lines = block.split('\n')
      const retained = lines.filter((line) => !isReceiptEcho(line))
      return { removed: retained.length !== lines.length, value: retained.join('\n') }
    })
    // Remove only paragraphs emptied by matches to server-verified receipts. Preserve every
    // other model-authored line and its paragraph structure, including receipt-like prose.
    .filter((block) => !block.removed || block.value.length > 0)
    .map((block) => block.value)
    .join('\n\n')
  return withoutDuplicates
}

/** Whether a text already carries this receipt, by the comparison above that keeps it from standing there twice. */
export function showsRememberReceipt(content: string, receipt: string): boolean {
  return withoutRememberEchoes(content, [receipt]) !== content
}

export function resolveCanonicalChatReplySources(
  input: CanonicalAgentExecutorInput, sources: unknown[], attachCitations = false
): { sources: unknown[]; source_omissions: ChatSourceOmission[] } {
  const resolved: unknown[] = []
  const omissions: ChatSourceOmission[] = []
  for (const source of sources) {
    if (!isRecord(source)) { resolved.push(source); continue }
    const canonical = typeof source.ref === 'string' && source.ref ? source.ref : null
    const alias = typeof source.reference === 'string' && source.reference ? source.reference : null
    if (canonical && alias && canonical !== alias) { resolved.push(source); continue }
    const ref = canonical ?? alias
    const replaceRef = (value: string) => ({ ...source,
      ...(canonical ? { ref: value } : {}),
      ...(alias ? { reference: value } : {}),
    })
    const document = resolveDocumentReadReference(input, ref)
    if (document.kind === 'unavailable') {
      if (attachCitations) resolved.push(source)
      else omissions.push(recordChatSourceOmission('ordinal', 'document_handle_unavailable', ref))
      continue
    }
    if (document.kind === 'resolved') {
      resolved.push(replaceRef(document.entry.assetRef))
      continue
    }
    let canonicalRef: string | undefined
    if (typeof ref === 'string') {
      if (/^record_[a-z_]+_[1-9][0-9]*$/u.test(ref)) {
        if (!attachCitations) canonicalRef = resolveRecordChangeReference(input, ref)?.canonical_ref
      } else if (/^T[1-9][0-9]*$/u.test(ref)) {
        canonicalRef = 'topic:' + ref.slice(1)
      }
    }
    resolved.push(canonicalRef ? replaceRef(canonicalRef) : source)
  }
  return { sources: resolved, source_omissions: omissions }
}

export function createCanonicalChatReplyPresenter(input: CanonicalAgentExecutorInput, language?: string) {
  const identifierLabels: Record<string, string> = {}
  for (const source of input.referenceStore?.currentTurnWorkspaceSources ?? []) {
    if (source.entity_id && source.title) identifierLabels[source.entity_id] = source.title
  }
  const writes = input.referenceStore?.currentTurnWriteDisplays
  const currentWrites = writes && writes.tenantId === input.tenantId && writes.userId === input.userId
    && writes.turnId === input.runtime?.chatTurnId && writes.runId === input.runtime?.runId
    ? Object.values(writes.receipts).flatMap(receipt => confirmedWriteDisplay(receipt, language) ?? []) : []
  const writePresentation = currentWrites.length ? {
    identifierLabels: Object.assign({}, ...currentWrites.map(display => display.identifierLabels)),
    operationLabel: currentWrites[0]!.operationLabel,
  } : undefined
  Object.assign(identifierLabels, writePresentation?.identifierLabels)
  const options = { language, identifierLabels, confirmedWrite: writePresentation }
  const present = (value: string, stripReplyHeader = true) => {
    const reply = stripTrailingHistoricalMetadataLine(stripReplyHeader
      ? stripLeadingLegacySaraReplyHeader(value.trimStart()).trimStart() : value)
    const { text, source_omissions } = presentDocumentReadLinks(input, reply)
    return { text: sanitizeAssistantPresentationText(text, options).responseText, source_omissions }
  }
  return {
    text: (value: string) => present(value).text,
    present,
    label: (value: string) => sanitizeAssistantPresentationText(value, options).responseText,
  }
}

export async function executeCanonicalAgentChatTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, parsed } = ctx

  switch (input.toolName) {
    case 'chat_message_create': {
      /*
       * The execution shape, not the model-facing one. The model authors only `content`,
       * `reasoning_content`, `used_snippets` and `sources`; the five routing ids on this payload
       * were put there by `enrichChatMessageCreatePayload` and are server-owned. Parsing them here
       * — at the site that writes the visible reply and the thread's routing state — is what makes
       * the enriched payload typed rather than asserted, and it replaces a hand-written cast that
       * claimed every routing id was optional when three of them are always present.
       */
      const approved = input.runtime?.chatReplyDraftIdentity
      const data = parsed.data as Record<string, unknown>
      const execution = chatMessageCreateExecutionSchema.safeParse(
        !approved?.answerCoreReviewed && typeof data.content === 'string'
          ? { ...data, content: stripLeadingLegacySaraReplyHeader(data.content.trimStart()) }
          : data
      )
      if (!execution.success) {
        return validationError(execution.error.message)
      }
      const payload = execution.data
      // Match the durable step's accepted input; presentation-only changes must not re-key it.
      const idempotencyKey = ctx.journalIdentityKey ?? computeCanonicalCoreEngineIdempotencyKey(
        'chat_message_create', ctx.journalIdentityPayload ?? input.payload
      )!
      const resolvedSources = Array.isArray(payload.sources)
        ? resolveCanonicalChatReplySources(input, payload.sources) : null
      if (resolvedSources) payload.sources = resolvedSources.sources

      const deliveryReceiptField = isLegacyDeliveredChatMarker(payload.content) ? 'content'
        : typeof payload.details === 'string' && isLegacyDeliveredChatMarker(payload.details) ? 'details' : null
      if (deliveryReceiptField) {
        return validationError(
          'The reply has NOT been sent. This is an internal delivery receipt, not an answer. Answer the original request through chat_message_create in this SAME run using authorized information; do not copy the receipt or substitute an unrelated earlier answer.',
          { field: deliveryReceiptField, core_error_code: 'CHAT_DELIVERY_RECEIPT_NOT_VISIBLE_REPLY' },
          { strategy: 'answer_original_request', tool_name: 'chat_message_create' }
        )
      }
      const repairCounts = new Map<string, number>()
      for (const detail of input.runtime?.argumentRepairDetails?.() ?? []) {
        repairCounts.set(detail, (repairCounts.get(detail) ?? 0) + 1)
      }
      const repairLines = [...repairCounts].map(([detail, count]) => count === 1 ? detail : `${detail} (${count} Anpassungen.)`)
        .filter(detail => !payload.details?.includes(detail))
      if (repairLines.length) payload.details = [payload.details?.trim(),
        `Anpassungen der Werkzeugeingaben:\n${repairLines.join('\n')}`].filter(Boolean).join('\n\n')
      if (isChatUtilityOutputContent(payload.content)) {
        return validationError(
          'The reply has NOT been sent. This content is a structured Chat utility response, not a final answer. Answer the original human request through chat_message_create in this SAME run using the ordinary Chat instructions; do not repeat the utility envelope or turn its text into a final answer.',
          { field: 'content', core_error_code: 'CHAT_UTILITY_OUTPUT_NOT_VISIBLE_REPLY' },
          { strategy: 'answer_original_request', tool_name: 'chat_message_create' }
        )
      }
      const completion = await timeStepAwait('writer.presentation_completion_ms',
        () => loadPresentationCompletionReply(ctx, payload))
      const mismatches = completion
        ? verifyPresentationCompletionReply(payload.content, completion.facts, payload.presentation_fact_mentions) : []
      const countCheck = completion ? checkPresentationCompletionCounts(payload.content, completion.facts, payload.presentation_fact_mentions) : null
      const unsupportedChoices = Boolean(payload.response_choices && !payload.chat_turn_id)
      let content = payload.content
      if ((unsupportedChoices || mismatches.length) && !completion?.correctionUsed) {
        // A scheduled run cannot re-finalize an already completed user turn. Refuse only the
        // unsupported field and mechanical mismatches together, using the existing ONE correction.
        return validationError(
          (unsupportedChoices ? 'Only response_choices was refused: this automatic reply has no active canonical Chat turn. ' : '') +
          'The reply has NOT been sent. Use the ONE existing correction in this SAME run: preserve your prose, reasoning and sources in the conversation language and correct only the concrete count contradictions/omissions or internal ID tokens listed below. Mark each known count with your own visible label and its numeric phrase in presentation_fact_mentions.counts; a correct durable digit in that phrase is sufficient. Optional reply_span/claim/disclosure/output annotations need not be repaired merely for syntax. Apply delivery rules silently and preserve source-literal names. Never put debug data, JSON or internal codes into the reply. ' +
          (unsupportedChoices ? 'Remove response_choices and keep every readable option label as plain text. ' : '') +
          'Correct all issues together; do not start another run or workflow.',
          { field: unsupportedChoices ? 'response_choices' : 'presentation_fact_mentions',
            ...(unsupportedChoices ? { core_error_code: 'CHAT_RESPONSE_CHOICES_REQUIRE_TURN',
              response_choices: payload.response_choices } : {}),
            reply_preserved: true, presentation_fact_mismatches: mismatches,
            authoritative_facts: completion?.facts ?? [] },
          { strategy: mismatches.length ? 'rewrite_reply_with_verified_presentation_facts' : 'retry_same_reply_with_plain_text_options',
            tool_name: 'chat_message_create',
            example: { content: unsupportedChoices
                ? `${payload.content}\n\n${plainResponseOptions(payload.response_choices!)}` : payload.content,
              ...(payload.presentation_fact_mentions ? { presentation_fact_mentions: payload.presentation_fact_mentions } : {}),
              ...(payload.details?.trim() ? { details: payload.details } : {}),
              reasoning_content: payload.reasoning_content ?? null,
              used_snippets: payload.used_snippets ?? null, sources: payload.sources ?? null } }
        )
      }
      const options = unsupportedChoices ? plainResponseOptions(payload.response_choices!) : completion?.plainOptionLabels
      // An absent durable request cannot be repaired by appending measured output counts.
      // The existing correction was already spent; refuse this false attribution without
      // inventing replacement prose or granting another inner correction attempt.
      if (completion?.correctionUsed && countCheck?.issues.some(issue => String(issue.reason) === 'absent_request')) {
        return validationError('The reply has NOT been sent. Remove the unsupported requested-count claim; no count was requested.',
          { field: 'presentation_fact_mentions', reply_preserved: true,
            presentation_fact_mismatches: mismatches, authoritative_facts: completion.facts },
          { strategy: 'remove_unsupported_requested_count_claim', tool_name: 'chat_message_create' })
      }
      const missingOptions = options?.split('\n').filter(option => !content.includes(option.replace(/^\d+\.\s*/u, ''))).join('\n')
      if (missingOptions) content += `\n\n${missingOptions}`
      const countLine = completion && countCheck?.issues.length
        ? measuredPresentationFactsLine(completion.facts, payload.content, payload.presentation_fact_mentions) : ''
      if (countLine) {
        // The existing correction budget is exhausted. Preserve the MODEL reply and attach only
        // compact measured data, so a second refusal cannot lose this automatic completion.
        content += `\n\n${countLine}`
      }
      if (completion) content = removePresentationReplyInternalIds(content, completion.facts)
      const rememberedReceipts = await timeStepAwait('writer.remembered_receipts_ms',
        () => verifiedRememberReceipts(ctx))
      // An answer that consists of nothing but the repetition stays as she wrote it.
      if (rememberedReceipts.length > 0) content = withoutRememberEchoes(content, rememberedReceipts) || content
      await timeStepAwait('writer.document_pdf_ready_ms', () => waitForChatDocumentPdfs(ctx))

      /*
       * Wall-clock of the CoreEngine call, reported on the step result.
       *
       * This is the write that makes the reply visible, and it is the last thing between the model
       * finishing and the user seeing an answer. Without the number, a turn that spent seconds here
       * is indistinguishable on the run record from one that spent them in the model, and the two
       * have opposite fixes.
       */
      const language = payload.response_language ?? detectCurrentMessageLanguage(payload.content) ?? undefined
      const presentation = createCanonicalChatReplyPresenter(input, language)
      const presentedContent = presentation.present(content, false)
      const presentedDetails = payload.details ? presentation.present(payload.details, false) : null
      content = presentedContent.text
      // Presentation may remove all characters even after the input passed validation.
      if (!content.trim()) {
        return validationError('The reply has no visible text after presentation.', {
          field: 'content', core_error_code: 'CHAT_ANSWER_EMPTY',
        })
      }
      if (presentedDetails) payload.details = presentedDetails.text
      if (payload.response_choices) payload.response_choices = payload.response_choices.map(choice => ({
        ...choice, label: presentation.label(choice.label),
      }))
      const newSourceOmissions = [
        ...(resolvedSources?.source_omissions ?? []),
        ...presentedContent.source_omissions,
        ...(presentedDetails?.source_omissions ?? []),
      ]
      const sourceOmissions = [...(payload.source_omissions ?? []), ...newSourceOmissions]
      let sourceOmissionNames = payload.source_omission_names ?? null
      const sourceStatusNotice = input.runtime?.chatReplySourceStatusNotice ?? null
      if (newSourceOmissions.length) sourceOmissionNames = unlinkedChatSourceNames(language, {
        omissions: newSourceOmissions, previous: { names: sourceOmissionNames, omissions: payload.source_omissions ?? [] },
      })

      if (approved?.answerCoreReviewed && (
        content !== approved.payload.content ||
        (payload.details?.trim() ? payload.details : null) !== (approved.payload.details ?? null) ||
        canonicalJson(payload.sources ?? []) !== canonicalJson(approved.payload.sources ?? [])
      )) {
        return validationError('The reply changed after review and was not delivered.', {
          core_error_code: ANSWER_CORE_DELIVERY_CHANGED,
        })
      }

      const focus = payload.focus
      const focusTaskDerived = focus && !focus.task
      if (focusTaskDerived) {
        focus.task = focus.subject?.trim() || Array.from(input.runtime?.chatReplyRequestText ?? '').slice(0, 120).join('')
      }

      const engineStartedAt = Date.now()
      const result = await coreEngine.execute(
        {
          source: 'chat',
          lane: 'execution',
          tenant_id: input.tenantId,
          actor: {
            type: 'agent',
            id: input.agentId,
          },
          principal_type: 'agent',
          principal_id: input.agentId,
          active_hat_id: null,
          idempotency_key: idempotencyKey,
          raw_intent: {
            intent: 'chat.message.create',
            payload: {
              thread_id: payload.thread_id,
              // The canonical agent only ever writes the assistant's visible reply. `role` was
              // read off the payload before, but the model-facing schema has always been
              // `.strict()` without a `role` key, so no payload could ever carry one.
              role: 'assistant' as const,
              ...(focus ? { focus } : {}),
              content,
              ...(payload.details?.trim() ? { details: payload.details } : {}),
              reasoning_content: payload.reasoning_content ?? null,
              used_snippets: payload.used_snippets ?? null,
              sources: payload.sources ?? null,
              ...(payload.response_choices && !unsupportedChoices ? { response_choices: payload.response_choices } : {}),
              reply_to_user_message_ids: payload.reply_to_user_message_ids ?? null,
              agent_session_id: payload.agent_session_id ?? null,
              agent_session_run_id: payload.agent_session_run_id ?? null,
              chat_turn_id: payload.chat_turn_id ?? null,
            },
          },
        },
        {
          traceId: crypto.randomUUID(),
          authenticatedTenantId: input.tenantId,
          authenticatedChatTurnId: input.runtime?.chatTurnId ?? undefined,
          canonicalChatRunCommitAuthority: input.runtime
            ? {
                tenantId: input.tenantId,
                turnId: input.runtime.chatTurnId ?? '',
                sessionId: input.runtime.sessionId,
                runId: input.runtime.runId,
                stepId: input.runtime.stepId ?? null,
                toolCallId: input.runtime.toolCallId ?? '',
                leaseOwner: input.runtime.runLeaseOwner ?? '',
                leaseGeneration: input.runtime.runLeaseGeneration ?? -1,
                settleChatMemory: input.runtime.settleChatMemory,
                providerTurnUsage: input.runtime.providerTurnUsage ?? null,
                answeredBy: input.runtime.answeredBy ?? null,
                ...(input.runtime.replyThinking ? { replyThinking: input.runtime.replyThinking } : {}),
                ...(payload.onboarding_website_declined === true ? { onboardingWebsiteDeclined: true } : {}),
                ...(focusTaskDerived ? { focusTaskDerived: true } : {}),
                ...(sourceOmissions.length ? { sourceOmissions } : {}),
                sourceOmissionNames,
                ...(sourceStatusNotice ? { sourceStatusNotice } : {}),
                ...(rememberedReceipts.length ? { rememberReceipts: rememberedReceipts } : {}),
                ...(payload.missing_choices ? { missingChoices: payload.missing_choices } : {}),
              }
            : undefined,
          preparedAgentJournalMeta: input.runtime?.preparedAgentJournalMeta,
          actorContext: {
            traceId: crypto.randomUUID(),
            source: 'canonical-agent',
            requestId: null,
            actorType: 'ai_employee',
            actorId: input.agentId,
            tenantId: input.tenantId,
          } as any,
        }
      )

      const engineMs = Math.max(0, Date.now() - engineStartedAt)

      const messageResult = (Array.isArray(result.data) ? result.data : []).find(
        (item: any) =>
          item && typeof item === 'object' && item.type === 'chat.message.create.result'
      ) as { message?: unknown } | undefined
      const message = messageResult?.message

      const topLevelStatus = typeof result.status === 'string' ? result.status : null
      const executionStatus =
        result.execution && typeof result.execution.status === 'string'
          ? result.execution.status
          : null
      if (
        topLevelStatus !== 'success' ||
        executionStatus === 'error' ||
        message == null ||
        typeof message !== 'object'
      ) {
        const primaryCoreError = Array.isArray(result.errors) ? result.errors[0] : null
        const coreCauseCode = safeCoreCauseCode(primaryCoreError)
        const toolError = executionError(
          'Chat reply persistence failed before the visible reply was written.',
          {
            thread_id: payload.thread_id ?? null,
            // Reported on the failure too: a persistence that failed after twenty seconds and one
            // that failed immediately are different defects, and only this number separates them.
            engine_ms: engineMs,
            top_level_status: topLevelStatus,
            execution_status: executionStatus,
            action_log_id: result.action_log_id ?? null,
            core_error_code:
              primaryCoreError && typeof primaryCoreError.code === 'string'
                ? primaryCoreError.code
                : null,
            core_failure_kind: 'COREENGINE_EXECUTION_FAILED',
            core_error_class: safeCoreErrorClass(primaryCoreError),
            core_cause_code: coreCauseCode,
            core_cause_detail: safeCoreCauseDetail(coreCauseCode),
            core_trace_id: safeCoreTraceId(result.trace_id),
          },
          {
            strategy: 'terminalize_chat_turn_and_release_runtime',
            example: {
              instruction:
                'The runtime will close this turn with one attributed failure message. Do not retry chat_message_create with the same payload.',
            },
          },
          {
            runtimeRetryable: false,
            plannerRetryable: false,
          }
        )
        const errorResult = JSON.parse(toolError) as Record<string, unknown>
        if (typeof result.action_log_id === 'string' && result.action_log_id.trim().length > 0) {
          // The shared step writer consumes only a top-level action_log_id. Keep the journal row
          // bound on failures too; its error result remains an error, never execution evidence.
          errorResult.action_log_id = result.action_log_id
        }
        return JSON.stringify(errorResult, null, 2)
      }

      return JSON.stringify(
        {
          action_log_id: result.action_log_id,
          status: result.status,
          execution: result.execution,
          message: message ?? null,
          ...(focusTaskDerived ? { focus_task_derived: true } : {}),
          ...(sourceOmissions.length && !result.runtime_authority?.step_settled
            ? { source_omissions: sourceOmissions } : {}),
          ...(result.runtime_authority &&
          result.runtime_authority.step_settled === true &&
          typeof result.runtime_authority.step_id === 'string' &&
          typeof result.action_log_id === 'string'
            ? {
                runtime_wait: {
                  stepSettled: true,
                  stepId: result.runtime_authority.step_id,
                  actionLogId: result.action_log_id,
                },
              }
            : {}),
          engine_ms: engineMs,
          ...(completion ? { presentation_fact_verification: {
            status: countLine ? 'measured_line_attached' : countCheck?.issues.length || countCheck?.unverified.length
              ? 'counts_unverified' : mismatches.length ? 'id_labels_removed' : 'verified',
            correction_used: completion.correctionUsed, mismatches,
            unverified_counts: countCheck?.unverified ?? [],
            scope: 'marked_numeric_counts_and_exact_issued_ids',
            id_label_coverage: completion.facts.map(fact => fact.id_labels.complete ? 'full_issued_set' : 'legacy_uncovered_only'),
          } } : {}),
        },
        null,
        2
      )
    }

    default:
      return null
  }
}
