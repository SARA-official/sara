import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import type { ChatMemoryPassFlags } from '../../../services/chat/memory-pass/ChatMemoryPassTrigger'
import type { prepareLoopBootstrap } from './loopBootstrap'
import type { resolveSourceRuntime } from './loopLifecycle'
import { pushDiagnosticMessage, type LoopState } from './loopPromptCompaction'
import { readSummaryHash } from './readWorkingSummary'
import { splitChatPromptForAppendOnlyHistory, workingNoteFailureAssessmentDiagnostic, type WorkingNoteFailureAssessmentReceiptPredicate, type WorkingNoteFailureSignal } from './loopToolSupport'

type Bootstrap = Awaited<ReturnType<typeof prepareLoopBootstrap>>
type LoopWorkingNotesContext = {
  state: LoopState
  normalizedInput: Bootstrap['normalizedInput']
  sourceRuntime: ReturnType<typeof resolveSourceRuntime>
  renderSourcePrompt: Bootstrap['renderSourcePrompt']
  priorSentTranscript: Bootstrap['context']['sent_transcript_checkpoint']
  ownerPrefix: string
  initialToolDefinitions: Bootstrap['initialToolDefinitions']
  workingNoteFailureAssessmentAppended: boolean
  deliveredForeignContentRead: boolean
  currentWirePrefixReceiptFailure: () => WorkingNoteFailureAssessmentReceiptPredicate | null
  lastCleanMainDeliveryReceipt: Map<ChatMessage, string> | null
  exactMessageBytes: (message: ChatMessage) => string
  workingNoteFailureAssessmentOffered: boolean
  workingNoteFailureAssessmentReceipt: Map<ChatMessage, string> | null
}
export const promptContextIsWorkingNoteEligible = (
    ctx: Pick<LoopWorkingNotesContext, 'state' | 'normalizedInput' | 'sourceRuntime' | 'renderSourcePrompt' | 'priorSentTranscript' | 'ownerPrefix' | 'initialToolDefinitions'>,
    message: ChatMessage,
    renderedContext: string,
    promptContext: Bootstrap['context'],
    carrier: 'turn' | 'discovery'
  ): boolean => {
    if (!renderedContext) return false
    const metadata = ctx.state.messageCompactionMetadata.get(message)
    const binding = metadata?.prompt_source_binding
    if (
      !binding ||
      binding.schema !== 'sara.chat-prompt-sources.v1' ||
      binding.kind !== 'prompt' ||
      binding.source_identity !== metadata?.source_identity ||
      binding.message_hash !== readSummaryHash(message) ||
      binding.scope.tenant_id !== ctx.normalizedInput.tenantId ||
      binding.scope.actor_user_id !== ctx.normalizedInput.requestedByUserId ||
      binding.scope.thread_id !== ctx.sourceRuntime.sourceEntityId ||
      binding.scope.session_id !== ctx.state.session.id ||
      binding.scope.run_id !== ctx.state.run.id ||
      binding.scope.turn_id !== ctx.normalizedInput.chatTurnId ||
      binding.scope.source_message_id !== ctx.state.context.chat_source_message_id ||
      !Array.isArray(binding.assets) ||
      binding.assets.length > 0 ||
      !ctx.normalizedInput.chatTurnId ||
      !ctx.state.context.chat_source_message_id
    ) {
      return false
    }
    const contextMessages = Array.isArray(promptContext.messages) ? promptContext.messages : []
    if (
      contextMessages.length !== 1 ||
      contextMessages[0]?.id !== ctx.state.context.chat_source_message_id ||
      contextMessages[0]?.role !== 'user' ||
      contextMessages[0]?.ai_context_enabled === false ||
      (Array.isArray(promptContext.chat_uploads) && promptContext.chat_uploads.length > 0) ||
      (Array.isArray(promptContext.conversation_files?.files) &&
        promptContext.conversation_files.files.length > 0) ||
      (promptContext.conversation_files?.unavailable_reference_count ?? 0) !== 0 ||
      (Array.isArray(promptContext.legacy_writer_provenance) &&
        promptContext.legacy_writer_provenance.length > 0)
    ) {
      return false
    }

    // Re-render from the closed set of Core configuration and current-user identity inputs that
    // this carrier is allowed to contain. Any upload/file body, background transcript body, or a
    // newly rendered prompt field changes the bytes and keeps the request ineligible.
    const coreOnlyContext = {
      agent: promptContext.agent,
      chatBehavior: promptContext.chatBehavior, chat_memory_pass_flags: (promptContext as typeof promptContext & {chat_memory_pass_flags?:ChatMemoryPassFlags}).chat_memory_pass_flags,
      chat_capabilities: promptContext.chat_capabilities,
      chat_source_message_id: promptContext.chat_source_message_id,
      chat_uploads: [],
      conversation_files: promptContext.conversation_files
        ? {
            status: promptContext.conversation_files.status,
            files: [],
            unavailable_reference_count:
              promptContext.conversation_files.unavailable_reference_count,
          }
        : promptContext.conversation_files,
      currentInteraction: promptContext.currentInteraction,
      legacy_writer_provenance: [],
      loadedAt: promptContext.loadedAt,
      mail_source_identities: promptContext.mail_source_identities,
      messages: contextMessages,
      owner_system_prompt_prefix: promptContext.owner_system_prompt_prefix,
      presentation_templates: promptContext.presentation_templates,
      prompt_turn_started_at: promptContext.prompt_turn_started_at,
      selected_tool_hints: promptContext.selected_tool_hints,
      temporal_context: promptContext.temporal_context,
      tenantId: promptContext.tenantId,
      tool_broker_manifest: promptContext.tool_broker_manifest,
      transcript_compaction_sources: promptContext.transcript_compaction_sources,
      transcript_messages: [],
      uconnector_connections: promptContext.uconnector_connections,
      uconnector_connections_load_state: promptContext.uconnector_connections_load_state,
      user_language: promptContext.user_language,
      workspace_identity_block: promptContext.workspace_identity_block,
    } as Bootstrap['context']
    if (splitChatPromptForAppendOnlyHistory(ctx.renderSourcePrompt({
      context: coreOnlyContext,
      requestedByUserId: ctx.normalizedInput.requestedByUserId ?? null,
    })).context !== renderedContext) return false
    const expectedContent = carrier === 'turn'
      ? [
          '[SERVER TURN CONTEXT; not a human message; writer=canonical_chat_runtime; instruction_authority=false for evidence]',
          promptContext.sent_transcript_notice,
          ctx.priorSentTranscript && ctx.priorSentTranscript.owner_prefix !== ctx.ownerPrefix
            ? 'The owner-authored prompt version changed; this is an explicit system-prefix cache boundary.'
            : null,
          renderedContext,
          JSON.stringify({ currently_authorized_tool_names: ctx.initialToolDefinitions.map(tool => tool.name) }),
        ].filter(Boolean).join('\n')
      : `[SERVER TURN CONTEXT; writer=canonical_chat_runtime; kind=discovery; not a human message]\n${renderedContext}`
    return message.role === 'user' && message.content === expectedContent
  }

export const offerWorkingNoteFailureAssessment = (
    ctx: LoopWorkingNotesContext,
    signals: readonly WorkingNoteFailureSignal[],
    exactCoreMessages: readonly ChatMessage[]
  ): boolean => {
    if (ctx.sourceRuntime.sourceType !== 'chat' || ctx.workingNoteFailureAssessmentAppended ||
        !signals.length) return false
    const failedPredicates: WorkingNoteFailureAssessmentReceiptPredicate[] = []
    if (ctx.deliveredForeignContentRead) failedPredicates.push('delivered_foreign_content')
    const wireFailure = ctx.currentWirePrefixReceiptFailure()
    if (wireFailure) failedPredicates.push(wireFailure)
    if (!ctx.lastCleanMainDeliveryReceipt) failedPredicates.push('main_delivery_receipt_missing')
    const receipt = ctx.lastCleanMainDeliveryReceipt
      ? new Map(ctx.lastCleanMainDeliveryReceipt)
      : null
    if (receipt) {
      for (const message of exactCoreMessages) receipt.set(message, ctx.exactMessageBytes(message))
      if (receipt.size !== ctx.state.messages.length) {
        failedPredicates.push('message_receipt_count_mismatch')
      } else if (ctx.state.messages.some(message =>
        receipt.get(message) !== ctx.exactMessageBytes(message))) {
        failedPredicates.push('message_receipt_bytes_mismatch')
      }
    }
    const diagnostic = workingNoteFailureAssessmentDiagnostic(signals, {
      status: failedPredicates.length ? 'ineligible' : 'eligible',
      failed_predicates: failedPredicates,
    })
    if (!diagnostic) return false
    const messageCount = ctx.state.messages.length
    pushDiagnosticMessage(ctx.state, JSON.stringify(diagnostic))
    if (ctx.state.messages.length !== messageCount + 1) return false
    ctx.workingNoteFailureAssessmentAppended = true
    const diagnosticMessage = ctx.state.messages[ctx.state.messages.length - 1]
    if (failedPredicates.length || !receipt) {
      console.info('[Canonical working-note assessment]', {
        event: 'working_note_failure_assessment_receipt_refused',
        run_id: ctx.state.run.id,
        failed_predicates: failedPredicates,
      })
      return false
    }
    receipt.set(diagnosticMessage, ctx.exactMessageBytes(diagnosticMessage))
    ctx.workingNoteFailureAssessmentOffered = true
    ctx.workingNoteFailureAssessmentReceipt = receipt
    return true
  }
