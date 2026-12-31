import { canonicalJson } from '../../../toolbroker/capabilities/CapabilityGraphContracts'
import type { FrozenChatWireMessage } from '../../../ai-runtime/gateway/types'
import type { ChatMemoryPassFlags } from '../../../services/chat/memory-pass/ChatMemoryPassTrigger'
import { persistChatMemoryPassWire } from './chatMemoryPassWire'
import { CHAT_WIRE_CUT_REVISION } from './chatWireCuts'
import { SERVER_ENVELOPE_POLICY_REVISION } from './serverEnvelopeNeutralization'
import { hashText } from './loopLifecycle'
import type { Db } from './loopHelpers'

type LoopChatWireContext = {
  db: Db
  chatMemoryPassFlags: ChatMemoryPassFlags | null
  normalizedInput: { tenantId: string; chatTurnId?: string | null; requestedByUserId?: string | null }
  state: { session: { compaction_generation: number } }
  run: { id: string }
  sessionBootstrap: { session: { id: string } }
  sourceRuntime: { sourceEntityId: string }
  context: { chat_source_message_id?: string | null }
  currentChatToolEncoding: string
  currentChatPolicyTools: unknown
}

export const persistPassWire = async (ctx: LoopChatWireContext, wire: Record<string, unknown>, executor: typeof ctx.db = ctx.db) => {
    if (!ctx.chatMemoryPassFlags?.enabled || !ctx.normalizedInput.chatTurnId) return
    await persistChatMemoryPassWire(executor, { generation: ctx.state.session.compaction_generation, wire,
      source: { tenantId: ctx.normalizedInput.tenantId, turnId: ctx.normalizedInput.chatTurnId, sourceRunId: ctx.run.id,
        sessionId: ctx.sessionBootstrap.session.id, threadId: ctx.sourceRuntime.sourceEntityId,
        userMessageId: ctx.context.chat_source_message_id, requestedByUserId: ctx.normalizedInput.requestedByUserId } })
  }

export const codePolicyRevisionForPrefix = (ctx: LoopChatWireContext, prefix: string): string => hashText(canonicalJson({
    policy: prefix, tool_encoding: ctx.currentChatToolEncoding, tools: ctx.currentChatPolicyTools, server_envelopes: SERVER_ENVELOPE_POLICY_REVISION, wire_cuts: CHAT_WIRE_CUT_REVISION,
  }))

export const wireSnapshot = (_ctx: LoopChatWireContext, generation: number, metadata: Record<string, any>): string => JSON.stringify([
    generation, metadata.schema, metadata.thread_id, metadata.actor_user_id,
    metadata.tools_json, metadata.system_json, metadata.system_prompt, metadata.owner_prefix,
    metadata.model, metadata.protocol, metadata.read_coverage_revision, metadata.chat_code_policy_revision,
    canonicalJson(metadata.model_projection ?? null),
    (metadata.messages_json ?? []).map((raw: FrozenChatWireMessage) => [raw.segments,
      raw.images.map(ref => [ref.asset_id, ref.asset_version_id, ref.base64_sha256])]),
  ])
