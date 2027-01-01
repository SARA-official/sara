import { bindMemoryPassReply, resultNoteRef, type MemoryPassReplyEvidence } from './ChatMemoryPassReplyEvidence'
import { FOSS_CUSTOM_MODEL_CATALOG } from '../../FossLocalProviderPolicy'
import { originalQuote } from '../../atomic-units/OriginalQuote'
import type { HistoricalSplitOriginal } from './ChatMemoryPassHistoricalSplit'
import { readBackgroundMemoryPassOwnerMessage } from './ChatMemoryPassBackground'
import { createHash } from 'node:crypto'
import type { ChatAnswerDispatch } from '@sara/contracts'
import { neutralizeServerEnvelopes } from '../../../ai-employees/canonical/runtime/serverEnvelopeNeutralization'
import { persistEnvelopeNeutralizationInterventions } from '../../../ai-employees/canonical/runtime/harnessInterventions'
import { requireRequestOutputLimit } from '../../../ai-runtime/capabilities/outputLimit'
import { getCapabilityByModel } from '../../../ai-runtime/capabilities/modelRegistry'
import { redactSensitiveText, redactSensitiveForPersistence } from '../../logging/SensitiveLogRedaction'
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { isOwnerTokenPlanDeepSeekModel, SARA_OWNER_TENANT_ID } from '../../../config/ownerTenant'
import { getProviderAdapter } from '../../../ai-runtime/adapters'
import { fromNativeToolDefinitions } from '../../../ai-runtime/messages'
import { runtimeProfileResolver, type ResolvedRuntimeProfile } from '../../../ai-runtime/profiles'
import { assertProviderAdapterEnabled, rebindResolvedProfileToModel, toolSafeResolvedProfile } from '../../../ai-runtime/gateway/adapterFeatureFlags'
import { createProviderClientDispatcher, type ProviderPayloadRequestCapture } from '../../../ai-runtime/gateway/capturingProviderClientDispatcher'
import { createProfileFailoverPlan, logProviderFailover, resolveWorkspaceFallbackModel, type ProviderBinding } from '../../../ai-runtime/gateway/profileFailover'
import type { SaraModelMessage } from '../../../ai-runtime/messages'
import { readableByChat } from '../chatMessageContext'
import type { FrozenChatWirePrefix, ParsedProviderResponse, ProviderRequest } from '../../../ai-runtime/gateway/types'
import type { SaraToolRuntimeContext, SaraToolExecutionResult } from '../../../ai-runtime/tools'
import { PersistentAIWorkloadResolver } from '../../../ai-runtime/workloads/PersistentAIWorkloadResolver'
import { getCanonicalAgentToolRegistryEntry } from '../../../ai-employees/canonical/tools/registry'
import { memoryCommitBusinessSchema } from '../../../ai-employees/canonical/tools/schemas'
import { AIModelRuntimeConfigurationError, AIModelRuntimeResolver } from '../../AIModelRuntimeResolver'
import { withEndpointModelFacts } from '../../ModelCapabilityService'
import { buildChatMemoryPassRequest, applyChatMemoryPassPrefix, prependChatMemoryPassTranscript, memoryPassTranscriptIsNative, readableMemoryPassTranscript,
  type ChatMemoryPassPlainMessage, type ChatMemoryPassWireSnapshot } from './ChatMemoryPassRequestBuilder'
import type { ChatMemoryPassSource } from './ChatMemoryPassTrigger'
import type { PreparedPreCompactionChat } from './ChatMemoryPassCompactionSource'
import { chatProgramMemorySourcesCurrent, readChatProgramMemorySteps, revalidateChatMemoryPassDelta, type ChatMemoryPassDelta } from '../../../ai-employees/canonical/runtime/chatMemoryPassWire'
import { projectChatMemoryPassDelta } from './ChatMemoryPassRequestBuilder'
import type { MemoryCommitPage, MemoryCommitProposal, MemoryCommitSource } from '../../atomic-units/MemoryCommitService'

export const MEMORY_PASS_PAGE_SIZE = 24
export const MEMORY_PASS_MAX_PAGES = 4
const EXACTLY_ONE_NATIVE_MEMORY_COMMIT = 'tool_calls:exactly_one_memory_commit_required'

const NEXT_PAGE = 'NEXT PAGE of the same turn. One memory_commit call holds at most 24 entries; your previous call was full. The accepted entries listed above are stored. ' +
  'Read g0 (or u0) again from start to end and call memory_commit once with only the independent statements that are still missing from that list, at most 24, in source order. ' +
  'All rules above stay in force. Do not repeat, reword or split an accepted entry and do not add a chat_note. If nothing is missing, return {"entries":[]}.'

const CORRECTION = 'NOT SAVED. The entries listed above as not saved were refused, each for the reason given with it; every other entry of your call is stored. ' +
  'Call memory_commit once with a corrected version of each refused entry that the sources really support, and keep its ref. Fix exactly what the reason names: copy quotes character by character from the named source, ' +
  'and use only source refs that are offered. Never add a new entry and never repeat a stored one. Leave an entry out when it cannot be corrected or the reason says it must not be stored. If none is left, return {"entries":[]}.'

/** References the gateway's single canonical physical request capture; contains no owner text. */
export interface ChatMemoryPassRequestEvidence {
  model: string
  protocol: string
  attempt: number
  phase: 'initial' | 'schema-repair'
  snapshotSha256: string | null
  providerAttemptId: string | null
  /** Timestamp from the gateway's physical transport capture, not a model-start estimate. */
  providerStartedAt?: string
  captureStatus: ProviderPayloadRequestCapture['status']
  storedRequest: ProviderPayloadRequestCapture['storedRequest']
}

export function memoryPassRequestEvidence(capture: ProviderPayloadRequestCapture, input: {
  attempt: number; protocol: string; snapshotSha256: string | null
}): ChatMemoryPassRequestEvidence {
  return { ...input, model: capture.identity.resolvedModel ?? capture.identity.requestedModel ?? '',
    phase: capture.identity.toolRound === 2 ? 'schema-repair' : 'initial',
    providerAttemptId: capture.identity.attemptId ?? null,
    ...(capture.identity.startedAt ? {providerStartedAt:capture.identity.startedAt.toISOString()}:{}), captureStatus: capture.status,
    storedRequest: capture.storedRequest }
}

export interface ChatMemoryPassModelResult {
  proposals: Record<string, unknown>
  rawArguments: Record<string, unknown>
  invalidEntries?: Array<{ proposal: unknown; fields: string[]; ordinal: number }>
  commitPages?: MemoryCommitPage[]
  lastPageRawEntryCount?: number
  pagesIncomplete?: boolean
  /** Ephemeral only; never ledgered. Secrets become locator-only references in the writer. */
  commitArguments?: Record<string, unknown>
  model: string
  protocol: string
  provider?: string
  usage?: { input_tokens?: number; output_tokens?: number; cached_input_tokens?: number }
  cacheBoundary: string | null
  snapshotSha256: string | null
  refusedToolCalls?: Array<{ name: string; outcome: 'rejected'; reason: 'not_offered' }>
  redactedCredentialEntries?: number
  deltaReceipt?: Record<string, unknown>
  failedOverFrom?: ChatAnswerDispatch['failedOverFrom']
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/** A schema repair is a continuation of the same pass, not another transport retry owner. */
export class ChatMemoryPassProviderError extends Error {
  readonly providerCallStarted = true
  constructor(readonly code: string, cause: unknown) {
    super(code, { cause })
    this.name = 'ChatMemoryPassProviderError'
  }
}

class MemoryPassSchemaError extends Error {
  constructor(readonly fields: string[], message = 'MEMORY_PASS_SCHEMA_INVALID') { super(message) }
}

function schemaRepairInstruction(fields: readonly string[]): string {
  if (fields.includes('tool_arguments:invalid_json'))
    return 'SCHEMA_INVALID: tool_arguments:invalid_json. Your memory_commit native tool call contained malformed JSON. Repair its arguments as one complete JSON object: escape embedded ASCII double quotes inside JSON strings with a backslash. Resend the full original intent and data in memory_commit exactly once. No proposal was committed.'
  return `SCHEMA_INVALID: ${fields.join(', ')}. Repair the arguments and call memory_commit exactly once as a native tool call. JSON in assistant text is not a tool call. No proposal was committed.`
}

/** Error continuations serialize error.message/details instead of content. Keep the
 * actual validation paths in that channel too; paths contain no source values or quotes.
 */
export function memoryPassSchemaRepairResult(toolCallId: string, fields: readonly string[]): SaraToolExecutionResult {
  const correction = schemaRepairInstruction(fields)
  return { tool_call_id: toolCallId, tool_name: 'memory_commit', status: 'error', content: correction,
    error: { code: 'SCHEMA_INVALID', message: correction, details: { fields: [...fields],
      corrective_action: fields.includes('tool_arguments:invalid_json') ? correction
        : 'Repair the listed fields and call memory_commit exactly once; no proposal was committed.' } } }
}

async function bindModel(profile: ResolvedRuntimeProfile, model: string, provider: string,
  db: Kysely<Database>): Promise<ResolvedRuntimeProfile> {
  if ((profile.profile.model === model || profile.capability.nativeModel === model) &&
      profile.capability.provider === provider) return profile
  const picked = getCapabilityByModel(model)
  const rebound = rebindResolvedProfileToModel({ profile, model,
    ...(picked ? { capability: await withEndpointModelFacts(profile.profile.tenant_id, picked, db) } : {}) })
  if (!rebound || rebound.capability.provider !== provider) throw new Error('MEMORY_PASS_MODEL_BINDING_UNAVAILABLE')
  return rebound
}

function unavailableModel(error: unknown): boolean {
  return error instanceof AIModelRuntimeConfigurationError &&
    ['AI_RUNTIME_STALE_MODEL_OVERRIDE', 'AI_RUNTIME_CHAT_MODEL_UNAVAILABLE',
      'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING'].includes(error.code)
}

/** A question of the owner is a habit. One of a delegate or another agent is not, so that kind is not on offer for it. */
export function memoryCommitDefinition(fromAgent: boolean) {
  const { definition } = getCanonicalAgentToolRegistryEntry('memory_commit')
  if (!fromAgent) return definition
  const inputSchema = structuredClone(definition.inputSchema) as { properties: { entries: { items: { properties: { kind: { enum: string[] } } } } } }
  const { kind } = inputSchema.properties.entries.items.properties
  kind.enum = kind.enum.filter(name => name !== 'user_asked')
  return { ...definition, inputSchema }
}

/** These are result copies, not knowledge writes; even a dry-run receipt must not retain secrets. */
export function redactMemoryPassCredentialEntries(argumentsJson: Record<string, unknown>): {
  argumentsJson: Record<string, unknown>; count: number
} {
  let count = 0
  const copy = structuredClone(argumentsJson)
  if (Array.isArray(copy.entries)) copy.entries = copy.entries.map(entry => {
    const item = record(entry)
    const texts = [item.value, ...((Array.isArray(item.sources) ? item.sources : []).map(s => record(s).quote)), record(item.instruction).quote]
    if (item.contains_credential !== true && !texts.some(text => typeof text === 'string' && redactSensitiveText(text) !== text)) return entry
    count += 1
    return { ref: item.ref, kind: item.kind, language: item.language, derivation: item.derivation,
      wording: item.wording, scope: item.scope, dimension: item.dimension, contains_credential: true,
      subject: { type: record(item.subject).type ?? 'user_profile' },
      ...(item.relation === 'same_as' && typeof item.target === 'string' && /^m[0-9]+$/.test(item.target)
        ? { relation: 'same_as', target: item.target } : { relation: 'new' }),
      value: '[credential text withheld]',
      sources: Array.isArray(item.sources) ? item.sources.map(source => ({
        ...record(source), ...(record(source).quote !== undefined ? { quote: '[credential text withheld]' } : {}),
      })) : [],
      ...(item.instruction ? { instruction: { ...record(item.instruction), quote: '[credential text withheld]' } } : {}),
    }
  })
  return { argumentsJson: copy, count }
}

/** No general tool executor is reachable from a pass response. */
export function readMemoryPassProposal(response: ParsedProviderResponse, evidence?: MemoryPassReplyEvidence): {
  argumentsJson: Record<string, unknown>
  refusedToolCalls: NonNullable<ChatMemoryPassModelResult['refusedToolCalls']>
  invalidEntries?: NonNullable<ChatMemoryPassModelResult['invalidEntries']>
} {
  if (response.stop_reason === 'length' || response.tool_calls.some(call => call.validation_error?.code === 'PROVIDER_OUTPUT_TRUNCATED'))
    throw new ChatMemoryPassProviderError('MEMORY_PASS_OUTPUT_TRUNCATED', new Error('Partial tool arguments are not a proposal'))
  const refused = response.tool_calls.filter(call => call.name !== 'memory_commit')
    .map(call => ({ name: call.name, outcome: 'rejected' as const, reason: 'not_offered' as const }))
  if (refused.length) return { argumentsJson: { entries: [] }, refusedToolCalls: refused }
  if (response.tool_calls.length !== 1) throw new MemoryPassSchemaError(
    [EXACTLY_ONE_NATIVE_MEMORY_COMMIT], 'MEMORY_PASS_EXACTLY_ONE_COMMIT_REQUIRED')
  const call = response.tool_calls[0]!
  if (call.validation_error?.code === 'TOOL_ARGUMENTS_INVALID_JSON')
    throw new MemoryPassSchemaError(['tool_arguments:invalid_json'])
  const raw = record(call.arguments_json)
  const formatFields = (issues: Array<{ code: string; path: PropertyKey[]; keys?: string[] }>) =>
    issues.flatMap(issue => issue.code === 'unrecognized_keys' && issue.keys
      ? issue.keys.map(key => `${[...issue.path, key].join('.')}:unrecognized_keys`)
      : [`${issue.path.join('.')}:${issue.code}`])
  if (call.validation_error || !Array.isArray(raw.entries)) {
    const parsed = memoryCommitBusinessSchema.safeParse(call.arguments_json)
    throw new MemoryPassSchemaError(parsed.success ? ['tool_arguments:invalid_json'] : formatFields(parsed.error.issues))
  }
  // Validate the envelope separately and each entry through the unchanged business schema.
  const envelope = memoryCommitBusinessSchema.safeParse({ ...raw, entries: [] })
  const entries: unknown[] = []
  const orderedEntries: Array<{ ordinal: number; entry: unknown }> = []
  const invalidEntries: NonNullable<ChatMemoryPassModelResult['invalidEntries']> = []
  const resultCandidates: Array<{ note: MemoryCommitProposal; value: string; ordinal: number; sourceRef: string; start: number; end: number }> = []
  if (!envelope.success) invalidEntries.push({ proposal: redactSensitiveForPersistence({ ...raw, entries: undefined }),
    fields: formatFields(envelope.error.issues), ordinal: -1 })
  const rawEntries = raw.entries
  rawEntries.forEach((entry, ordinal) => {
    let resultCandidate: (typeof resultCandidates)[number] | undefined
    // The pass owns the thread. Fill only an omitted scope on its unqualified subject.
    const rawEntry = record(entry)
    const subject = record(rawEntry.subject)
    const candidate = rawEntry.kind === 'chat_note' && rawEntry.scope === undefined &&
      subject.type === 'chat_thread' && Object.keys(subject).length === 1
      ? { ...rawEntry, scope: 'thread' } : entry
    let parsed = memoryCommitBusinessSchema.safeParse({ entries: [candidate] })
    // Only the thread-subject refinement may be repaired before validation.
    // In particular, never strip extra or malformed anchors to pass the schema.
    if (evidence && (parsed.success || (parsed.error.issues.length === 1 &&
        parsed.error.issues[0]?.code === 'custom' && parsed.error.issues[0]?.path.join('.') === 'entries.0.subject'))) {
      const bound = bindMemoryPassReply(candidate, evidence)
      if (bound !== candidate) parsed = memoryCommitBusinessSchema.safeParse({ entries: [bound] })
    }
    const fields = parsed.success ? [] : formatFields(parsed.error.issues).map(field => field.replace(/^entries\.0(?=\.|:)/, `entries.${ordinal}`))
    const note = parsed.success ? parsed.data.entries[0] : undefined
    if (note?.kind === 'chat_note' && note.ref === '@result') {
      const { ref, quote: exactQuote, reason } = resultNoteRef(note, evidence)
      const collision = ref && rawEntries.some((other, index) => index !== ordinal && record(other).ref === ref &&
        record(other).ref !== '@result')
      if (!ref || collision || record(raw.reply_promise).backed_by === '@result')
        fields.push(reason ? `entries.${ordinal}.sources.0.quote:${reason}`
          : `entries.${ordinal}.ref:${collision ? 'duplicate' : 'result_source_required'}`)
      else {
        const anchor = note.sources[0]!
        const source = evidence?.sources.find(item => item.ref === anchor.ref)
        const quote = typeof anchor.quote === 'string' && source?.type === 'chat_message'
          ? exactQuote ?? originalQuote(source.text, anchor.quote) : undefined
        const start = quote === undefined || source?.type !== 'chat_message' ? -1 : source.text.indexOf(quote)
        if (typeof anchor.quote !== 'string' || typeof note.value !== 'string')
          fields.push(`entries.${ordinal}.sources.0.quote:quote_required`)
        else if (start < 0 || quote === undefined) fields.push(`entries.${ordinal}.sources.0.quote:quote_not_in_source`)
        else resultCandidate = { note: exactQuote ? { ...note, ref, sources: [{ ...anchor, quote }] } : { ...note, ref },
          value: note.value, ordinal, sourceRef: anchor.ref, start, end: start + quote.length }
      }
    }
    if (ordinal >= MEMORY_PASS_PAGE_SIZE) fields.push(`entries.${ordinal}:too_big`)
    if (parsed.success && !['chat_note', 'question_no_store'].includes(parsed.data.entries[0]!.kind) && record(entry).relation === undefined)
      fields.push(`entries.${ordinal}.relation:required_relationship_judgment`)
    if (fields.length) {
      // Marked credentials receive the same stricter treatment as valid proposals.
      const safe = redactMemoryPassCredentialEntries({ entries: [entry] }).argumentsJson.entries as unknown[]
      invalidEntries.push({ proposal: redactSensitiveForPersistence(safe[0]), fields, ordinal })
    } else if (parsed.success && note && !(note.kind === 'chat_note' && note.ref === '@result'))
      orderedEntries.push({ ordinal, entry: parsed.data.entries[0] })
    if (!fields.length && resultCandidate) resultCandidates.push(resultCandidate)
  })
  // Several compatible anchors can describe separate parts of one original answer, but
  // the writer and replay contract assign that message one result-note identity. Validate
  // every quote above, then retain one source locator and combine all covered wording.
  const resultGroups = new Map<string, typeof resultCandidates>()
  for (const candidate of resultCandidates) {
    const group = resultGroups.get(candidate.sourceRef) ?? []
    group.push(candidate)
    resultGroups.set(candidate.sourceRef, group)
  }
  for (const group of resultGroups.values()) {
    const byQuote = new Map<string, typeof group>()
    for (const item of group) {
      const span = `${item.start}:${item.end}`
      const same = byQuote.get(span) ?? []
      same.push(item)
      byQuote.set(span, same)
    }
    const metadata = (note: MemoryCommitProposal) => {
      const { value: _value, sources: _sources, ...rest } = note
      return JSON.stringify(rest)
    }
    const sourceOrdered = [...group].sort((left, right) => left.start - right.start || left.end - right.end)
    const overlapping = sourceOrdered.some((item, index) => index > 0 && sourceOrdered[index - 1]!.end > item.start)
    const conflicting = new Set(group.map(item => metadata(item.note))).size > 1 || overlapping ||
      [...byQuote.values()].some(same => same.length > 1 || new Set(same.map(item => item.value)).size > 1)
    if (conflicting) {
      const exactDuplicates = group.every(item => JSON.stringify(item.note) === JSON.stringify(group[0]!.note))
      for (const item of group) {
        const safe = redactMemoryPassCredentialEntries({ entries: [item.note] }).argumentsJson.entries as unknown[]
        invalidEntries.push({ proposal: redactSensitiveForPersistence(safe[0]),
          fields: [`entries.${item.ordinal}.ref:${exactDuplicates ? 'duplicate' : 'conflicting_result_for_source'}`], ordinal: item.ordinal })
      }
      continue
    }
    const unique = group.filter((item, index) => group.findIndex(other => JSON.stringify(other.note) === JSON.stringify(item.note)) === index)
      .sort((left, right) => left.start - right.start || left.ordinal - right.ordinal)
    const first = unique[0]!
    const values: string[] = []
    for (const item of unique) if (!values.includes(item.value)) values.push(item.value)
    const merged = { ...first.note, value: values.join('; ') }
    const checked = memoryCommitBusinessSchema.safeParse({ entries: [merged] })
    if (!checked.success) {
      for (const item of unique) {
        const safe = redactMemoryPassCredentialEntries({ entries: [item.note] }).argumentsJson.entries as unknown[]
        invalidEntries.push({ proposal: redactSensitiveForPersistence(safe[0]),
        fields: [`entries.${item.ordinal}.value:too_big`], ordinal: item.ordinal })
      }
      continue
    }
    orderedEntries.push({ ordinal: Math.min(...unique.map(item => item.ordinal)), entry: checked.data.entries[0] })
  }
  entries.push(...orderedEntries.sort((left, right) => left.ordinal - right.ordinal).map(item => item.entry))
  return { argumentsJson: { ...(envelope.success ? envelope.data : {}), entries }, refusedToolCalls: [],
    ...(invalidEntries.length ? { invalidEntries } : {}) }
}

async function authorizeImages(db: Kysely<Database>, source: ChatMemoryPassSource,
  snapshot: ChatMemoryPassWireSnapshot | null,
  selectedRefs?: Array<{ asset_id: string; asset_version_id: string }>): Promise<NonNullable<FrozenChatWirePrefix['images']>> {
  const refs = selectedRefs ?? snapshot?.metadata.messages_json.flatMap(message => message.images) ?? []
  if (!refs.length) return []
  const { AssetService } = await import('../../AssetService')
  const reader = new AssetService(db)
  const images: NonNullable<FrozenChatWirePrefix['images']> = []
  for (const ref of refs) {
    const authorized = images.find(image => image.assetId === ref.asset_id && image.assetVersionId === ref.asset_version_id)
    if (authorized) { images.push(authorized); continue }
    const image = await reader.readImageForModel({ tenantId: source.tenantId, userId: source.requestedByUserId,
      assetId: ref.asset_id, assetVersionId: ref.asset_version_id })
    if (!image || !image.bytes.length || image.assetId !== ref.asset_id || image.assetVersionId !== ref.asset_version_id) {
      throw new Error('CHAT_IMAGE_ACCESS_OR_VERSION_UNAVAILABLE')
    }
    images.push({ assetId: image.assetId, assetVersionId: image.assetVersionId,
      mediaType: image.mime, base64: image.bytes.toString('base64') })
  }
  return images
}

function forceMemoryCommit(request: ProviderRequest, profile: ResolvedRuntimeProfile): ProviderRequest {
  if (!profile.capability.supportsToolChoice) return request
  // Same named-tool forms used by AIService; no tool outside this name is ever executed here.
  const toolChoice = request.protocol === 'anthropic_messages' ? { type: 'tool', name: 'memory_commit' }
    : request.protocol === 'openai_responses' ? { type: 'function', name: 'memory_commit' }
      : { type: 'function', function: { name: 'memory_commit' } }
  return { ...request, request: { ...request.request, tool_choice: toolChoice } }
}

function cachedInput(raw: unknown): number | undefined {
  const usage = record(record(raw).usage), details = record(usage.prompt_tokens_details ?? usage.input_tokens_details)
  const cached = usage.prompt_cache_hit_tokens ?? usage.cache_read_input_tokens ?? details.cached_tokens
  return typeof cached === 'number' && Number.isFinite(cached) ? cached : undefined
}

/** For a pass without a saved transcript: every message is still there, unchanged and open to AI, in the person's own chat. */
async function assertPlainSourceUnchanged(db: Kysely<Database>, source: ChatMemoryPassSource, messages: ChatMemoryPassPlainMessage[]) {
  const ids = [...new Set(messages.map(message => message.id))]
  const rows = await db.selectFrom('chat_messages as message').innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
    .select(['message.id', 'message.content']).where('thread.tenant_id', '=', source.tenantId).where('thread.id', '=', source.threadId)
    .where('thread.owner_user_id', '=', source.requestedByUserId).where('thread.is_archived', '=', false)
    .where('message.id', 'in', ids).where(readableByChat({ tenantId: source.tenantId, userId: source.requestedByUserId }, 'message')).execute()
  if (rows.length !== ids.length || rows.some(row => (row.content ?? '') !== messages.find(message => message.id === row.id)!.content))
    throw new Error('MEMORY_PASS_CURRENT_SOURCE_CHANGED')
}

/** The existing gateway owns credentials, egress, billing, transport retries and payload capture. */
export async function runChatMemoryPassModel(db: Kysely<Database>, input: {
  source: ChatMemoryPassSource; runId: string; snapshot: ChatMemoryPassWireSnapshot | null
  delta?: ChatMemoryPassDelta
  historicalSplit?: { originals: readonly HistoricalSplitOriginal[] }
  /** Supplied only by the executor after its existing source-turn authority checks. */
  authorizedSource?: Readonly<ChatMemoryPassSource>
  reply: ChatMemoryPassPlainMessage; recentMessages?: ChatMemoryPassPlainMessage[]
  candidateEnvelope?: string
  programSources?: readonly MemoryCommitSource[]
  /** Server-side only. Never passed to the provider. */
  proposalSources?: readonly MemoryCommitSource[]
  backgroundOwnerContent?: string
  preparedCompactionSource?: PreparedPreCompactionChat
  signal?: AbortSignal
  /** The worker is about to stop. Ends the preparation only; a call that is already running still delivers its answer. */
  stopSignal?: AbortSignal
  attempt?: number
  schemaRejectionFields?: readonly string[]
  continuation?: { page: number; schemaRetry: boolean; accepted: readonly unknown[] }
  /** The one return of refused entries to the model. */
  correction?: { rejected: ReadonlyArray<{ entry: unknown; reason: string }> }
  onRequest?: (evidence: ChatMemoryPassRequestEvidence) => Promise<void>
  onPhase?: (phase:'setup_started'|'profile_resolution_started'|'profile_resolution_finished'|'provider_started'|'repair_started') => void
}): Promise<ChatMemoryPassModelResult> {
  input.onPhase?.('setup_started')
  const { source } = input
  if (input.delta && (!input.authorizedSource ||
      (['tenantId', 'requestedByUserId', 'threadId', 'sessionId', 'turnId', 'sourceRunId', 'userMessageId', 'replyMessageId', 'compactionId', 'recoveryAttempt', 'backgroundCheckpointId', 'splitHistorical', 'ownerFeedbackNoReply'] as const)
        .some(key => input.authorizedSource![key] !== source[key]))) throw new Error('MEMORY_PASS_CATALOGUE_VARIANT_REQUIRED')
  // Preparation follows every canonical source page before the executor's provider clock.
  // Every attempt still rechecks current permission and exact hashes; recentMessages is not proof.
  const snapshot = source.compactionId ? null : input.snapshot
  const compactionSource = source.compactionId ? await import('./ChatMemoryPassCompactionSource') : null
  const recentMessages = compactionSource
    ? input.preparedCompactionSource
      ? await compactionSource.revalidatePreCompactionChat(db, source, input.preparedCompactionSource, input.signal)
      : await compactionSource.readPreCompactionChat(db, source, input.signal)
    : input.recentMessages
  const reply = source.compactionId ? recentMessages?.find(m=>m.id===source.replyMessageId) : input.reply
  if (!reply) throw new Error('COMPACTION_REPLY_SOURCE_UNAVAILABLE')
  input.onPhase?.('profile_resolution_started')
  // A governed recovery follows today's product selection, never the failed turn's frozen model.
  // Reuse the foreground selection resolver; no saved settings/profile is modified.
  const recoverySelection = source.recoveryAttempt ? await (async () => {
    const thread = await db.selectFrom('chat_threads').select('ai_settings')
      .where('tenant_id', '=', source.tenantId).where('id', '=', source.threadId)
      .where('owner_user_id', '=', source.requestedByUserId).where('is_archived', '=', false).executeTakeFirstOrThrow()
    const { resolveChatSettings } = await import('../../../routes/chat/chatEnginePresets')
    return resolveChatSettings({tenantId:source.tenantId,userId:source.requestedByUserId,selection:thread.ai_settings})
  })() : null
  const workload = await new PersistentAIWorkloadResolver(db).resolve({ workload: 'chat.memory_pass',
    tenantId: source.tenantId, userId: source.requestedByUserId, legacyRuntimeKey: 'canonical_agent.chat',
    credentialMode: 'metadata' })
  const runtimeResolver = new AIModelRuntimeResolver(db)
  const current = recoverySelection
    ? await runtimeResolver.resolveCredentialForModel({tenantId:source.tenantId,userId:source.requestedByUserId,
        model:recoverySelection.model,runtimeKey:'canonical_agent.chat'})
    : workload.execution
  let selected = current
  const ownerPass = source.tenantId === SARA_OWNER_TENANT_ID
  const currentCapability = getCapabilityByModel(current.selection_model ?? current.model)
  const followsOwnerTokenPlan = ownerPass && current.provider_name === 'tokenplan' &&
    isOwnerTokenPlanDeepSeekModel(currentCapability?.nativeModel)
  let replaceFrozenDirect = followsOwnerTokenPlan && snapshot?.metadata.protocol === 'deepseek_chat_completions'
  let modelChanged = Boolean(source.recoveryAttempt)
  if (snapshot && !source.recoveryAttempt) {
    const previousAttempt = await db.selectFrom('ai_provider_attempt')
      .select(['requested_model', 'resolved_model', 'resolved_provider', 'credential_id', 'protocol'])
      .where('tenant_id', '=', source.tenantId).where('run_id', '=', source.sourceRunId)
      .where('runtime_key', '=', 'canonical_agent.chat').orderBy('started_at', 'desc').executeTakeFirst()
    if (!previousAttempt || previousAttempt.resolved_model !== snapshot.metadata.model ||
        previousAttempt.protocol !== snapshot.metadata.protocol) throw new Error('MEMORY_PASS_SOURCE_ATTEMPT_UNAVAILABLE')
    replaceFrozenDirect &&= previousAttempt.resolved_provider === 'deepseek'
    // The verified source remains authoritative for evidence, while this historical
    // Direct binding must no longer override the Owner's effective Token Plan route.
    if (replaceFrozenDirect) {
      modelChanged = true
    } else {
      try {
        const frozenRuntime = await runtimeResolver.resolveCredentialForModel({ tenantId: source.tenantId,
          userId: source.requestedByUserId, model: previousAttempt.requested_model,
          runtimeKey: 'canonical_agent.chat' })
        // Picker/registry identities can be provider-qualified; the frozen wire
        // records the native model. Compare their canonical binding, not aliases.
        const frozenCapability = getCapabilityByModel(frozenRuntime.selection_model ?? frozenRuntime.model)
        const frozenNativeModel = frozenCapability?.provider === frozenRuntime.provider_name
          ? frozenCapability.nativeModel ?? frozenCapability.model : frozenRuntime.model
        // Older attempts recorded only the adapter. New ones identify the released server's catalogue.
        const sameProvider = frozenRuntime.provider_name === previousAttempt.resolved_provider ||
          (frozenRuntime.approvedEndpointMode === 'custom' && previousAttempt.resolved_provider === FOSS_CUSTOM_MODEL_CATALOG)
        if (frozenRuntime.credentialId === previousAttempt.credential_id &&
            frozenNativeModel === snapshot.metadata.model && sameProvider) {
          selected = frozenRuntime
        } else modelChanged = true
      } catch (error) {
        if (!unavailableModel(error)) throw error
        modelChanged = true
      }
    }
  }
  const resolvedProfile = await runtimeProfileResolver.resolve({ tenantId: source.tenantId,
    userId: source.requestedByUserId, runtimeKey: 'canonical_agent.chat', sourceType: 'chat', sessionId: source.sessionId })
  let bound: ResolvedRuntimeProfile
  try { bound = await bindModel(resolvedProfile, selected.selection_model ?? selected.model, selected.provider_name, db) }
  catch (error) {
    if (!snapshot || selected === current || !(error instanceof Error) ||
        error.message !== 'MEMORY_PASS_MODEL_BINDING_UNAVAILABLE') throw error
    // A historical model can retain a credential yet no longer have an admitted adapter binding.
    selected = current
    modelChanged = true
    bound = await bindModel(resolvedProfile, selected.selection_model ?? selected.model, selected.provider_name, db)
  }
  const prepareToolProfile = (binding: ResolvedRuntimeProfile, fallbackMaximum?: number) => toolSafeResolvedProfile({
    profile: { ...binding, profile: { ...binding.profile, tool_mode: 'required',
      // A limit set for the first model may be more than the fallback model can write.
      max_tokens: requireRequestOutputLimit({ explicit: bound.profile.max_tokens && fallbackMaximum
        ? Math.min(bound.profile.max_tokens, fallbackMaximum) : bound.profile.max_tokens,
        // A model outside the registry, such as one on the user's own server, states its maximum in the
        // workspace catalogue. The chat answer already uses that value.
        capability: { maxOutputTokens: fallbackMaximum ?? binding.capability.maxOutputTokens ??
          (binding === bound ? selected.modelMaxOutputTokens : null) ?? undefined },
        model: binding.profile.model }) } },
    hasTools: true, forceReasoningOff: true,
  })
  const profile = prepareToolProfile(bound)
  assertProviderAdapterEnabled({ profile, hasTools: true })
  const rebuildPrimary = replaceFrozenDirect && profile.capability.provider === 'tokenplan' &&
    Boolean(input.delta || source.backgroundCheckpointId || source.ownerFeedbackNoReply)
  if (snapshot && profile.capability.protocol !== snapshot.metadata.protocol && !rebuildPrimary) {
    // Native provider tapes cannot be reinterpreted by another protocol's serializer.
    // Additive diagnostics: both sides of the comparison, so a later analysis can see which one flipped.
    throw Object.assign(new Error('MEMORY_PASS_MODEL_PROTOCOL_CHANGED'), { failureDetail: {
      pass_resolved_protocol: profile.capability.protocol, frozen_wire_protocol: snapshot.metadata.protocol,
      pass_resolved_model: profile.profile.model, frozen_wire_model: snapshot.metadata.model } })
  }
  input.onPhase?.('profile_resolution_finished')
  const adapter = getProviderAdapter(profile.capability)
  const selectionModel = selected.selection_model
  const tools = fromNativeToolDefinitions([memoryCommitDefinition(Boolean(input.proposalSources?.some(item =>
    item.ref === 'g0' && item.id === source.userMessageId)))])
  const compiled = adapter.compileTools({ profile, tools })
  const reading = input.stopSignal && input.signal ? AbortSignal.any([input.stopSignal, input.signal]) : input.stopSignal ?? input.signal
  const offeredAnswers = input.proposalSources?.flatMap(item => item.type === 'chat_message' && item.role === 'assistant' ? [item.id] : [])
  const delta = input.delta ? await revalidateChatMemoryPassDelta(db, source, input.delta, reading, offeredAnswers) : undefined
  const backgroundOwnerMessage = source.backgroundCheckpointId ? await readBackgroundMemoryPassOwnerMessage(db, source) : undefined
  if (backgroundOwnerMessage && input.backgroundOwnerContent !== undefined && backgroundOwnerMessage.content !== input.backgroundOwnerContent)
    throw new Error('MEMORY_PASS_CURRENT_SOURCE_CHANGED')
  const programSources = input.programSources ?? []
  const readWithheldProgramSources = async (revalidatedDelta: ChatMemoryPassDelta | undefined, signal?: AbortSignal) => {
    const replies = new Set<string>(), steps = new Set<string>()
    // An answer that was left out of the delta supports nothing, whether or not a program stood behind it.
    const withheldRefs = new Set(revalidatedDelta?.revalidation?.withheld_source_refs)
    for (const item of revalidatedDelta?.sources ?? []) if (withheldRefs.has(`chat_message:${item.reply.id}`)) replies.add(item.reply.id)
    const byReply = new Map(revalidatedDelta?.sources.map(item => [item.reply.id, new Set(item.availableProgramSteps ?? [])]))
    const offered = programSources.flatMap(item => item.program ? [{ id: item.id, replyId: item.program.replyId }] : [])
    const offeredRefs = new Set(programSources.filter(item => item.program).map(item => item.ref))
    for (const item of programSources) {
      if (item.programDerived?.some(ref => !offeredRefs.has(ref))) replies.add(item.id)
    }
    const otherReplies = [...new Set(offered.map(item => item.replyId).filter(id => !byReply.has(id)))]
    for (const replyId of otherReplies) byReply.set(replyId, new Set())
    for (const step of await readChatProgramMemorySteps(db, source, otherReplies)) {
      if (offered.some(item => item.id === step.id) && await chatProgramMemorySourcesCurrent(db, source, step, signal))
        byReply.get(step.replyId)!.add(step.id)
    }
    for (const item of offered) if (!byReply.get(item.replyId)?.has(item.id)) {
      replies.add(item.replyId)
      steps.add(item.id)
    }
    return { replies, steps }
  }
  const withheldPrograms = await readWithheldProgramSources(delta, input.signal)
  const built = buildChatMemoryPassRequest({ source, reply, wire: snapshot, backgroundOwnerMessage, authorizedSource: input.authorizedSource,
    recentMessages, candidateEnvelope: input.candidateEnvelope, proposalSources: input.proposalSources, programSources, withheldPrograms,
    memoryCommitToolJson: JSON.stringify(compiled[0]), delta, historicalSplit: input.historicalSplit })
  if (input.continuation) {
    // All accepted-entry content is evidence. Use the already redacted result copies.
    const accepted = JSON.stringify(redactSensitiveForPersistence({ entries: input.continuation.accepted }))
      .replaceAll('<', '\\u003c')
    const neutralized = neutralizeServerEnvelopes(accepted)
    const sourceFingerprint = createHash('sha256').update(JSON.stringify([
      'chat.memory_pass', source.sourceRunId, 'accepted_entries', input.continuation.page,
    ])).digest('hex')
    const audits = (built.envelopeAudits ??= [])
    neutralized.neutralizations.forEach(({ prefix }, ordinal) =>
      audits.push({ sourceFingerprint, ordinal, prefix, provenance: 'unknown' }))
    built.messages.push(
      { role: 'assistant', content: [{ type: 'text', text: neutralized.text }] },
      { role: 'user', content: [{ type: 'text', text: NEXT_PAGE + ' Use a unique ref for each new entry, including across pages.' }] },
    )
  }
  if (input.correction) {
    // Refused entries are evidence of the model's own call, carried like accepted ones.
    const refused = neutralizeServerEnvelopes(JSON.stringify(redactSensitiveForPersistence({ not_saved: input.correction.rejected }))
      .replaceAll('<', '\\u003c'))
    const sourceFingerprint = createHash('sha256').update(JSON.stringify(['chat.memory_pass', source.sourceRunId, 'refused_entries'])).digest('hex')
    const audits = (built.envelopeAudits ??= [])
    refused.neutralizations.forEach(({ prefix }, ordinal) =>
      audits.push({ sourceFingerprint, ordinal, prefix, provenance: 'unknown' }))
    built.messages.push(
      { role: 'assistant', content: [{ type: 'text', text: refused.text }] },
      { role: 'user', content: [{ type: 'text', text: CORRECTION }] },
    )
  }
  if (input.schemaRejectionFields?.includes(EXACTLY_ONE_NATIVE_MEMORY_COMMIT)) {
    built.messages.push({ role: 'user', content: [{ type: 'text', text:
      `SCHEMA_INVALID: ${EXACTLY_ONE_NATIVE_MEMORY_COMMIT}. The previous response produced no accepted proposal. ` +
      'Use the native memory_commit function exactly once with the proposals supported by the supplied sources. ' +
      'If there are no proposals for this call, still invoke memory_commit once with {"entries":[]}. ' +
      'Put the JSON in the function arguments and leave the assistant text empty.',
    }] })
  }
  // Persist once before any dispatch; retries and schema repair reuse this private
  // projection. The existing writer deduplicates occurrences and never stores text.
  if (built.envelopeAudits?.length) await db.transaction().execute(trx =>
    persistEnvelopeNeutralizationInterventions(trx, { tenantId: source.tenantId,
      sessionId: source.sessionId, runId: input.runId, audits: built.envelopeAudits! }))
  const privateBuild = modelChanged && built.wire && !rebuildPrimary ? { ...built, wire: { ...built.wire,
    model: profile.capability.nativeModel ?? profile.profile.model } } : built
  const images = source.backgroundCheckpointId ? [] : await authorizeImages(db, source, snapshot, built.deltaImages)
  // The rebuild keeps the frozen transcript, so its image carriers need the same access check.
  const transcriptImages = rebuildPrimary && built.transcript?.messages_json.some(message => message.images.length)
    ? await authorizeImages(db, source, snapshot) : images
  if (built.deltaImages?.length) {
    const carrier = built.messages[0]
    if (carrier?.role !== 'user') throw new Error('MEMORY_PASS_DELTA_IMAGE_CARRIER_INVALID')
    for (const image of images) {
      if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(image.mediaType))
        throw new Error('CHAT_IMAGE_ACCESS_OR_VERSION_UNAVAILABLE')
      carrier.content.push({ type: 'image', media_type: image.mediaType as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp', data: image.base64 })
    }
  }
  const pageIdentity = input.continuation
    ? `:page-${input.continuation.page}${input.continuation.schemaRetry ? ':schema-retry' : ''}`
    : input.correction ? ':correction' : ''
  const runtimeContext: SaraToolRuntimeContext = { tenant_id: source.tenantId, user_id: source.requestedByUserId,
    thread_id: source.threadId, run_id: input.runId, trace_id: input.runId,
    runtime_key: 'canonical_agent.chat', lane: 'chat', metadata: {
      workload: 'chat.memory_pass', session_id: source.sessionId, message_id: source.userMessageId,
      source_entity_type: 'chat_turn', source_entity_id: source.turnId, origin_run_id: source.sourceRunId,
      chat_turn_id: source.turnId, reply_message_id: source.ownerFeedbackNoReply ? null : source.replyMessageId,
      accounting_label: 'chat-memory-pass', logical_request_id: `chat-memory-pass:${source.turnId}${source.splitHistorical ? `:split_historical:${source.sourceRunId}` : ''}${source.compactionId ? `:compaction:${source.compactionId}` : ''}${source.recoveryAttempt ? `:recovery:${source.recoveryAttempt}` : ''}${source.backgroundCheckpointId ? `:background:${source.backgroundCheckpointId}` : ''}:attempt-${input.attempt ?? 1}${pageIdentity}`,
    } }
  const makeRequest = (binding: ProviderBinding, selection: string | undefined, rebuild: boolean, tapeImages = transcriptImages) => {
    let messages = built.messages
    const native = memoryPassTranscriptIsNative(built, binding.profile.capability.protocol)
    // A pass without the source wire is lean: its messages already carry the whole policy for any binding.
    if (rebuild && built.mode !== 'lean') {
      // Only the frozen policy is replaced; the frozen transcript below stays byte-identical.
      if (!built.wire || !built.rebuildSystemPrompt) throw new Error('MEMORY_PASS_MODEL_PROTOCOL_CHANGED')
      const system: SaraModelMessage = { role: 'system', content: [{ type: 'text', text: built.rebuildSystemPrompt }] }
      messages = [system, ...(native ? [] : readableMemoryPassTranscript(built, tapeImages)), ...messages]
    }
    const request = binding.adapter.buildInitialRequest({ profile: binding.profile, messages, tools,
      tool_mode: 'required', runtime_context: runtimeContext })
    request.provider = binding.profile.capability.provider
    if (selection) request.selection_model = selection
    return {
      messages,
      request: forceMemoryCommit(!rebuild ? applyChatMemoryPassPrefix(request, privateBuild, images)
        : native ? prependChatMemoryPassTranscript(request, built, tapeImages) : request, binding.profile),
    }
  }
  let answeredWith: ProviderBinding = { profile, adapter }
  const primary = makeRequest(answeredWith, selectionModel, rebuildPrimary)
  let answeredMessages = primary.messages
  let answeredSnapshotSha256 = primary.request.chatWire ? built.snapshotSha256 : null
  let failedOverFrom: ChatAnswerDispatch['failedOverFrom'] = null
  // The workspace's fallback model takes over like for any other work. Only a full native tape that cannot
  // be rebuilt from authorized sources stays with its own provider: no other serializer can read it.
  const requestedFallback = !built.wire || built.rebuildSystemPrompt
    ? await resolveWorkspaceFallbackModel(source.tenantId) : null
  const failover = requestedFallback
    ? await createProfileFailoverPlan({
      requestedFallbackModel: requestedFallback, profile, hasTools: true,
      buildRequest: async binding => {
        const maximum = binding.profile.capability.maxOutputTokens ?? (await runtimeResolver.resolveCredentialForModel({
          tenantId: source.tenantId, userId: source.requestedByUserId, model: requestedFallback,
          credentialMode: 'transport' })).modelMaxOutputTokens ?? undefined
        const rebound = { ...binding, profile: prepareToolProfile(binding.profile, maximum) }
        // The frozen transcript goes along, so its pictures need the access check here as well.
        const tapeImages = built.transcript?.messages_json.some(message => message.images.length)
          ? await authorizeImages(db, source, snapshot) : images
        const rebuilt = makeRequest(rebound, rebound.profile.profile.model, Boolean(built.wire), tapeImages)
        answeredWith = rebound
        answeredMessages = rebuilt.messages
        answeredSnapshotSha256 = null
        return rebuilt.request
      },
      onFailover: info => {
        failedOverFrom = { model: info.primaryModel, model_id: profile.profile.model,
          reason: info.reason, http_status: info.httpStatus }
        logProviderFailover({ runtime_context: runtimeContext, workload: 'chat.memory_pass', info })
      },
    }) : null
  const controller = new AbortController()
  const abort = () => controller.abort(input.signal?.reason)
  input.signal?.addEventListener('abort', abort, { once: true })
  if (input.signal?.aborted) abort()
  const dispatcher = createProviderClientDispatcher({}, input.onRequest ? async capture => {
    await input.onRequest!(memoryPassRequestEvidence(capture, { attempt: input.attempt ?? 1,
      protocol: answeredWith.profile.capability.protocol, snapshotSha256: answeredSnapshotSha256 }))
  } : undefined)
  let providerStarted = false
  try {
    // The reservation grants one request at a time. The executor owns page and schema retries.
    controller.signal.throwIfAborted()
    const checkSources = async () => {
      const fresh = input.delta && delta ? await revalidateChatMemoryPassDelta(db, source, input.delta, controller.signal, offeredAnswers) : undefined
      if (fresh && projectChatMemoryPassDelta(source, fresh).receipt.delta_sha256 !== built.deltaReceipt?.delta_sha256)
        throw new Error('MEMORY_PASS_DELTA_SOURCE_CHANGED')
      input.stopSignal?.throwIfAborted()
      const withheldNow = await readWithheldProgramSources(fresh, controller.signal)
      if ([...withheldNow.replies].some(id => !withheldPrograms.replies.has(id)) ||
          [...withheldNow.steps].some(id => !withheldPrograms.steps.has(id)))
        throw new Error('MEMORY_PASS_DELTA_SOURCE_CHANGED')
    }
    await checkSources()
    providerStarted = true
    input.onPhase?.('provider_started')
    const raw = await dispatcher.call({ providerRequest: primary.request, runtime_context: runtimeContext,
      recheckSource: async () => {
        await checkSources()
        // The passes without a delta read their source in another way; the same reads run again.
        const now = compactionSource ? input.preparedCompactionSource
          ? await compactionSource.revalidatePreCompactionChat(db, source, input.preparedCompactionSource, controller.signal)
          : await compactionSource.readPreCompactionChat(db, source, controller.signal) : null
        if (now && JSON.stringify(now) !== JSON.stringify(recentMessages)) throw new Error('MEMORY_PASS_DELTA_SOURCE_CHANGED')
        if (backgroundOwnerMessage && (await readBackgroundMemoryPassOwnerMessage(db, source)).content !== backgroundOwnerMessage.content)
          throw new Error('MEMORY_PASS_CURRENT_SOURCE_CHANGED')
        if (!input.delta && !now && !backgroundOwnerMessage) await assertPlainSourceUnchanged(db, source, [...recentMessages ?? [], reply])
      },
      ...(failover ? { failover } : {}), signal: controller.signal })
    const response = answeredWith.adapter.parseResponse({ profile: answeredWith.profile, raw_response: raw,
      previous_messages: answeredMessages, runtime_context: runtimeContext })
    const servedCapability = answeredWith.profile.capability
    const usage = { input_tokens: response.usage?.input_tokens, output_tokens: response.usage?.output_tokens,
      cached_input_tokens: cachedInput(raw) }
    if (response.stop_reason === 'length') throw new Error('MEMORY_PASS_OUTPUT_TRUNCATED')
    const proposal = readMemoryPassProposal(response, input.proposalSources && {
      source, sources: input.proposalSources, withheld: withheldPrograms,
    })
    const pageEntries = proposal.argumentsJson.entries as unknown[]
    if (input.continuation) {
      const fields = proposal.invalidEntries?.flatMap(entry => entry.fields) ?? []
      if (proposal.refusedToolCalls.length) fields.push('tool_calls:not_offered')
      const refs = new Set(input.continuation.accepted.map(entry => record(entry).ref))
      pageEntries.forEach((entry, index) => {
        const ref = record(entry).ref
        if (refs.has(ref)) fields.push(`entries.${index}.ref:duplicate`)
        refs.add(ref)
      })
      if (fields.length) throw new MemoryPassSchemaError(fields)
    }
    const rawMemoryCommit = response.tool_calls.find(call => call.name === 'memory_commit')
    const rawEntries = record(rawMemoryCommit?.arguments_json).entries
    const lastPageRawEntryCount = Array.isArray(rawEntries) ? rawEntries.length : 0
    const redacted = redactMemoryPassCredentialEntries(proposal.argumentsJson)
    return { proposals: redacted.argumentsJson, rawArguments: redacted.argumentsJson, commitArguments: proposal.argumentsJson,
      ...(proposal.invalidEntries ? { invalidEntries: proposal.invalidEntries } : {}),
      model: servedCapability.nativeModel ?? answeredWith.profile.profile.model, protocol: servedCapability.protocol, provider: servedCapability.provider,
      usage, lastPageRawEntryCount,
      ...(built.deltaReceipt ? { deltaReceipt: built.deltaReceipt } : {}),
      cacheBoundary: modelChanged || failedOverFrom ? 'model_changed' : built.cacheBoundary, snapshotSha256: answeredSnapshotSha256,
      ...(failedOverFrom ? { failedOverFrom } : {}),
      ...(proposal.refusedToolCalls.length ? { refusedToolCalls: proposal.refusedToolCalls } : {}),
      ...(redacted.count ? { redactedCredentialEntries: redacted.count } : {}),
    }
  } catch (cause) {
    if (!providerStarted) throw cause
    const code = controller.signal.aborted ? 'TIMEOUT' : cause instanceof MemoryPassSchemaError ? 'MEMORY_PASS_SCHEMA_INVALID'
      : cause instanceof Error && cause.message.startsWith('MEMORY_PASS_') ? cause.message : 'PROVIDER_ERROR'
    const error = new ChatMemoryPassProviderError(code, cause)
    if (cause instanceof MemoryPassSchemaError) Object.assign(error, { failureDetail: { fields: cause.fields } })
    throw error
  } finally { input.signal?.removeEventListener('abort', abort) }
}
