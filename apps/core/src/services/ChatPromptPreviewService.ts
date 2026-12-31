import * as agentSessionRepository from '../db/repositories/agentSession'
import { sql } from 'kysely'
import { readChatAnsweredBy } from '@sara/contracts'
import { getDatabase } from '../config/database'
import { getAiEmployeeChatRuntimeLimits } from '../config/chatRuntimeLimits'
import { serializeCanonicalProviderRequest } from '../ai-runtime/gateway/ProviderClientDispatcher'
import type { FrozenChatWireMessage, FrozenChatWirePrefix, ProviderRequest } from '../ai-runtime/gateway/types'
import { answeringPromptVersion } from '../ai-runtime/traces/AICallTraceService'
import { parseChatModelSelection, resolveWireModelAlias } from '../ai-runtime/capabilities/modelRegistry'
import { createOwnerTextExpectation } from '../ai-runtime/traces/ownerTextProvenance'
import { resolveRunSettings } from '../ai-employees/canonical/sources/shared/runSettings'
import { isCurrentServerEnvelopeProjection } from '../ai-employees/canonical/runtime/serverEnvelopeNeutralization'
import { redactSensitiveForPersistence, redactSensitiveText } from './logging/SensitiveLogRedaction'
import { BLOCK_CATALOG, classifyContextBlocks } from '../ai-runtime/context-overview/contextBlocks'
import type { ContextBlockFormat } from '../ai-runtime/context-overview/contextBlocks'

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const text = (value: unknown): string | null => typeof value === 'string' ? value : null
const bytes = (value: string) => Buffer.byteLength(value, 'utf8')
/** Preserve exact physical fragments unless the existing credential policy changes a value. */
function safeRecordedJson(raw: string): string {
  const value: unknown = JSON.parse(raw)
  const safe = redactSensitiveForPersistence(value)
  const masked = JSON.stringify(safe)
  if (typeof masked !== 'string') throw new TypeError('Prompt redaction did not produce JSON')
  return masked === JSON.stringify(value) ? raw : masked
}

interface ClassifiedBlockFields {
  block: string
  source: string
  trigger: string
  format: ContextBlockFormat
  stable: boolean
}

/** Register fields for one classified block name; unknown names stay unnamed but are shown. */
function classifiedFields(block: string): ClassifiedBlockFields {
  const definition = BLOCK_CATALOG[block]
  return { block, source: definition?.source ?? '', trigger: definition?.trigger ?? '',
    format: definition?.format ?? 'text', stable: definition?.stable ?? false }
}

export interface ChatPromptView {
  request_json: string
  prompt_version: string
  byte_count: number
  message_count: number
  tool_count: number
  owner: Array<{ version: number; included_md5: string; included_bytes: number; active: boolean | null }>
  blocks: Array<{ position: number; kind: 'system' | 'developer' | 'history' | 'turn_context' | 'tools'; bytes: number; placeholder: boolean; content: string | null } & ClassifiedBlockFields>
  limits: Record<string, string | number | boolean | null>
  tools: Array<{ name: string; description: string }>
  withheld_tools: Array<{ name: string; reason: string }>
}

export class ChatPromptPreviewError extends Error {
  constructor(readonly status: number, readonly reason: string) { super(reason) }
}

/** Restore captured fragments through the SAME boundary as dispatch. No prompt or tool builder. */
export function projectFrozenChatPrompt(input: {
  metadata: Record<string, unknown>; provider: string; messageCount: number; expectedPromptVersion: string
  owners?: ChatPromptView['owner']; withheld?: ChatPromptView['withheld_tools']
}): { preview: ChatPromptView; last_request: ChatPromptView } {
  const m = input.metadata
  if (typeof m.tools_json !== 'string' || typeof m.model !== 'string' || typeof m.protocol !== 'string' ||
      !Array.isArray(m.messages_json) || !Number.isSafeInteger(input.messageCount) || input.messageCount < 1 ||
      input.messageCount > m.messages_json.length) throw new ChatPromptPreviewError(409, 'wire_unavailable')
  const messagesJson = (m.messages_json as FrozenChatWireMessage[]).slice(0, input.messageCount)
  // An image hole is not permission to load an asset. Never invent bytes or bypass asset access.
  if (messagesJson.some(message => !Array.isArray(message.images) || message.images.length > 0 ||
      !Array.isArray(message.segments) || message.segments.length !== 1)) {
    throw new ChatPromptPreviewError(409, 'image_carrier_unavailable')
  }
  const messages = messagesJson.map(message => JSON.parse(message.segments[0]!) as Record<string, unknown>)
  const tools = JSON.parse(m.tools_json) as unknown[]
  if (!Array.isArray(tools)) throw new ChatPromptPreviewError(409, 'wire_unavailable')
  const protocol = m.protocol as ProviderRequest['protocol']
  const request: Record<string, unknown> = { model: m.model,
    [protocol === 'openai_responses' ? 'input' : 'messages']: messages, tools }
  const systemJson = text(m.system_json) ?? undefined
  if (systemJson !== undefined) request[protocol === 'openai_responses' ? 'instructions' : 'system'] = JSON.parse(systemJson)
  const wire = { messagesJson, toolsJson: m.tools_json, systemJson, model: m.model, protocol, images: [] }
  const serialized = serializeCanonicalProviderRequest({ providerRequest: {
    provider: input.provider as ProviderRequest['provider'], protocol, request,
  }, model: m.model, wire })
  // This existing hash reader reads only the frozen value fields, never persistence callbacks.
  const promptVersion = answeringPromptVersion({ request, protocol, chatWire: wire as FrozenChatWirePrefix })
  if (promptVersion !== input.expectedPromptVersion) throw new ChatPromptPreviewError(409, 'wire_version_mismatch')
  type BaseBlock = Omit<ChatPromptView['blocks'][number], keyof ClassifiedBlockFields>
  const baseBlocks: BaseBlock[] = []
  const projected = object(m.model_projection).messages
  const logical = Array.isArray(projected) && isCurrentServerEnvelopeProjection(projected) ? projected : []
  const logicalOffset = m.messages_json.length - logical.length
  const messageKinds = new Map<number, 'history' | 'turn_context'>()
  if (serialized.systemJson !== undefined) baseBlocks.push({ position: baseBlocks.length, kind: 'system',
    bytes: bytes(serialized.systemJson), placeholder: false, content: safeRecordedJson(serialized.systemJson) })
  for (const [index, raw] of (serialized.rawMessages ?? []).entries()) {
    const role = messages[index]?.role
    const fixed = role === 'system' || role === 'developer'
    const source = logicalOffset >= 0 ? object(logical[index - logicalOffset]) : {}
    const provenance = object(source.__sara_server_envelope_view).provenance
    const kind = source.role === role && source.content === messages[index]?.content &&
      (provenance === 'runtime_context' || provenance === 'runtime_instruction') ? 'turn_context' : 'history'
    messageKinds.set(index, kind)
    baseBlocks.push({ position: baseBlocks.length, kind: role === 'system' ? 'system' : role === 'developer' ? 'developer' : kind,
      bytes: bytes(raw), placeholder: !fixed, content: safeRecordedJson(raw) })
  }
  baseBlocks.push({ position: baseBlocks.length, kind: 'tools', bytes: bytes(m.tools_json),
    placeholder: false, content: safeRecordedJson(m.tools_json) })
  // Same classifier as the per-attempt block list: names, sources, triggers, formats and cache stability.
  const classification = classifyContextBlocks(serialized.systemJson, serialized.requestBody)
  const systemUnit = classification.units.find(unit => unit.location === 'system')
  const toolUse = classification.blocks.find(entry => entry.block === 'Werkzeugschemas')
  const offset = serialized.systemJson !== undefined ? 1 : 0
  const blocks: ChatPromptView['blocks'] = baseBlocks.map((base, index) => {
    if (base.kind === 'tools') return { ...base, ...classifiedFields(toolUse?.block ?? 'Werkzeugschemas') }
    const unit = index === 0 && offset === 1
      ? systemUnit
      : classification.units.find(entry => entry.location === 'message' && entry.message_index === index - offset)
    const fallback = base.kind === 'system' || base.kind === 'developer' ? 'Systemprompt' : 'nicht zugeordnet'
    return { ...base, ...classifiedFields(unit?.block ?? fallback) }
  })
  const runtimeLimits = getAiEmployeeChatRuntimeLimits()
  const settings = resolveRunSettings('chat')
  const last: ChatPromptView = {
    // These are the complete persisted prompt fields. Transport knobs/credentials are not tape.
    request_json: safeRecordedJson(serialized.requestBody), prompt_version: promptVersion,
    byte_count: bytes(serialized.requestBody), message_count: messagesJson.length, tool_count: tools.length,
    owner: input.owners ?? [], blocks: blocks.map(block => ({ ...block, placeholder: false })),
    limits: { ...settings, turn_seconds: runtimeLimits.jobHardMs / 1000,
      queue_wait_seconds: runtimeLimits.queueWaitMaxMs / 1000 },
    tools: tools.map(value => { const entry = object(value), fn = object(entry.function)
      return { name: redactSensitiveText(text(fn.name) ?? text(entry.name) ?? text(entry.type) ?? ''),
        description: redactSensitiveText(text(fn.description) ?? text(entry.description) ?? '') }
    }), withheld_tools: input.withheld ?? [],
  }
  const displayMessages = messages.map((message, index) => {
    if (message.role === 'system' || message.role === 'developer') return message
    return { role: message.role, prompt_preview_placeholder: {
      kind: messageKinds.get(index) ?? 'history', position: index, bytes: bytes(serialized.rawMessages![index]!),
    } }
  })
  const display = serializeCanonicalProviderRequest({ providerRequest: {
    provider: input.provider as ProviderRequest['provider'], protocol,
    request: { ...request, [protocol === 'openai_responses' ? 'input' : 'messages']: displayMessages },
  }, model: m.model })
  return { last_request: last, preview: { ...last, request_json: safeRecordedJson(display.requestBody),
    blocks: blocks.map(block => ({ ...block, content: block.placeholder ? null : block.content })) } }
}

/** Owner-only resource scope is established before reading any wire or trace. */
export class ChatPromptPreviewService {
  constructor(private readonly db = getDatabase()) {}


  async read(scope: { tenantId: string; userId: string; runId?: string; cursor?: string }) {
    const { tenantId, userId } = scope
    const cursor = scope.cursor ? await agentSessionRepository.readOwnedPromptRunCursor(agentSessionRepository.agentSessionScope(tenantId, this.db), userId, scope.cursor) : undefined
    if (scope.cursor && !cursor) throw new ChatPromptPreviewError(404, 'run_not_found')
    const runPage = await agentSessionRepository.listOwnedPromptRunsPage(agentSessionRepository.agentSessionScope(tenantId, this.db), userId, cursor ? { startedAt: cursor.started_at, id: cursor.id } : undefined)
    const rows = runPage.rows
    const runs = rows.slice(0, 25).map(row => ({ id: row.id, thread_title: row.title ?? '', started_at: row.started_at.toISOString() }))
    const base = { runs, next_cursor: runPage.next ? runs.at(-1)!.id : null,
      selected_run_id: null as string | null, preview: null as ChatPromptView | null, last_request: null as ChatPromptView | null,
      state: 'no_recorded_wire' as 'available' | 'no_recorded_wire' | 'unavailable', reason: null as string | null }
    if (scope.cursor && !scope.runId) return base
    const runId = scope.runId ?? runs[0]?.id
    if (!runId) return base
    const run = await agentSessionRepository.readOwnedPromptRunDetail(agentSessionRepository.agentSessionScope(tenantId, this.db), userId, runId)
    if (!run) throw new ChatPromptPreviewError(404, 'run_not_found')
    base.selected_run_id = run.id
    if (!base.runs.some(row => row.id === run.id)) base.runs.unshift({ id: run.id,
      thread_title: run.thread_title ?? '', started_at: run.started_at.toISOString() })
    const answered = readChatAnsweredBy(object(run.message_params).answered_by)
    if (!answered?.prompt_id.startsWith('chat-wire-system-tools:sha256:')) return { ...base, reason: 'wire_unavailable' }
    const attempts = await this.db.selectFrom('ai_provider_attempt').select('trace_id')
      .where('tenant_id', '=', tenantId).where(eb => eb.or([
        eb('run_id', '=', run.id), eb.and([eb('run_id', 'is', null),
          eb('logical_request_id', '=', run.chat_turn_id!), eb('thread_id', '=', run.thread_id)]),
      ])).execute()
    const traceIds = [...new Set([run.id, ...attempts.flatMap(row =>
      row.trace_id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.trace_id) ? [row.trace_id] : [])])]
    const calls = await this.db.selectFrom('ai_call_trace').select(['created_at', 'request_summary', 'protocol', 'model'])
      .where('tenant_id', '=', tenantId).where('trace_id', 'in', traceIds)
      .where('provider', '=', answered.provider).where('status', '!=', 'error')
      .where(sql<boolean>`request_summary ->> 'canonical_loop_source' = 'chat'`)
      .orderBy('created_at', 'desc').orderBy('id', 'desc').execute()
    const nativeModel = (value: string) => resolveWireModelAlias(answered.provider,
      parseChatModelSelection(value)?.nativeModel ?? value)
    const trace = calls.find(call => nativeModel(call.model) === nativeModel(answered.model))
    const count = Number(object(trace?.request_summary).message_count)
    if (!trace || !Number.isSafeInteger(count) || count < 1) return { ...base, reason: 'request_extent_unavailable' }
    const blocks = await this.db.selectFrom('agent_session_context_block').select(['id', 'block_type', 'metadata', 'created_at'])
      .where('tenant_id', '=', tenantId).where('session_id', '=', run.session_id)
      .where('block_type', 'in', ['chat_frozen_wire', 'chat_frozen_wire_segment'])
      .where(sql<boolean>`metadata ->> 'thread_id' = ${run.thread_id}`)
      .where(sql<boolean>`metadata ->> 'actor_user_id' = ${userId}`)
      .orderBy('created_at', 'asc').orderBy('id').execute()
    // A segment is archived before the next physical segment begins. Use the first closing
    // boundary AFTER this call, otherwise the current append-only segment. Never a newer run's tail.
    const block = blocks.find(row => row.block_type === 'chat_frozen_wire_segment' && row.created_at >= trace.created_at)
      ?? blocks.find(row => row.block_type === 'chat_frozen_wire')
    if (!block) return { ...base, reason: 'wire_unavailable' }
    const metadata = object(block.metadata)
    if (typeof metadata.model !== 'string' || nativeModel(metadata.model) !== nativeModel(answered.model) ||
        metadata.protocol !== trace.protocol) {
      return { ...base, state: 'unavailable' as const, reason: 'wire_version_mismatch' }
    }
    const expectation = createOwnerTextExpectation({ sourceType: 'chat', ownerPrefix: text(metadata.owner_prefix) ?? '',
      expected: true, pinSource: { kind: 'recorded_wire', ref: block.id } })
    const owners: ChatPromptView['owner'] = []
    for (const owner of expectation.texts) {
      const current = await sql<{ id: string; version: number; checksum: string }>`select id, version,
        md5(substring(convert_to(content, 'UTF8') from 1 for ${owner.included_bytes}::integer)) as checksum
        from system_prompts where tenant_id = ${tenantId}::uuid and profile_id = ${owner.profile_id}::uuid and is_active = true`.execute(this.db)
      const active = current.rows.length === 1 ? current.rows[0]!.id === owner.prompt_id &&
        current.rows[0]!.version === owner.version && current.rows[0]!.checksum === owner.included_md5 : null
      owners.push({ version: owner.version, included_md5: owner.included_md5, included_bytes: owner.included_bytes, active })
    }
    const snapshot = object(run.tool_scope_snapshot_json)
    const withheld = (Array.isArray(snapshot.withheld_tools) ? snapshot.withheld_tools : []).map(value => {
      const tool = object(value); return { name: redactSensitiveText(text(tool.name) ?? ''),
        reason: redactSensitiveText(text(tool.message) ?? text(tool.reason) ?? '') }
    })
    try {
      const views = projectFrozenChatPrompt({ metadata, provider: answered.provider, messageCount: count,
        expectedPromptVersion: answered.prompt_id, owners, withheld })
      if (owners.some(owner => owner.active !== true)) return { ...base, ...views,
        preview: null, state: 'unavailable' as const, reason: 'owner_version_changed' }
      return { ...base, ...views, state: 'available' as const }
    } catch (error) {
      if (error instanceof ChatPromptPreviewError) return { ...base, state: 'unavailable' as const, reason: error.reason }
      throw error
    }
  }
}
