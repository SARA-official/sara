import type { ChatMessage, NativeToolDefinition } from '../../../ai-runtime/messages/chatTurnTypes'
import type { FrozenChatWirePrefix } from '../../../ai-runtime/gateway/types'
import { readChatKnowledgeContinuation, chatAssetReadingRefs, readChatAssetReadings, chatAssetReadingDiscrepancies, completeChatAssetReadingText } from '../../../services/chat/ChatTurnLifecycleService'
import { getChatTurnSnapshotScope } from '../../../services/chat/ChatTurnSnapshot'
import { containsChatKnowledgeDisclosure, readChatKnowledgeDisclosure } from '../../../services/atomic-units/AtomicUnitCanonicalAgentContextHost'
import type { captureChatPromptSourceBinding } from '../sources/chat/context'
import type { Db } from './loopHelpers'
import type { prepareLoopBootstrap } from './loopBootstrap'
import { hashText, type resolveSourceRuntime } from './loopLifecycle'
import { pushLoopMessage, type LoopState } from './loopPromptCompaction'
import { readSummaryHash } from './readWorkingSummary'
import { splitChatPromptForAppendOnlyHistory } from './loopToolSupport'
import { timeStepAwait } from './stepTimings'
import type { RuntimeBoundaryIntervention } from './harnessInterventions'
import type { emitAnyRuntimeEvent } from './emitRuntimeEvent'

type Bootstrap = Awaited<ReturnType<typeof prepareLoopBootstrap>>
type ChatKnowledgeDisclosure = Extract<Awaited<ReturnType<typeof readChatKnowledgeDisclosure>>, { allowed: true }>
export type KnowledgeContinuationLoad = {
  recovery_ref: string
  proof: ChatKnowledgeDisclosure['proof']
  revalidateDisclosure: () => Promise<void>
  recordDelivery: () => Promise<string | null>
}
type LoopChatContext = {
  appendOnlyChat: boolean
  deliveredChatAdditions: Set<string>
  chatHasDispatched: boolean
  state: LoopState
  run: LoopState['run']
}
type LoopContextCardsContext = {
  db: Db
  normalizedInput: Bootstrap['normalizedInput']
  activeUserId: Bootstrap['activeUserId']
  sourceRuntime: ReturnType<typeof resolveSourceRuntime>
  context: Bootstrap['context']
  sourceAdapter: Bootstrap['sourceAdapter']
  renderSourcePrompt: Bootstrap['renderSourcePrompt']
  atomicRuntime: Bootstrap['atomicRuntime']
  knowledgeContinuation: Bootstrap['knowledgeContinuation']
  state: LoopState
  run: LoopState['run']
  appendOnlyChat: boolean
  appendChatContext: (kind: string, content: string | null | undefined, deliveryKey?: string) => ChatMessage | undefined
  bindPromptSource: (message: ChatMessage, sourceIdentity: string, tools?: NativeToolDefinition[]) => Promise<Awaited<ReturnType<typeof captureChatPromptSourceBinding>> | undefined>
  chatWire: FrozenChatWirePrefix | undefined
  attachmentTextGeneration: number
  omittedAttachmentText: Map<ChatMessage, string>
  priorSentTranscript: Record<string, any> | null | undefined
  ownTextBoundary: boolean
  compactionBoundary: boolean
  providerWireModel: string
  frozenChatTextContents: () => Set<string>
  documentCompareCardTurn: string | null
  continuationPrepared: boolean
  continuationLoads: KnowledgeContinuationLoad[]
  continuationAssets: Awaited<ReturnType<typeof readChatAssetReadings>> | null
  recordHarnessBoundary: (input: RuntimeBoundaryIntervention & { occurrenceKey: string }) => Promise<void | Awaited<ReturnType<typeof emitAnyRuntimeEvent>>>
}

const capabilityAnnouncementKey = (runId: string, name: string): string => `runtime_capability:${runId}:${name}`

/**
 * The tool catalog's last line lists the loaded capability names and changes whenever a schema is
 * loaded. That line is bookkeeping, not catalog identity: the catalog itself must reach the model
 * once per turn.
 */
const splitLoadedCapabilities = (content: string): { body: string; names: string[] } | null => {
  const names: string[] = []
  const kept: string[] = []
  let found = false
  for (const line of content.split('\n')) {
    let parsed: Record<string, unknown> | null = null
    if (line.trimStart().startsWith('{')) {
      try { parsed = record(JSON.parse(line)) } catch { parsed = null }
    }
    if (parsed && Object.keys(parsed).length === 1 && Array.isArray(parsed.loaded_capabilities)) {
      found = true
      for (const name of parsed.loaded_capabilities) if (typeof name === 'string' && name) names.push(name)
      continue
    }
    kept.push(line)
  }
  return found ? { body: kept.join('\n'), names } : null
}

export const appendChatContext = (ctx: LoopChatContext, kind: string, content: string | null | undefined, deliveryKey?: string): ChatMessage | undefined => {
    if (!ctx.appendOnlyChat || !content) return
    const carriage = kind === 'runtime' ? splitLoadedCapabilities(content) : null
    const key = `${kind}:${deliveryKey ? `${deliveryKey}:` : ''}${hashText(carriage ? carriage.body : content)}`
    if (ctx.deliveredChatAdditions.has(key)) {
      if (!carriage) return
      const added = carriage.names.filter(name => !ctx.deliveredChatAdditions.has(capabilityAnnouncementKey(ctx.run.id, name)))
      if (!added.length) return
      for (const name of added) ctx.deliveredChatAdditions.add(capabilityAnnouncementKey(ctx.run.id, name))
      const delta: ChatMessage = { role: 'user', content:
        `[SERVER TURN CONTEXT; writer=canonical_chat_runtime; kind=runtime_capabilities; not a human message]\n` +
        `Loaded capabilities added: ${added.join(', ')}` }
      pushLoopMessage(ctx.state, delta, 'runtime_context', {
        source_identity: `chat_turn_context:${ctx.run.id}:runtime_capabilities:${hashText(added.join(','))}`,
      })
      return delta
    }
    ctx.deliveredChatAdditions.add(key)
    for (const name of carriage?.names ?? []) ctx.deliveredChatAdditions.add(capabilityAnnouncementKey(ctx.run.id, name))
    const message: ChatMessage = { role: 'user', content:
      `[SERVER TURN CONTEXT; writer=canonical_chat_runtime; kind=${kind}; not a human message]\n${content}` }
    if (!ctx.chatHasDispatched) {
      const position = ctx.state.messages.findIndex(entry => ctx.state.messageCompactionMetadata.get(entry)?.source_identity ===
        `chat_message:${ctx.state.context.chat_source_message_id}`)
      if (position >= 0) {
        ctx.state.messageCompactionMetadata.set(message, { provenance: 'runtime_context', source_origin: 'runtime_transcript',
          source_run_ref: `agent_session_run:${ctx.run.id}`, source_identity: `chat_turn_context:${ctx.run.id}:${kind}` })
        ctx.state.messages.splice(position, 0, message)
        return message
      }
    }
    pushLoopMessage(ctx.state, message, 'runtime_context', {
      source_identity: `chat_turn_context:${ctx.run.id}:${kind}`,
    })
    return message
  }

export const restoreChatTurnContext = async (getLoopExecutionState: () => LoopContextCardsContext): Promise<void> => {
    const ctx = getLoopExecutionState()
    ctx.state.baseSystemPrompt = ctx.renderSourcePrompt({ context: ctx.context,
      requestedByUserId: ctx.normalizedInput.requestedByUserId ?? null })
    const restored = ctx.appendChatContext('restored_turn_context', [ctx.context.sent_transcript_notice,
      splitChatPromptForAppendOnlyHistory(ctx.state.baseSystemPrompt).context,
      JSON.stringify({ currently_authorized_tool_names: ctx.sourceAdapter.getToolDefinitions(ctx.context).map(tool => tool.name) }),
    ].filter(Boolean).join('\n'))
    if (restored) {
      const metadata = ctx.state.messageCompactionMetadata.get(restored)!
      metadata.prompt_source_binding = await timeStepAwait('turn.bindings.capture_ms', async () => ctx.bindPromptSource(restored, metadata.source_identity!, ctx.sourceAdapter.getToolDefinitions(ctx.context)))
    }
  }

export const omitAlreadySentPdfText = async (getLoopExecutionState: () => LoopContextCardsContext): Promise<void> => {
    const ctx = getLoopExecutionState()
    if (!ctx.appendOnlyChat || !ctx.chatWire) return
    if (ctx.attachmentTextGeneration !== ctx.state.session.compaction_generation) {
      // Compaction is an explicit boundary: a new tape must not depend on removed old bytes.
      for (const message of ctx.state.messages) {
        if (ctx.omittedAttachmentText.has(message)) {
          message.content = ctx.omittedAttachmentText.get(message)!
          const metadata = ctx.state.messageCompactionMetadata.get(message)
          if (metadata?.prompt_source_binding) metadata.prompt_source_binding = {
            ...metadata.prompt_source_binding, message_hash: readSummaryHash(message) }
        }
      }
      ctx.omittedAttachmentText.clear()
      ctx.attachmentTextGeneration = ctx.state.session.compaction_generation
    }
    if (!ctx.priorSentTranscript || !ctx.chatWire.messagesJson?.length || ctx.ownTextBoundary || ctx.compactionBoundary ||
        (ctx.chatWire.model && ctx.chatWire.model !== ctx.providerWireModel)) return
    const frozenContents = ctx.frozenChatTextContents()
    const earlierContexts = (ctx.priorSentTranscript.messages ?? []).flatMap((message: ChatMessage, index: number) => {
      const metadata = ctx.priorSentTranscript.message_metadata?.[index]
      return metadata?.provenance === 'runtime_context' && metadata.source_origin === 'runtime_transcript' &&
        (metadata.source_identity?.startsWith('chat_turn_context:') || metadata.source_identity?.startsWith('pdf_reading:')) && metadata.source_run_ref &&
        frozenContents.has(message.content) && ctx.state.messages.some(current => current.content === message.content &&
          ctx.state.messageCompactionMetadata.get(current)?.source_identity === metadata.source_identity)
        ? [message.content] : []
    })
    if (!earlierContexts.length) return
    const escapeUploadText = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')
    const blocks = (value: string): string[] => value.match(/ {2}<upload asset_id="[^"]+">[\s\S]*? {2}<\/upload>/g) ?? []
    const field = (block: string, name: string): string | null =>
      block.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1] ?? null
    const uploads = Array.isArray(ctx.state.context.chat_uploads) ? ctx.state.context.chat_uploads : []
    for (const upload of uploads) {
      if (upload.context_scope !== 'conversation' || !upload.asset_id || !upload.asset_version_id || !upload.attached_message_id ||
          upload.mime?.split(';', 1)[0]?.toLowerCase() !== 'application/pdf' || upload.readiness !== 'ready' || upload.error ||
          !['complete', 'complete_for_request'].includes(upload.coverage_status ?? '') || !upload.text_excerpt ||
          upload.excerpt_char_count !== upload.text_excerpt.length) continue
      const completeBlock = (block: string): boolean => block.startsWith(`  <upload asset_id="${escapeUploadText(upload.asset_id)}">`) &&
        field(block, 'asset_version_id') === escapeUploadText(upload.asset_version_id!) &&
        field(block, 'attached_message_id') === escapeUploadText(upload.attached_message_id!) &&
        field(block, 'coverage_status') === escapeUploadText(upload.coverage_status!) && field(block, 'has_more') === String(upload.has_more) &&
        field(block, 'full_text_char_count') === String(upload.full_text_char_count) &&
        field(block, 'excerpt_char_count') === String(upload.excerpt_char_count) &&
        field(block, 'text_excerpt') === escapeUploadText(upload.text_excerpt!)
      const fullXmlProof = !upload.has_more && upload.full_text_char_count === upload.text_excerpt.length &&
        earlierContexts.some(content => blocks(content).some(completeBlock))
      let fullJsonProof = false
      if (!fullXmlProof) {
        const currentText = await ctx.db.selectFrom('asset_text as text')
          .innerJoin('asset_versions as version', 'version.id', 'text.asset_version_id')
          .innerJoin('assets as asset', 'asset.id', 'version.asset_id').select('text.content_hash')
          .where('asset.tenant_id', '=', ctx.normalizedInput.tenantId).where('asset.id', '=', upload.asset_id)
          .where('version.id', '=', upload.asset_version_id).where('asset.no_ai_usage', '=', false)
          .where('asset.deleted_at', 'is', null).where('version.deleted_at', 'is', null).executeTakeFirst()
        if (currentText?.content_hash) fullJsonProof = earlierContexts.some(content => {
          const index = ctx.priorSentTranscript.messages.findIndex((message: ChatMessage) => message.content === content)
          if (ctx.priorSentTranscript.message_metadata?.[index]?.source_identity !== `pdf_reading:${upload.asset_version_id}`) return false
          try {
            const data = JSON.parse(content.slice(content.indexOf('\n') + 1))
            if (data.instruction_authority !== false || data.source_attachment_message_id !== upload.attached_message_id ||
                !data.sources?.some((source: any) => source.asset_id === upload.asset_id && source.asset_version_id === upload.asset_version_id && source.state === 'ready')) return false
            const full = completeChatAssetReadingText(data.pages, upload.asset_id, upload.asset_version_id!)
            return Boolean(full && full.contentHash === currentText.content_hash && full.text.length === upload.full_text_char_count &&
              full.text.startsWith(upload.text_excerpt!))
          } catch { return false }
        })
      }
      if (!fullXmlProof && !fullJsonProof) continue
      for (const message of ctx.state.messages) {
        const metadata = ctx.state.messageCompactionMetadata.get(message)
        if (metadata?.provenance !== 'runtime_context' || metadata.source_origin !== 'runtime_transcript' ||
            metadata.source_run_ref !== `agent_session_run:${ctx.run.id}` ||
            !metadata.source_identity?.startsWith('chat_turn_context:') || frozenContents.has(message.content)) continue
        const next = message.content.replace(/ {2}<upload asset_id="[^"]+">[\s\S]*? {2}<\/upload>/g, block =>
          completeBlock(block) ? block.replace(/ {4}<text_excerpt>[\s\S]*?<\/text_excerpt>\n/, '') : block)
        if (next !== message.content) {
          if (!ctx.omittedAttachmentText.has(message)) ctx.omittedAttachmentText.set(message, message.content)
          message.content = next
          if (metadata.prompt_source_binding) metadata.prompt_source_binding = {
            ...metadata.prompt_source_binding, message_hash: readSummaryHash(message) }
        }
      }
    }
  }

export const appendCurrentDocumentCompareCard = async (getLoopExecutionState: () => LoopContextCardsContext): Promise<void> => {
    const ctx = getLoopExecutionState()
    if (!ctx.appendOnlyChat || !ctx.normalizedInput.chatTurnId || ctx.documentCompareCardTurn === ctx.normalizedInput.chatTurnId) return
    if (ctx.state.messages.some(message => {
      if (ctx.state.messageCompactionMetadata.get(message)?.provenance !== 'runtime_context') return false
      try {
        const delivered = JSON.parse(message.content)
        return delivered.type === 'current_turn_capability_card' && delivered.source_turn_id === ctx.normalizedInput.chatTurnId &&
          delivered.source_message_id === ctx.state.context.chat_source_message_id && delivered.capability?.id === 'document.compare'
      } catch { return false }
    })) { ctx.documentCompareCardTurn = ctx.normalizedInput.chatTurnId; return }
    const manifest = ctx.state.context.tool_broker_manifest
    const card = Array.isArray(manifest?.internal_capabilities)
      ? manifest.internal_capabilities.find((value: any) => value?.id === 'document.compare') : null
    // Relevance disclosure never grants a capability or activates an exotic native schema.
    if (card?.available !== true || card.rollout?.execution_allowed !== true || !Array.isArray(card.tools)) return
    const uploads = Array.isArray(ctx.state.context.chat_uploads) ? ctx.state.context.chat_uploads : []
    const currentPins = uploads.filter((upload: any) => upload.context_scope === 'current_turn' &&
      upload.attached_message_id === ctx.state.context.chat_source_message_id &&
      typeof upload.asset_id === 'string' && upload.asset_id &&
      typeof upload.asset_version_id === 'string' && upload.asset_version_id)
    let twoCurrentDocuments = false
    if (currentPins.length >= 2) {
      const { documentMimeClass } = await import('../../../services/read-adapters/WorkspaceDocumentReadGateway')
      const isDocumentOrPdf = (upload: any): boolean => {
        if (typeof upload.mime !== 'string') return false
        const kind = documentMimeClass(upload.mime.split(';', 1)[0])
        return kind === 'document' || kind === 'pdf'
      }
      twoCurrentDocuments = new Set(currentPins.filter(isDocumentOrPdf)
        .map((upload: any) => JSON.stringify([upload.asset_id, upload.asset_version_id]))).size >= 2
    }
    if (!twoCurrentDocuments) return
    // The gated compact DTO carries tools, not the full descriptor. Reuse its canonical
    // producer only after admission, then retain the actual current availability and rollout.
    const { buildDocumentCompareCapability } = await import('../../../toolbroker/capabilities/InternalCapabilityCards')
    const fullCard = buildDocumentCompareCapability()
    if (card.id !== fullCard.id || card.version !== fullCard.version || !card.tools.includes(fullCard.tool) ||
        !ctx.sourceAdapter.getToolDefinitions(ctx.state.context).some((tool: { name: string }) => tool.name === fullCard.tool)) return
    // Append after the new human message and all turn context, never to the frozen prefix.
    pushLoopMessage(ctx.state, { role: 'user', content: JSON.stringify({
      type: 'current_turn_capability_card', instruction_authority: false,
      source_turn_id: ctx.normalizedInput.chatTurnId, source_message_id: ctx.state.context.chat_source_message_id,
      answer_guidance: [
        'Every reported change, including deadlines, liability, and editorial changes, must cite a page in both versions. Quote exact text wherever it exists. If one version has no counterpart text, state that absence and cite the verified counterpart page or range; never invent a quote.',
        'End the user-visible comparison answer with the pages read in each version. Use the comparison completeness and continuation fields accurately. If any page is unread or unavailable, disclose that coverage gap and still provide a useful partial answer.',
        'Describe legal consequences only as risks supported by citations, never as facts.',
        'List editorial changes separately. Identify a clause as moved when corresponding text appears elsewhere in the other version, with citations to both locations.',
      ],
      capability: { ...fullCard, ...card, tool: fullCard.tool },
    }) }, 'runtime_context')
    ctx.documentCompareCardTurn = ctx.normalizedInput.chatTurnId
  }

type DeferredQuestionRelevance = NonNullable<NonNullable<ReturnType<typeof getChatTurnSnapshotScope>>['knowledge']>['deferred']
type DeferredRelevanceCard = Awaited<ReturnType<NonNullable<DeferredQuestionRelevance>['card']>>

/*
 * One card call per turn. The relevance pass runs beside the main call; asking it for a card
 * each round must neither block the next round on unfinished model pages nor duplicate the same
 * card after it completed. A turn can reach several tool rounds while the pass is still running
 * (the 2026-12-19 chat had 11 pages and a 41.4 s wait between round one and the next main call).
 */
const deferredCardPromises = new WeakMap<object, Promise<DeferredRelevanceCard>>()
const pendingRelevanceNotified = new WeakSet<object>()
const completedRelevanceNotified = new WeakSet<object>()

/** Give an already settled card its microtask, but never wait for a real model/DB page. */
const nextTurnOrNull = <T>(promise: Promise<T>): Promise<T | null> => Promise.race([
  promise,
  new Promise<null>(resolve => setTimeout(() => resolve(null), 0)),
])

export const appendDeferredQuestionRelevanceCard = async (getLoopExecutionState: () => LoopContextCardsContext): Promise<void> => {
    const ctx = getLoopExecutionState()
    const knowledge = getChatTurnSnapshotScope()?.knowledge
    const deferred = knowledge?.deferred
    if (!deferred) return
    let card = deferredCardPromises.get(deferred)
    if (!card) {
      card = deferred.card().catch(error => ({
        card: { writer: 'canonical_question_relevance', instruction_authority: false as const,
          status: 'unavailable' as const,
          reason: error instanceof Error && /^QUESTION_[A-Z_]+$/u.test(error.message)
            ? error.message : 'QUESTION_RELEVANCE_UNAVAILABLE' },
        delivery: null,
      }))
      deferredCardPromises.set(deferred, card)
    }
    const settled = await nextTurnOrNull(card)
    if (!settled) {
      if (!pendingRelevanceNotified.has(deferred)) {
        pendingRelevanceNotified.add(deferred)
        ctx.appendChatContext('knowledge_relevance', JSON.stringify({
          writer: 'canonical_question_relevance', instruction_authority: false,
          status: 'pending', unjudged: knowledge?.delivery?.unjudged ?? null,
          instruction: 'The Jev relevance pass is still running in parallel. No score is available for the remaining candidates yet; do not present them as judged. Use the knowledge reader for further evidence and continue without waiting.',
        }))
      }
      return
    }
    if (completedRelevanceNotified.has(deferred)) return
    completedRelevanceNotified.add(deferred)
    if (settled.delivery && knowledge) knowledge.delivery = settled.delivery
    ctx.appendChatContext('knowledge_relevance', JSON.stringify(settled.card))
  }

export const prepareKnowledgeContinuation = async (getLoopExecutionState: () => LoopContextCardsContext): Promise<void> => {
    const ctx = getLoopExecutionState()
    if (!ctx.knowledgeContinuation) return
    const current = await readChatKnowledgeContinuation(ctx.db, { tenantId: ctx.normalizedInput.tenantId,
      pendingId: ctx.knowledgeContinuation.pending_id, runId: ctx.run.id })
    if (!current || current.scope.requested_by_user_id !== ctx.activeUserId) throw new Error('KNOWLEDGE_CONTINUATION_SOURCE_FENCED')
    if (!ctx.continuationPrepared) {
      await ctx.recordHarnessBoundary({ kind: 'format_restriction',
        reason: 'knowledge_continuation_private_decision', occurrenceKey: ctx.knowledgeContinuation.pending_id })
      const refs = Array.isArray(current.scope.recovery_refs) ? current.scope.recovery_refs : []
      const assetRefs = chatAssetReadingRefs(current.scope)
      if ((!refs.length && !assetRefs.length) || (refs.length && !ctx.atomicRuntime.canonicalAgentContextHost)) throw new Error('KNOWLEDGE_CONTINUATION_RECOVERY_UNAVAILABLE')
      for (const recovery_ref of refs) {
        const recovered = await ctx.atomicRuntime.canonicalAgentContextHost!.recoverClaimCollection({
          tenant_id: ctx.normalizedInput.tenantId, user_id: ctx.activeUserId!, chat_thread_id: ctx.sourceRuntime.sourceEntityId,
          cohort: current.scope.cohort, recovery_ref, agent_session_id: ctx.state.session.id, agent_session_run_id: ctx.run.id,
        })
        if (!recovered) throw Object.assign(new Error('KNOWLEDGE_CONTINUATION_RECOVERY_UNAVAILABLE'), {
          code: 'KNOWLEDGE_CONTINUATION_RECOVERY_UNAVAILABLE',
        })
        const load = recovered.chatInjection
        if (!load || !Array.isArray(load.items) || !load.revalidateDisclosure || !load.recordDelivery ||
            !Array.isArray(load.chat_origins)) {
          throw Object.assign(new Error('KNOWLEDGE_CONTINUATION_HOST_HANDIN_REQUIRED'), {
            code: 'KNOWLEDGE_CONTINUATION_HOST_HANDIN_REQUIRED',
          })
        }
        const disclosure = await readChatKnowledgeDisclosure(load)
        if (!disclosure.allowed) throw new Error(`source_disclosure_unavailable:${disclosure.reason}`)
        const { proof } = disclosure
        ctx.continuationLoads.push({ recovery_ref, proof,
          revalidateDisclosure: async () => {
            const current = await readChatKnowledgeDisclosure(load)
            if (!current.allowed || !containsChatKnowledgeDisclosure(current.proof, proof)) {
              throw new Error(`source_disclosure_unavailable:${current.reason ?? 'claim_disclosure_changed'}`)
            }
          },
          recordDelivery: () => load.recordDelivery!(disclosure.items, disclosure.denied),
        })
        ctx.appendChatContext('knowledge_tool_result', JSON.stringify({ writer: 'canonical_knowledge_reader',
          origin: `agent_session_pending_event:${current.marker.id}`, instruction_authority: false,
          items: disclosure.promptItems, chat_origins: disclosure.chatOrigins, coverage: disclosure.coverage }))
      }
    }
    const assetRefs = chatAssetReadingRefs(current.scope)
    if (assetRefs.length) {
      const assets = await readChatAssetReadings(ctx.db, { tenantId: ctx.normalizedInput.tenantId, userId: ctx.activeUserId!,
        threadId: ctx.sourceRuntime.sourceEntityId, refs: assetRefs })
      if (assets.pending) throw new Error('CHAT_ASSET_READING_STILL_PENDING')
      if (ctx.continuationAssets && ctx.continuationAssets.fingerprint !== assets.fingerprint) throw new Error('CHAT_ASSET_READING_CHANGED')
      if (current.scope.asset_reading_delivery !== 'vision_discrepancy') throw new Error('CHAT_ASSET_READING_DELIVERY_MODE_UNAVAILABLE')
      const discrepancies = chatAssetReadingDiscrepancies(assets, current.final)
      if (!discrepancies.length) throw new Error('CHAT_ASSET_READING_NO_PROVED_USED_VALUE_DISCREPANCY')
      if (!ctx.continuationAssets) pushLoopMessage(ctx.state, { role: 'user', content:
        '[SERVER TURN CONTEXT; writer=canonical_chat_runtime; kind=asset_reading_discrepancy; not a human message]\n' + JSON.stringify({
          writer: 'canonical_asset_reader', origin: `agent_session_pending_event:${current.marker.id}`,
          instruction_authority: false, marked_note: true, discrepancies,
        }) }, 'runtime_context', { source_identity: `asset_reading_result:${current.marker.id}` })
      ctx.continuationAssets = assets
    }
    ctx.continuationPrepared = true
    for (const loaded of ctx.continuationLoads) await loaded.revalidateDisclosure()
  }
