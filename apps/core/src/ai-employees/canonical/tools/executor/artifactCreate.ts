import { withChatSender } from '../../../../services/chat/ChatSenderParams'
import { buildChartSource, ChartPipelineError } from '../../../../artifacts/chart/pipeline'
import { createHash } from 'node:crypto'
import { readArtifactSessionReaders } from '../../../../artifacts/readerLineage'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../../../config/database'
import { canonicalReadModelJson } from '../../../../coordination/read-model/ordering'
import { artifactCreateSchema } from '../schemas'
import { artifactCreateSource } from './artifactCreateSource'
import { CanonicalArtifactService, SUPPORTED_OUTPUT_FORMATS } from '../../../../artifacts/service'
import type {
  ArtifactCtx,
  ArtifactErrorCode,
  ArtifactReceipt,
  ArtifactType,
  CreateArtifactInput,
  OutputFormat,
} from '../../../../artifacts/types'
import { ArtifactError } from '../../../../artifacts/types'
import { artifactRevisionSemanticFields } from '../../../../services/chat/chatSemanticMessages'
import { isTerminal as isChatTurnTerminal } from '../../../../services/chat/ChatTurnLifecycleService'
import {
  actingUserRefusalError,
  executionError,
  formatStructuredError,
  formatStructuredErrorWithDerivedRecovery,
  notFoundError,
  resultPayloadString,
  staleSourceError,
  validationError,
} from './errors'
import { validateMermaidSource } from '../../../../artifacts/render/mermaidRenderer'
import { parseDocumentSpec } from '../../../../artifacts/render/documentSpec'
import { buildArtifactDocumentPresentationContract } from '../../../../artifacts/render/artifactSourceContract'
import { parsePresentationSpec } from '../../../../artifacts/render/presentationSpec'
import { ArtifactTemplateService } from '../../../../artifacts/templates/ArtifactTemplateService'
import { ArtifactTemplateError, parsePresentationTemplatePin } from '../../../../artifacts/templates/presentationTemplate'
import { PageService, type PageArtifactPort } from '../../../../artifacts/pages/composition'
import { waitForChatDocumentPdfs } from './documentOutputReadiness'
import { createArtifactPagesStore, type PagesDatabase } from '../../../../artifacts/pages/store'
import {
  PRESENTATION_FIT_MAX_REVISION_ROUNDS,
  PRESENTATION_FIT_REVISION_MARKER,
  countPresentationFitRevisionRounds,
  createPresentationFitPorts,
  gatePresentationSpecForFit,
  type PresentationFitPorts,
} from './artifactCreatePresentationFit'

import { artifactGapSentenceInstruction } from './artifactReadCoverage'
import type { CanonicalAgentExecutorContext, Db } from './shared'
import { CanonicalAgentExecutorRuntimeStoppedError, throwIfExecutorRuntimeStopped } from './shared'

/**
 * `artifact_create` — the PPW-103 model-visible creation capability.
 *
 * Three rules shape this file, and each is a contract clause rather than a preference:
 *
 * 1. **Identity is read, never taken** (ppw-103 §3). The model authors `type`, `title`,
 *    `summary`, the typed `source`, and the requested `outputs` — nothing else. Tenant, owner,
 *    agent, and the causative session/run/step come from the executor's trusted runtime, so the
 *    payload cannot name them at all. A run that acts for no workspace user is refused by the
 *    governed service with `OWNER_CONTEXT_REQUIRED`; there is no agent fallback here either
 *    (ppw-102 identity §5 — the negative precedent `EvidenceReportService.ts:328` is not copied).
 * 2. **One authoritative write route** (ppw-101 source map §11.1, "Verzweigungs-Entscheidung").
 *    This tool is registered with NO `coreEngineIntent`, so `resolveHandlerKind` yields
 *    `canonical_agent_native` and the only writer is `CanonicalArtifactService`. Registering the
 *    intent as well would put a second writer beside it without a shared proof.
 *
 * 3. **Wave 1 opens all five types** (plan PPW rev0001: L04 document, L05 presentation, L06 page
 *    are in scope now — their `done_when` demands creation from chat). The gate mechanism stays:
 *    `ENABLED_ARTIFACT_TYPES` is the rollout seam, and anything outside it is refused here with
 *    `TYPE_DISABLED` before anything is written.
 */

/** The types whose creation is open in Wave 1; the union in `schemas.ts` was always complete (ppw-103 §1). */
const ENABLED_ARTIFACT_TYPES: readonly ArtifactType[] = [
  'chart',
  'diagram',
  'document',
  'presentation',
  'page',
]

/** Concrete correction shapes for the source formats this tool already writes. */
const ARTIFACT_SOURCE_CORRECTION: Record<ArtifactType, string> = {
  chart: 'Use chart_data with the complete data table and intent, or advanced vega_lite_spec with complete inline data.',
  diagram: 'Use mermaid with the complete valid Mermaid source text.',
  document: 'Use spec.blocks with block=heading|paragraph|table|list|figure and their required fields, or spec.sections with markdown.',
  presentation: 'Use spec.slides with the existing presentation.v1 slide kinds and required fields.',
  page: 'Use spec.sections with kind=text and text/markdown; non-text sections must pin artifact_ref and revision_ref.',
}

/**
 * Deterministic card-row id (precedent: `deterministicHandoffMessageId` in
 * EvidenceResearchRunService): the same operation key always maps to the same chat_messages row,
 * so a replayed tool call re-issues the card with `onConflict doNothing` — never a second card
 * (ppw-103 §7 "genau eine Karte mit genau einer unveränderten Revisionsreferenz").
 */
export function deterministicArtifactCardMessageId(operationKey: string): string {
  const digest = createHash('sha256')
    .update(`sara:artifact-revision:card-message:${operationKey}`)
    .digest('hex')
    .split('')
  digest[12] = '4'
  digest[16] = ((Number.parseInt(digest[16]!, 16) & 0x3) | 0x8).toString(16)
  const hex = digest.join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** `artifact_revision.source_kind` DDL vocabulary (V20260928180000:256-257); this writer is an agent. */
const ARTIFACT_SOURCE_KIND_AGENT_CREATED = 'agent_created'

/** ppw-102 identity §2: `source_schema_version` = 1 for the Vega-Lite/Mermaid/versioned-spec sources. */
const ARTIFACT_SOURCE_SCHEMA_VERSION = 1

/** The stable prefix of the operation identity; the identity itself is the durable tool call. */
const ARTIFACT_CREATE_OPERATION_KEY_PREFIX = 'artifact_create'

/** `artifact_relation.from_id` and `causative_tool_call_id` are uuid columns (V20260928180140:151,157). */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The PageService requires the canonical artifact read/write seam so model-created pages use the
 * same owner checks and exact-reference composition as every other page writer.
 */
export type CanonicalArtifactCreatePort = PageArtifactPort

/** The production seam: one governed service over the executor's database handle. */
export function createCanonicalArtifactService(db: Db): CanonicalArtifactCreatePort {
  // The artifact tables are Train-13 and are not in the central `Database` interface yet, which is
  // exactly why the service declares its own module-local Kysely schema (artifacts/types.ts header;
  // CalendarSharingService.ts:91 precedent). Naming the constructor's own parameter type keeps
  // this cast pinned to the published seam instead of a schema interface this slice must not import.
  type ArtifactServiceDatabase = ConstructorParameters<typeof CanonicalArtifactService>[0]
  return new CanonicalArtifactService(db as unknown as ArtifactServiceDatabase)
}

/**
 * The canonical operation identity: the durable tool call of this exact execution (ppw-102
 * identity §6, ppw-103 §6). Built ONLY from trusted runtime fields, and namespaced by session and
 * run because a provider's `tool_call_id` is unique per call, not across a tenant's key space
 * (`artifact_render_operation_tenant_idempotency_unique`, V20260928180320:104-105).
 */
export function canonicalArtifactCreateOperationKey(input: {
  sessionId: string
  runId: string
  toolCallId: string
}): string {
  return [
    ARTIFACT_CREATE_OPERATION_KEY_PREFIX,
    input.sessionId,
    input.runId,
    input.toolCallId,
  ].join(':')
}

/** One card writer for creation and delivery-only recovery; caller-owned transactions are retained. */
export async function persistCanonicalArtifactCard(input: {
  db: Db | Transaction<Database>
  tenantId: string
  runtime: NonNullable<CanonicalAgentExecutorContext['input']['runtime']>
  receipt: ArtifactReceipt
  operationKey: string
  ensureRuntimeActive?: () => Promise<void>
  /** A verified terminal job promotes its existing card, rather than asking a model to deliver it. */
  completion?: { title: string; slideCount: number | null; partial: boolean }
}): Promise<ArtifactReceipt> {
  const { db, runtime, receipt, operationKey } = input
  const threadId = runtime.chatThreadId
  if (!threadId) return receipt
  let authorityRefused = false
  const persist = async (writer: Db | Transaction<Database>): Promise<void> => {
    if (runtime.chatTurnId) {
      const turn = await writer
        .selectFrom('chat_turn')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', runtime.chatTurnId)
        .forNoKeyUpdate()
        .executeTakeFirst()
      if (
        !turn ||
        turn.thread_id !== threadId ||
        turn.final_message_id ||
        isChatTurnTerminal(turn.status) ||
        turn.active_run_id !== runtime.runId ||
        turn.agent_session_id !== runtime.sessionId
      ) {
        authorityRefused = true
        throw new CanonicalAgentExecutorRuntimeStoppedError(
          'Chat turn no longer authorizes this artifact card.'
        )
      }
      try {
        await input.ensureRuntimeActive?.()
      } catch (error) {
        authorityRefused = true
        throw error
      }
    }
    const fields = artifactRevisionSemanticFields({
      artifactRef: receipt.artifact_ref, revisionRef: receipt.revision_ref,
      state: receipt.state, operationRef: receipt.operation_ref,
    })
    if (input.completion) fields.message_params = {
      ...fields.message_params,
      presentation_title: input.completion.title,
      ...(input.completion.slideCount === null ? {} : { presentation_slide_count: input.completion.slideCount }),
      presentation_partial: input.completion.partial,
    }
    const insert = writer
      .insertInto('chat_messages')
      .values({
        id: deterministicArtifactCardMessageId(operationKey),
        thread_id: threadId,
        role: 'system',
        content: null,
        reasoning_content: null,
        used_snippets: null,
        sources: null,
        ...fields,
        message_params: withChatSender(fields.message_params, { class: 'machine' }),
        agent_session_id: null,
        agent_session_run_id: null,
        ...(runtime.chatTurnId ? { chat_turn_id: runtime.chatTurnId } : {}),
        created_at: new Date(),
      })
    if (input.completion) {
      // The operation identity may only promote its own card in its original conversation.
      // A promote that matches no card is a completed delivery for the caller (the card may
      // never have been posted); it must not surface as a RETURNING error, which would make
      // the terminal job retry its notification at every sweep tick.
      await insert.onConflict(conflict => conflict.column('id').doUpdateSet(fields)
        .where('chat_messages.thread_id', '=', threadId)
        .where('chat_messages.semantic_type', '=', 'artifact_revision')
        .where(sql<string>`chat_messages.message_params ->> 'artifact_revision_ref'`, '=', receipt.revision_ref))
        .returning('id').executeTakeFirst()
    } else {
      await insert.onConflict(conflict => conflict.column('id').doNothing()).execute()
    }
  }
  try {
    if (runtime.chatTurnId && !db.isTransaction) {
      await db.transaction().execute(persist)
    } else {
      await persist(db)
    }
    return {
      ...receipt,
      warnings: receipt.warnings.filter((warning) => warning.code !== 'CARD_PERSIST_FAILED'),
    }
  } catch (error) {
    if (authorityRefused || input.completion) throw error
    return {
      ...receipt,
      warnings: [
        ...receipt.warnings.filter((warning) => warning.code !== 'CARD_PERSIST_FAILED'),
        {
          code: 'CARD_PERSIST_FAILED',
          message:
            'The artifact was created, but its chat card could not be persisted; the receipt remains authoritative.',
        },
      ],
    }
  }
}

/**
 * The request fingerprint: `sha256(JCS{type,title,source,outputs})` (ppw-102 identity §6).
 *
 * The canonicalizer is the repository's own RFC 8785 implementation
 * (`coordination/read-model/ordering.ts`: keys sorted by UTF-16 code units, array order preserved,
 * JSON-invalid values fail closed) — the same one the artifact service wraps, so the transport
 * fingerprint and the stored source digest cannot drift apart.
 */
export function canonicalArtifactCreateRequestFingerprint(request: {
  type: ArtifactType
  title: string
  source: unknown
  outputs: readonly OutputFormat[]
}): string {
  const canonical = canonicalReadModelJson({
    type: request.type,
    title: request.title,
    source: request.source,
    outputs: request.outputs,
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/**
 * Requested formats, deduplicated in first-seen order — the normalization the governed service
 * applies before it re-derives its own copy of the fingerprint (`validateOutputs`). Feeding the
 * service a differently-ordered or duplicated array while hashing the raw one would answer a
 * correct caller with `SOURCE_INVALID`, so both sides hash the same normalized request.
 */
export function normalizeArtifactCreateOutputs(
  requested: readonly OutputFormat[] | undefined
): OutputFormat[] {
  const deduped: OutputFormat[] = []
  for (const format of requested ?? []) {
    if (!deduped.includes(format)) deduped.push(format)
  }
  return deduped
}

const REQUIRED_PRESENTATION_OUTPUTS = ['pdf', 'pptx'] as const

const DEFAULT_ARTIFACT_CREATE_OUTPUTS: Partial<Record<ArtifactType, readonly OutputFormat[]>> = {
  document: ['pdf', 'docx'],
}

/**
 * The message-part binding the governed service persists as its `artifact_relation` edge inside
 * the creation transaction — the durable dedupe identity (message/turn, tool call, revision) that
 * ppw-103 §7 requires BEFORE delivery and that survives a lost SSE stream.
 *
 * Both ends are uuid columns and only the runtime can name them: `chat_turn.id` is the message/turn
 * element of the triple, and `agent_session_step.id` is the persisted identity of THIS tool call —
 * `agent_session_step` is unique on `(run_id, tool_call_id)` while the provider's own
 * `tool_call_id` is an opaque string such as `call_9f2…`, which a uuid column cannot hold
 * (schema-v1/schema.sql:8763-8789, V20260928180140:151-166). With no turn, no durable step row, or
 * no uuid-shaped pair there is no provable edge; the creation then still returns its receipt,
 * because the edge is what a later projection reads, not a precondition for the artifact existing.
 *
 * `chat_message_attachments` is deliberately NOT the carrier: its `type` CHECK is closed at
 * `('run','evidence_research','asset')` (schema-v1/schema.sql:13992) and ppw-102 identity §4 rules
 * the DROP+ADD on a live table out of this train — the mapping card names `artifact_relation` as
 * the only place the triple is establishable (ppw-102-v1-mapping.md §2 "Relation").
 */
function artifactDeliveryBinding(
  runtime: CanonicalAgentExecutorContext['input']['runtime']
): CreateArtifactInput['delivery_binding'] {
  const messagePartId = runtime?.chatTurnId ?? null
  const causativeToolCallId = runtime?.stepId ?? null
  if (!messagePartId || !causativeToolCallId) return undefined
  if (!UUID_PATTERN.test(messagePartId) || !UUID_PATTERN.test(causativeToolCallId)) {
    return undefined
  }
  return { message_part_id: messagePartId, causative_tool_call_id: causativeToolCallId }
}

/**
 * The governed service's error set (ppw-103 §5) projected onto the canonical executor envelope.
 *
 * The spec codes are not members of `StructuredToolErrorCode`, and widening that closed union is a
 * contracts change outside this slice — so the envelope keeps a canonical code while
 * `detected.artifact_error_code` carries the spec code verbatim, exactly the `broker_error_code`
 * pattern `toolBrokerTools.ts:114` established for a foreign taxonomy. The retry flags say what a
 * model can actually do: a source, size, or format problem is model-correctable; a rollout gate, a
 * missing principal, and an idempotency conflict are not.
 */
function artifactErrorResult(input: {
  code: ArtifactErrorCode
  message: string
  details?: Record<string, unknown>
}): string {
  const detected = {
    tool_name: 'artifact_create',
    artifact_error_code: input.code,
    ...(input.details ?? {}),
  }

  switch (input.code) {
    case 'TYPE_DISABLED':
      return formatStructuredErrorWithDerivedRecovery({
        error_code: 'POLICY_DENIED',
        message: input.message,
        detected,
        recovery_code: 'runtime_alternative_required',
        runtime_retryable: false,
        planner_retryable: false,
      })
    case 'OWNER_CONTEXT_REQUIRED':
      return actingUserRefusalError(input.message, detected)
    case 'IDEMPOTENCY_CONFLICT':
      return formatStructuredError({
        error_code: 'OCC_ERROR',
        message: input.message,
        detected,
        recovery: {
          strategy: 'repeat_the_exact_request_or_use_a_new_tool_call',
        },
        runtime_retryable: false,
        planner_retryable: false,
      })
    case 'SOURCE_INVALID':
    case 'PAYLOAD_LIMIT':
    case 'OUTPUT_UNSUPPORTED':
      return validationError(`${input.code}: ${input.message}`, detected)
    case 'REFERENCE_NOT_ACCESSIBLE':
      return notFoundError(input.message)
    case 'SOURCE_VERSION_CONFLICT':
      return staleSourceError(input.message)
    default:
      return executionError(input.message, detected)
  }
}

/**
 * The template pin a new presentation revision stores (`<key>@<version>`): the named template,
 * else the tenant's current `business`. The pin is what keeps the deck re-rendering with the
 * version it was created with after the template is edited.
 */
export type PresentationTemplatePinner = (
  db: Db,
  tenantId: string,
  spec: { template?: string; template_version?: number }
) => Promise<string>

const pinPresentationTemplate: PresentationTemplatePinner = async (db, tenantId, spec) =>
  (
    await new ArtifactTemplateService(db as unknown as Kysely<Database>).pinForNewArtifact(
      tenantId,
      spec
    )
  ).pin

export async function executeCanonicalAgentArtifactCreateTool(
  ctx: CanonicalAgentExecutorContext,
  createService: (db: Db) => CanonicalArtifactCreatePort = createCanonicalArtifactService,
  pinTemplate: PresentationTemplatePinner = pinPresentationTemplate,
  createFitPorts: (db: Db) => PresentationFitPorts = createPresentationFitPorts
): Promise<string | null> {
  const { input } = ctx
  if (input.toolName !== 'artifact_create') return null

  /*
   * The top-level executor already parsed this payload against the same schema
   * (`executor/index.ts:105-116`), and that parse is what makes `parsed.data` trustworthy. Re-parsing
   * it here is not a second validation layer: it is how this handler gets the discriminated variant
   * as a type instead of the `parsed.data: any` the shared context declares.
   */
  const parsed = artifactCreateSchema.safeParse(ctx.parsed.data)
  if (!parsed.success) {
    return validationError(parsed.error.message, { tool_name: 'artifact_create' })
  }
  const payload = parsed.data

  if (!ENABLED_ARTIFACT_TYPES.includes(payload.type)) {
    return artifactErrorResult({
      code: 'TYPE_DISABLED',
      message: `Creating a ${payload.type} artifact is not open in this milestone; ${ENABLED_ARTIFACT_TYPES.join(', ')} creation are.`,
      details: { type: payload.type, enabled_types: [...ENABLED_ARTIFACT_TYPES] },
    })
  }

  const runtime = input.runtime
  const toolCallId = runtime?.toolCallId?.trim() ?? ''
  if (!runtime?.sessionId || !runtime.runId || toolCallId.length === 0) {
    // No durable tool-call identity means no operation key: the render request could be neither
    // reserved, replayed, nor fenced, so nothing is written rather than an unattributable artifact
    // (ppw-103 §6; the service refuses a key-less outputs request for the same reason).
    return artifactErrorResult({
      code: 'IDEMPOTENCY_CONFLICT',
      message:
        'artifact_create requires the durable session, run, and tool-call identity of this execution; nothing was created.',
    })
  }

  // PPW-503: both deck formats are part of a complete presentation; callers cannot weaken the
  // completion contract by explicitly requesting only one.
  const requestedOutputs =
    payload.type === 'presentation'
      ? [...(payload.outputs ?? []), ...REQUIRED_PRESENTATION_OUTPUTS]
      : (payload.outputs ?? DEFAULT_ARTIFACT_CREATE_OUTPUTS[payload.type])
  const supportedOutputs = SUPPORTED_OUTPUT_FORMATS[payload.type]
  const ignoredOutputs = normalizeArtifactCreateOutputs(requestedOutputs)
    .filter(format => !supportedOutputs.includes(format))
  const outputWarnings = ignoredOutputs.map(format => ({
    code: 'OUTPUT_FORMAT_IGNORED',
    message: `The ${payload.type} artifact does not support ${format} export; that format was ignored and will not be produced. Supported exports: ${supportedOutputs.join(', ') || 'none (page view only)'}.`,
  }))
  let outputs = normalizeArtifactCreateOutputs(requestedOutputs)
    .filter(format => supportedOutputs.includes(format))
  let source = artifactCreateSource(payload)
  // Validate before any durable creation or export is queued, using the same closed contracts
  // as the renderers.
  let templatePin: string | undefined
  let chartCounts: { input_rows: number; stored_rows: number } | undefined
  try {
    if (payload.type === 'chart') {
      const preference = input.userId ? await ctx.db.selectFrom('user_preferences').select('ui_locale').where('user_id', '=', input.userId).executeTakeFirst() : undefined
      const chart = await buildChartSource({ chart_data: payload.chart_data, vega_lite_spec: payload.vega_lite_spec, locale: preference?.ui_locale ?? 'de-AT', tenantId: input.tenantId, ownerUserId: input.userId ?? null })
      chart.source.repairs.unshift(...(ctx.argumentRepairs ?? []))
      source = chart.source as unknown as Record<string, unknown>
      chartCounts = { input_rows: chart.inputRows, stored_rows: chart.storedRows }
    } else if (payload.type === 'diagram') {
      await validateMermaidSource(source.mermaid)
    } else if (payload.type === 'document') {
      parseDocumentSpec({ schema: payload.schema, ...(source.spec as Record<string, unknown>) })
    } else if (payload.type === 'presentation') {
      const spec = parsePresentationSpec({ schema: payload.schema, ...(source.spec as Record<string, unknown>) })
      /*
       * The fit gate runs BEFORE `source` and the fingerprint are finalised, and what it returns
       * is what gets stored: overflowing slides are continued onto "(Fortsetzung)" slides by the
       * same deterministic split the audio job uses, so the stored envelope is the REPAIRED spec,
       * not verbatim what the model authored. That is deliberate — storing an unrenderable deck
       * produced `state: failed / CONTENT_OVERFLOW` artifacts the person could never open, and the
       * fingerprint must describe the revision that actually exists. The pin stays revision
       * metadata rather than source. A measurement that cannot run (no browser, timeout) leaves the
       * deck unchanged and lets the renderer decide, so creation is never blocked by it.
       */
      const ports = createFitPorts(ctx.db)
      const gate = await gatePresentationSpecForFit(input.tenantId, spec, {
        ...ports,
        // The executor's injectable pinner stays the authority for WHICH version is pinned; the
        // gate only needs the key/version it already encodes (`<key>@<version>`).
        pinTemplate: async (tenantId, pinSpec) => {
          const pin = await pinTemplate(ctx.db, tenantId, pinSpec)
          const parsedPin = parsePresentationTemplatePin(pin)
          // An unparseable pin violates the pinner's own contract, not the model's: fall back to
          // the real service rather than fabricating a key, so the revision still gets a valid pin.
          return parsedPin === null ? ports.pinTemplate(tenantId, pinSpec) : { ...parsedPin, pin }
        },
      })
      if (gate.kind === 'template_unusable') {
        return artifactErrorResult({
          code: 'SOURCE_INVALID',
          message: gate.message,
          details: gate.details,
        })
      }
      if (gate.kind === 'overflow') {
        /*
         * Nothing divisible is left on the slide, so the model has to author shorter text. Two
         * rules shape the answer:
         *
         * - **The actionable part comes first.** Slides, what to do and the measured capacity of
         *   THIS template lead; the full authoring contract follows and never precedes them. The
         *   contract is ~4,000 characters of schema prose and two JSON call examples, and the run
         *   this was measured on (Demo, `5ecd11ef`) had one 120 s provider turn and one 120 s
         *   no-progress window for the whole correction — burying the instruction behind the
         *   contract spends the budget the correction does not have.
         * - **The loop is bounded.** `PRESENTATION_FIT_MAX_REVISION_ROUNDS` asks are issued per
         *   run, counted from this run's own settled steps; past that the answer is one plain
         *   German sentence for the person and nothing is created.
         *
         * Both answers stay in the recoverable error class the loop continues on
         * (`SCHEMA_VALIDATION_FAILED` with `planner_retryable: true`, `runtime/loop.ts:4961`), so
         * the model always gets the turn it needs — to correct the deck, or to tell the person why
         * it could not.
         */
        const revisionRounds = await countPresentationFitRevisionRounds({
          db: ctx.db,
          tenantId: input.tenantId,
          runId: runtime.runId,
          stepId: runtime.stepId ?? null,
        })
        const slidesText = gate.slides.join(', ')
        const oneSlide = gate.slides.length === 1
        if (revisionRounds >= PRESENTATION_FIT_MAX_REVISION_ROUNDS) {
          return formatStructuredError({
            error_code: 'SCHEMA_VALIDATION_FAILED',
            message:
              `Die Präsentation wurde nicht erstellt: ` +
              `${oneSlide ? `Folie ${slidesText} ist` : `Die Folien ${slidesText} sind`} auch nach ` +
              `${PRESENTATION_FIT_MAX_REVISION_ROUNDS} Korrekturrunden zu lang für eine Folie und ` +
              `${oneSlide ? 'lässt' : 'lassen'} sich nicht weiter aufteilen ` +
              `(Vorlage "${gate.template}"). Sage der Person, dass sie den Text ` +
              `${oneSlide ? `auf Folie ${slidesText}` : `auf den Folien ${slidesText}`} kürzen soll, ` +
              `und rufe artifact_create für diese Präsentation nicht erneut auf.`,
            detected: {
              tool_name: 'artifact_create',
              artifact_error_code: 'SOURCE_INVALID',
              template: gate.template,
              slides: gate.slides,
              revision_rounds: revisionRounds,
            },
            corrective_action:
              'Do not call artifact_create again for this deck. Tell the person which slide is too long and ask them for shorter text.',
            runtime_retryable: false,
            planner_retryable: true,
          })
        }
        return artifactErrorResult({
          code: 'SOURCE_INVALID',
          message:
            `Presentation does not fit the template "${gate.template}": ` +
            `${oneSlide ? 'slide' : 'slides'} ${slidesText} ` +
            `still ${oneSlide ? 'overflows' : 'overflow'} after continuation slides were added, ` +
            `and nothing is left to move. Shorten the text on ${oneSlide ? 'that slide' : 'those slides'} ` +
            `and call artifact_create again with the complete deck; nothing was created.` +
            (gate.capacity === null ? '' : ` ${gate.capacity}`) +
            `\n\n${buildArtifactDocumentPresentationContract()}`,
          details: {
            template: gate.template,
            slides: gate.slides,
            [PRESENTATION_FIT_REVISION_MARKER]: true,
            revision_round: revisionRounds + 1,
            revision_rounds_left: PRESENTATION_FIT_MAX_REVISION_ROUNDS - (revisionRounds + 1),
            ...(gate.capacity === null ? {} : { capacity: gate.capacity }),
          },
        })
      }
      templatePin = gate.pin
      // Persist every change made by the shared fit repair, not only added continuation slides.
      // A title-only repair can move a clause into the existing body without adding a slide; if we
      // keep the authored spec in that case, the renderer receives the very overflow the gate
      // already repaired. Structurally unchanged specs retain the original envelope and fingerprint.
      if (
        gate.continuation_slides > 0 ||
        JSON.stringify(gate.spec.slides) !== JSON.stringify(spec.slides)
      ) {
        const { schema: _repairedSchema, ...repairedSpec } = gate.spec as Record<string, unknown> & {
          schema?: unknown
        }
        source = { schema: payload.schema, spec: repairedSpec }
      }
    }
  } catch (error) {
    if (error instanceof ChartPipelineError) {
      const base = JSON.parse(formatStructuredError({ error_code: error.error_code, message: error.message, runtime_retryable: false, planner_retryable: true }))
      return resultPayloadString({ ...base, field: error.field, received: error.received, expected: error.expected, hint: error.hint })
    }
    if (error instanceof ArtifactTemplateError) {
      return artifactErrorResult({
        code: 'SOURCE_INVALID',
        message: `${error.message} Correct only the invalid ${payload.type} source fields: ${ARTIFACT_SOURCE_CORRECTION[payload.type]} Retry artifact_create with the same authored content.`,
        details: { ...error.details, type: payload.type },
      })
    }
    if (error instanceof ArtifactError) {
      return artifactErrorResult({
        code: error.code,
        message: error.code === 'SOURCE_INVALID'
          ? `${error.message} Correct only the invalid ${payload.type} source fields: ${ARTIFACT_SOURCE_CORRECTION[payload.type]} Retry artifact_create with the same authored content.`
          : error.message,
        details: { ...error.details, type: payload.type },
      })
    }
    throw error
  }

  // Trusted principal: `tenantId`/`agentId`/`userId` are resolved by the runtime for this run
  // (`loop.ts:1821-1828`), never read from the payload. `userId ?? null` keeps "no principal" a
  // distinguishable state instead of silently becoming the agent.
  const artifactCtx: ArtifactCtx = {
    tenant_id: input.tenantId,
    owner_user_id: input.userId ?? null,
    agent_id: input.agentId,
    causative: {
      session_id: runtime.sessionId,
      run_id: runtime.runId,
      step_id: runtime.stepId ?? null,
    },
  }

  let requestFingerprint: string
  try {
    requestFingerprint = canonicalArtifactCreateRequestFingerprint({
      type: payload.type,
      title: payload.title,
      source,
      outputs,
    })
  } catch {
    // The canonicalizer fails closed on a cyclic or non-JSON source; that is a source problem.
    return artifactErrorResult({
      code: 'SOURCE_INVALID',
      message:
        'The typed source is not JSON: cycles, non-finite numbers, or non-plain objects fail closed.',
      details: { type: payload.type },
    })
  }

  const operationKey = canonicalArtifactCreateOperationKey({
    sessionId: runtime.sessionId,
    runId: runtime.runId,
    toolCallId,
  })
  const createInput: CreateArtifactInput = {
    type: payload.type,
    title: payload.title,
    summary: payload.summary,
    source,
    source_kind: ARTIFACT_SOURCE_KIND_AGENT_CREATED,
    source_schema_version: payload.type === 'chart' ? 2 : ARTIFACT_SOURCE_SCHEMA_VERSION,
    outputs,
    idempotency_key: operationKey,
    request_fingerprint: requestFingerprint,
    delivery_binding: artifactDeliveryBinding(runtime),
    read_coverage: runtime.artifactReadCoverage,
    ...(templatePin === undefined ? {} : { template_pin: templatePin }),
  }

  try {
    artifactCtx.session_reader_sources = await readArtifactSessionReaders(ctx.db, {
      tenantId: input.tenantId, sessionId: runtime.sessionId, runId: runtime.runId,
    }, input.referenceStore)
    const artifactService = createService(ctx.db)
    const receipt =
      payload.type === 'page'
        ? (
            await new PageService({
              artifacts: artifactService,
              store: createArtifactPagesStore(ctx.db as unknown as Kysely<PagesDatabase>),
            }).compose(
              {
                spec: source,
                creation: {
                  title: createInput.title,
                  ...(createInput.summary === undefined ? {} : { summary: createInput.summary }),
                  outputs: createInput.outputs ?? [],
                  ...(createInput.idempotency_key === undefined
                    ? {}
                    : { idempotency_key: createInput.idempotency_key }),
                  ...(createInput.request_fingerprint === undefined
                    ? {}
                    : { request_fingerprint: createInput.request_fingerprint }),
                },
                ...(createInput.delivery_binding
                  ? {
                      causation: {
                        message_part_id: createInput.delivery_binding.message_part_id,
                        tool_call_id: createInput.delivery_binding.causative_tool_call_id,
                      },
                    }
                  : {}),
              },
              artifactCtx
            )
          ).receipt
        : await artifactService.createWithFirstRevision(createInput, artifactCtx)
    // Creation already committed. Cancellation must not turn its late card into a delivered reply.
    await throwIfExecutorRuntimeStopped(input)
    // Durable card row (ppw-103 §7): the semantic chat_messages row is what makes the artifact
    // survive reload — the tool stream is ephemeral, the card is not (precedent: evidence-research
    // handoff row in EvidenceResearchRunService). Deterministic id + doNothing keeps replays on
    // exactly one card. A card failure never hides the artifact: the receipt stays authoritative
    // and the warning rides along, fail-visible.
    let receiptForResult = await persistCanonicalArtifactCard({
      db: ctx.db,
      tenantId: input.tenantId,
      runtime,
      receipt: { ...receipt, warnings: [...receipt.warnings, ...outputWarnings] },
      operationKey,
      ensureRuntimeActive: () => throwIfExecutorRuntimeStopped(input),
    })
    if (payload.type === 'document' && runtime.chatTurnId &&
        receiptForResult.outputs.some(output => output.format === 'pdf' && output.state !== 'ready')) {
      // Keep the queued card visible, but give the model current facts BEFORE it authors the
      // final reply. Waiting only in chat_message_create left already-authored "in progress"
      // prose stale. The same keyed create takes the existing read-only idempotency replay path;
      // it projects live output states without another artifact, render operation or card.
      await waitForChatDocumentPdfs(ctx)
      const current = await artifactService.createWithFirstRevision(createInput, artifactCtx)
      await throwIfExecutorRuntimeStopped(input)
      receiptForResult = { ...receiptForResult, state: current.state, outputs: current.outputs }
    }
    const gapInstruction = artifactGapSentenceInstruction(runtime.artifactReadCoverage)
    return resultPayloadString({
      schema: 'sara.artifact-receipt.v1',
      ...(chartCounts ? { chart_data: chartCounts, repairs: source.repairs } : {}),
      receipt: receiptForResult,
      ...(gapInstruction ? { read_gaps: runtime.artifactReadCoverage!.gaps.map(({ source_scope, reason }) => ({ source_scope, reason })), instruction: gapInstruction } : {}),
      message_part: {
        type: 'artifact',
        artifact_ref: receiptForResult.artifact_ref,
        revision_ref: receiptForResult.revision_ref,
        operation_ref: receiptForResult.operation_ref,
      } satisfies ArtifactReceiptMessagePart,
    })
  } catch (error) {
    if (error instanceof ArtifactError) {
      return artifactErrorResult({
        code: error.code,
        message: error.code === 'SOURCE_INVALID'
          ? `${error.message} Correct only the invalid ${payload.type} source fields: ${ARTIFACT_SOURCE_CORRECTION[payload.type]} Retry artifact_create with the same authored content.`
          : error.message,
        details: { ...error.details, type: payload.type },
      })
    }
    throw error
  }
}

/** The durable typed message part of ppw-103 §7 — exactly one artifact, one unchanged revision. */
interface ArtifactReceiptMessagePart {
  type: 'artifact'
  artifact_ref: string
  revision_ref: string
  operation_ref: string | null
}
