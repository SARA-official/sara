import { sql } from 'kysely'
import type { Database } from '../../../config/database'
import type { CompactCut } from './compactConversation'
import type { NoteTimeout } from './compactNote'
import type { CompactScope } from './compactedTurns'
import { createHash } from 'node:crypto'
import { fitRequestOutputToWindow } from '../../../ai-runtime/capabilities/outputLimit'
import type { NativeToolTurnInput } from '../../../ai-runtime/gateway/chatTurnGateway'
import type { ProviderRequest } from '../../../ai-runtime/gateway/types'
import type { NativeToolTurnResult } from '../../../ai-runtime/messages/chatTurnTypes'
import type { Db } from './loopHelpers'
import {
  estimateCompactionTokens, lastContextBudgetAttempt, matchContextBudgetProviderUsage, shouldCompactTranscript,
  type ContextBudgetProviderUsage, type ResolvedContextBudgetPolicy,
} from './contextBudget'

export type CompactInputCount = {
  inputTokens: number
  inputBytes: number
  source: 'adapter_estimate' | 'provider_calibrated_estimate'
  /** The share of the count that pictures take, when the request has any. */
  imageTokens?: number
  previousUsage: ContextBudgetProviderUsage | null
}

type Calibration = { usage: ContextBudgetProviderUsage; inputBytes: number; imageTokens?: number; textTokens?: number; prefix?: string; pictures?: number }

export function estimateChatImageTokens(provider: string, model: string, width: number, height: number): number | null {
  const patches = (size: number, scale = 1) =>
    Math.ceil(width * scale / size) * Math.ceil(height * scale / size)
  if (/^(?:qwen[34][.-]|qwen3-vl)/.test(model)) {
    // Model Studio defaults for Qwen3.8 and the other 32×32 model families.
    return Math.max(4, Math.min(2560, patches(32))) + 2
  }
  if (/^(?:qwen2\.5-vl|qvq)/.test(model)) return Math.max(4, Math.min(1280, patches(28))) + 2
  if (/^deepseek-(?:flash|v4(?:\.1)?-flash)/.test(model)) {
    // DeepSeek uses 14px patches downsampled 3:1, one separator per row and two delimiters.
    const legacy = model === 'deepseek-v4-flash-0731'
    const scale = Math.max(1, Math.sqrt((legacy ? 147456 : 544 ** 2) / (width * height)))
    const columns = Math.ceil(width * scale / 42)
    const rows = Math.ceil(height * scale / 42)
    if (legacy) {
      const paddedRows = rows + rows % 2
      const body = paddedRows * (columns + 1) + (paddedRows / 2 * (columns + 1) % 2) * 2 + 2
      return Math.min(384, Math.ceil((body + 1) / 4) * 4 - 1)
    }
    const unscaledTokens = rows * (columns + 1) + 2
    if (unscaledTokens <= 1024) return unscaledTokens
    const aspect = height / width
    const columnsAtBudget = Math.sqrt(1022 / aspect + 0.25) - 0.5
    const resizedColumns = Math.floor(columnsAtBudget)
    const resizedRows = Math.floor(columnsAtBudget * aspect)
    return resizedColumns && resizedRows ? resizedRows * (resizedColumns + 1) + 2 : 1024
  }
  if (provider === 'anthropic' || model.startsWith('claude-')) {
    const high = /^claude-(?:opus-4\.[7-9]|(?:opus|sonnet|haiku)-[5-9])/.test(model)
    const edge = high ? 2576 : 1568
    const maxTokens = high ? 4784 : 1568
    const scale = Math.min(1, edge / Math.max(width, height), Math.sqrt(maxTokens * 28 ** 2 / (width * height)))
    return Math.min(maxTokens, patches(28, scale))
  }
  if (/^(?:gpt-4[.o]|gpt-[56]|o[134](?:-|$))/.test(model)) {
    const patchModel = /^(?:gpt-6|gpt-5\.[2456]|gpt-5-(?:mini|nano)|gpt-4\.1-(?:mini|nano)|o4-mini)/.test(model)
    if (patchModel) {
      const recent = /^(?:gpt-6|gpt-5\.[2456])/.test(model)
      const budget = recent ? 2500 : 1536
      const multiplier = model.startsWith('gpt-4.1-mini') ? 1.62 : model.startsWith('gpt-4.1-nano') ? 2.46 :
        model.startsWith('o4-mini') ? 1.72 : model.startsWith('gpt-5-nano') ? 1.5 : 1.2
      return Math.ceil(Math.min(budget, patches(32)) * multiplier)
    }
    const [base, tile] = model.startsWith('gpt-4o-mini') ? [2833, 5667] :
      model.startsWith('gpt-4') ? [85, 170] : model.startsWith('gpt-5') ? [70, 140] : [75, 150]
    return base + tile * patches(512, Math.min(1, 2048 / Math.max(width, height), 768 / Math.min(width, height)))
  }
  if (model.startsWith('gemini-')) {
    if (Math.max(width, height) <= 384) return 258
    return 258 * patches(768)
  }
  return null
}

/** Only image blocks on the native data rail are pictures. Never count their transport encoding as text. */
function nativeInput(request: Record<string, unknown>, pictures: string[]) {
  const messages = JSON.stringify(request.messages ?? request.input ?? [], (_key, value) => {
    if (!value || typeof value !== 'object') return value
    const url = value.image_url?.url ?? value.image_url
    if (['image_url', 'input_image'].includes(value.type) && typeof url === 'string') {
      pictures.push(url.startsWith('data:') ? url.slice(url.indexOf(',') + 1) : '')
      return { type: value.type }
    }
    if (value.type === 'image' && typeof (value.source?.data ?? value.data) === 'string') {
      pictures.push(value.source?.data ?? value.data)
      return { type: value.type }
    }
    return value
  })
  const system = JSON.stringify(request.system ?? request.instructions) ?? ''
  const tools = JSON.stringify(request.tools ?? [])
  const inputBytes = Buffer.byteLength(messages) - 1 + Buffer.byteLength(system) + Buffer.byteLength(tools)
  // A larger request need not extend the last one. Check the actual prefix,
  // including the catalogue, system and images, before adjusting output.
  const bytes = Buffer.from(system + tools + messages.slice(0, -1))
  const prefix = (length: number, images: number) => {
    const hash = createHash('sha256').update(bytes.subarray(0, length))
    for (const data of pictures.slice(0, images)) hash.update('\0').update(data)
    return hash.digest('hex')
  }
  return { inputBytes, textTokens: estimateCompactionTokens(messages + system + tools), prefix }
}

/** `extendsPrevious`: the request begins with the very request the provider has counted. `share` is the share of the window
 * at which the chat is compacted. */
function counted({ inputBytes, textTokens }: ReturnType<typeof nativeInput>, imageTokens: number, previous?: Calibration | null,
  extendsPrevious = true, share = 0): CompactInputCount {
  const measured = previous?.usage.inputTokens
  if (previous && measured && extendsPrevious && inputBytes >= previous.inputBytes) {
    // The entire reported count includes cached input and all earlier pictures. Add only the change.
    const delta = previous.textTokens === undefined
      ? Math.ceil((inputBytes - previous.inputBytes) * measured / previous.inputBytes) : textTokens - previous.textTokens
    return { inputTokens: measured + delta + imageTokens - (previous.imageTokens ?? 0), inputBytes,
      source: 'provider_calibrated_estimate', previousUsage: previous.usage }
  }
  // Another request of the same chat, as every new turn is whose predecessor showed more of itself than its history
  // keeps: the report still says what this chat's text counts. What the request adds is never taken below its estimate.
  // Other text can weigh more than the reported one. A rate never below the trigger's share still compacts before the
  // plain estimate, which is not below the real count, reaches the window.
  if (previous && measured && previous.textTokens) {
    const rate = Math.max(Math.min(1, share), (measured - (previous.imageTokens ?? 0)) / previous.textTokens)
    const added = textTokens - previous.textTokens
    const text = added < 0 ? Math.ceil(textTokens * rate) : Math.ceil(rate * previous.textTokens) + Math.ceil(added * Math.max(1, rate))
    return { inputTokens: text + imageTokens, inputBytes, source: 'provider_calibrated_estimate', previousUsage: previous.usage }
  }
  return { inputTokens: textTokens + imageTokens, inputBytes, source: 'adapter_estimate', previousUsage: null }
}

export function countCompactInput(request: Record<string, unknown>, previous?: Calibration | null, share = 0): CompactInputCount {
  return counted(nativeInput(request, []), 0, previous, true, share)
}

// Bound models live for one turn. Repeated images keep their token charge but no pixels or bytes.
const pictureCosts = new WeakMap<object, Map<string, number>>()
async function inspect(owner: object, native: Readonly<ProviderRequest>, previous: Calibration | null, policy: ResolvedContextBudgetPolicy, compacted: boolean) {
  const pictures: string[] = []
  const text = nativeInput(native.request, pictures)
  let imageTokens = 0
  if (pictures.length) {
    const { default: sharp } = await import('sharp')
    let costs = pictureCosts.get(owner)
    if (!costs) pictureCosts.set(owner, costs = new Map())
    for (const data of pictures) {
      const key = createHash('sha256').update(data).digest('hex')
      if (costs.has(key)) { imageTokens += costs.get(key)!; continue }
      const size = data && await sharp(Buffer.from(data, 'base64')).metadata().catch(() => undefined)
      const cost = size && size.width && size.height
        ? estimateChatImageTokens(native.provider, String(native.request.model).split('/').at(-1)!, size.width, size.height) ?? 0 : 0
      costs.set(key, cost)
      imageTokens += cost
    }
  }
  if (native.sanitized_request_summary) Object.assign(native.sanitized_request_summary, {
    compact_prefix: text.prefix(text.inputBytes, pictures.length), compact_pictures: pictures.length,
    compact_text_bytes: text.inputBytes, compact_text_tokens: text.textTokens, compact_image_tokens: imageTokens,
  })
  const verified = previous?.prefix && previous.pictures !== undefined && previous.pictures <= pictures.length &&
    previous.inputBytes <= text.inputBytes && previous.prefix === text.prefix(previous.inputBytes, previous.pictures)
  const count = counted(text, imageTokens, previous, !previous?.prefix || !!verified, policy.compressionTriggerRatio)
  if (compacted && verified && count.source === 'provider_calibrated_estimate')
    fitRequestOutputToWindow(native.request, policy.contextWindowTokens, count.inputTokens)
  return imageTokens ? { ...count, imageTokens } : count
}

function usageQuery(db: Db, context: NonNullable<NativeToolTurnInput['runtimeContext']>, selectedModel: string) {
  return lastContextBudgetAttempt(db, {
    tenantId: context.tenant_id, threadId: context.thread_id!, runtimeKey: context.runtime_key,
  // The last MAIN call that the provider has counted. A failed call after it, or a working note, reports nothing.
  }).where('attempt.workload', '=', 'canonical_agent.chat').where('outcome.terminal_status', '=', 'succeeded')
    .where('outcome.input_tokens', 'is not', null).select(eb => eb.selectFrom('ai_call_trace as trace').select('trace.request_summary')
    .whereRef('trace.tenant_id', '=', 'attempt.tenant_id')
    .where(sql<boolean>`trace.trace_id = CASE WHEN attempt.run_id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      THEN attempt.run_id::uuid END`)
    .whereRef('trace.runtime_key', '=', 'attempt.runtime_key').whereRef('trace.provider', '=', 'attempt.resolved_provider')
    .where('trace.model', '=', selectedModel).whereRef('trace.protocol', '=', 'attempt.protocol')
    .where('trace.status', 'in', ['success', 'tool_calls']).whereRef('trace.created_at', '>=', 'outcome.ended_at')
    .whereRef('trace.input_tokens', '=', 'outcome.input_tokens')
    .orderBy('trace.created_at', 'asc').orderBy('trace.id', 'asc').limit(1).as('request_summary'))
}
type Attempt = Awaited<ReturnType<ReturnType<typeof usageQuery>['executeTakeFirst']>>

// Old generations need not contain a conversation cut. Even then there is only one lookup.
export async function savedCompact(db: Db, scope: CompactScope, generation: number,
  request: NativeToolTurnInput, selectedModel: string) {
  if (!generation) return
  const tables = db.withTables<{ agent_session_context_block_archive: Database['agent_session_context_block'] }>()
  const read = (table: 'agent_session_context_block' | 'agent_session_context_block_archive') =>
    tables.selectFrom(table).select('metadata').where('tenant_id', '=', scope.tenantId)
      .where('session_id', '=', scope.sessionId).where('block_type', '=', 'conversation_compact')
      .where('generation', '=', generation)
  const checkpoint = read('agent_session_context_block').unionAll(read('agent_session_context_block_archive'))
  const context = request.runtimeContext
  const row = context?.thread_id
    ? await db.selectFrom(sql<{ n: number }>`(values (1))`.as('one'))
      .leftJoin(usageQuery(db, context, selectedModel).as('last_call'), join => join.onTrue())
      .selectAll('last_call').select(checkpoint.limit(1).as('metadata')).executeTakeFirst()
    : await checkpoint.executeTakeFirst()
  const cut = row?.metadata?.compact_view as CompactCut | undefined
  const own = cut?.user === scope.userId && cut.thread === scope.conversationId && Array.isArray(cut.keys)
  return { cut: own ? cut : undefined, noteTimeout: own ? row!.metadata!.note_timeout as NoteTimeout | undefined : undefined,
    attempt: row as Attempt }
}

async function calibration(db: Db, request: NativeToolTurnInput, selectedModel: string,
  native: Readonly<ProviderRequest>, saved?: Awaited<ReturnType<typeof savedCompact>>): Promise<Calibration | null> {
  const context = request.runtimeContext
  const model = native.request.model
  if (!context?.thread_id || !context.user_id || typeof model !== 'string' ||
      (native.selection_model ?? model) !== selectedModel) return null
  const row = saved ? saved.attempt : await usageQuery(db, context, selectedModel).executeTakeFirst()
  const usage = matchContextBudgetProviderUsage(row, { provider: native.provider, model })
  const receipt = usage?.capacityReceipt
  if (!usage?.inputTokens || !receipt || receipt.actorUserId !== context.user_id || receipt.protocol !== native.protocol) return null
  const summary = row?.request_summary
  const inputBytes = summary?.compact_text_bytes ?? summary?.chat_capacity_text_bytes
  return summary?.model === model && Number.isSafeInteger(inputBytes) && inputBytes > 0
    ? { usage, inputBytes, textTokens: summary.compact_text_tokens, imageTokens: summary.compact_image_tokens,
      prefix: summary.compact_prefix, pictures: summary.compact_pictures } : null
}

/** Intercept the primary adapter once, after envelope and reference projection and before transport.
 * Re-enter through the same envelope with the replacement so that its own tools and checks apply. */
export async function withCompactInput(
  model: { modelId: string; compactPolicy: ResolvedContextBudgetPolicy | null },
  db: Db, request: NativeToolTurnInput,
  send: (request: NativeToolTurnInput) => Promise<NativeToolTurnResult>,
  prepare: (count: CompactInputCount, inspectNote: NonNullable<NativeToolTurnInput['inspectMainInput']>) => Promise<NativeToolTurnInput | undefined>,
  onRecount?: (count: CompactInputCount) => void | Promise<void>,
  saved?: Awaited<ReturnType<typeof savedCompact>>,
): Promise<NativeToolTurnResult> {
  const policy = model.compactPolicy
  if (!policy?.enabled) return send(request)
  const changed = Symbol('compact input replaced')
  let replacement: NativeToolTurnInput | undefined
  let reported: Calibration | null = null
  try {
    return await send({ ...request, inspectMainInput: async native => {
      const previous = reported = await calibration(db, request, model.modelId, native, saved)
      const count = await inspect(model, native, previous, policy, !!saved?.cut)
      if (!shouldCompactTranscript({ ...request, policy, estimatedPromptTokens: count.inputTokens })) return
      replacement = await prepare(count, async note => {
        if (note.provider === native.provider && note.protocol === native.protocol && note.request.model === native.request.model)
          await inspect(model, note, previous, policy, true)
      })
      if (replacement) throw changed
    } })
  } catch (error) {
    if (error !== changed || !replacement) throw error
    return send({ ...replacement, inspectMainInput: async native => {
      // The replacement is counted at the same rate as the request it replaces.
      const after = await inspect(model, native, reported?.textTokens ? reported : null, policy, true)
      await onRecount?.(after)
    } })
  }
}
