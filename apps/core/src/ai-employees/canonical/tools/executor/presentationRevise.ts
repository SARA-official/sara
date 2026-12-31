import type { Kysely } from 'kysely'
import type { Database } from '../../../../config/database'
import { CanonicalArtifactService } from '../../../../artifacts/service'
import { createArtifactRenderOperation } from '../../../../artifacts/worker/renderPersistence'
import { ArtifactTemplateService } from '../../../../artifacts/templates/ArtifactTemplateService'
import { parsePresentationTemplatePin, resolveTemplateFit } from '../../../../artifacts/templates/presentationTemplate'
import { parsePresentationSpec } from '../../../../artifacts/render/presentationSpec'
import {
  AUDIO_PRESENTATION_FIT_MODEL_REPAIR_ATTEMPTS,
  buildPresentationOutline,
  type OutlineIncomplete,
} from '../../../../services/audio-presentation/audioPresentationOutline'
import {
  PRESENTATION_MAX_CONTENT_SLIDES,
  presentationContentCountInstruction,
  presentationContentCountProblem,
  presentationCountAssumption,
  presentationSlideCounts,
  readPresentationCondensedContent,
} from '../../../../services/audio-presentation/presentationSource'
import { createOutlineModel } from '../../../../services/audio-presentation/audioPresentationOutlineModel'
import { condenseOverflowingSlides } from '../../../../services/audio-presentation/audioPresentationFit'
import { estimateTextTokensConservative } from '../../runtime/contextBudget'
import { audioPresentationSettingsService } from '../../../../services/AudioPresentationSettingsService'
import {
  createPresentationFitPorts,
  gatePresentationSpecForFit,
  type PresentationFitGateResult,
} from './artifactCreatePresentationFit'
import {
  canonicalArtifactCreateRequestFingerprint,
  canonicalArtifactCreateOperationKey,
  createCanonicalArtifactService,
  persistCanonicalArtifactCard,
} from './artifactCreate'
import { presentationReviseSchema } from '../schemas'
import {
  actingUserRefusalError,
  notFoundError,
  resultPayloadString,
  validationError,
} from './errors'
import type { CanonicalAgentExecutorContext, Db } from './shared'

const OUTPUTS = ['pdf', 'pptx'] as const

type RevisionSourcePort = Pick<
  Awaited<ReturnType<typeof import('../../../../services/audio-presentation/audioPresentationRuntime').getAudioPresentationService>>,
  'revisionSource'
>

async function defaultRevisionSourceService(): Promise<RevisionSourcePort> {
  const { getAudioPresentationService } =
    await import('../../../../services/audio-presentation/audioPresentationRuntime')
  return getAudioPresentationService()
}

export function transcriptFromTrace(trace: unknown): string | null {
  if (!trace || typeof trace !== 'object' || !('requests' in trace)) return null
  const requests = (trace as { requests?: unknown }).requests
  if (!Array.isArray(requests)) return null
  const factsSources: string[] = []
  for (const raw of requests) {
    if (!raw || typeof raw !== 'object') continue
    const entry = raw as { purpose?: unknown; user?: unknown }
    if (entry.purpose !== 'facts' || typeof entry.user !== 'string') continue
    const match = /<transcript>\s*([\s\S]*?)\s*<\/transcript>/.exec(entry.user)
    if (!match) continue
    const lines = match[1]!
      .split('\n')
      .map((line) => line.replace(/^S\d+(?:\s+\[[^\]]+\])?:\s*/, '').trim())
      .filter(Boolean)
    if (lines.length) factsSources.push(lines.join('\n'))
  }
  if (factsSources.length) {
    return factsSources.every((source) => source === factsSources[0]) ? factsSources[0]! : null
  }

  const parts = new Map<number, string>()
  let partCount: number | null = null
  for (const raw of requests) {
    if (!raw || typeof raw !== 'object') continue
    const entry = raw as { purpose?: unknown; user?: unknown }
    if (entry.purpose !== 'summary' || typeof entry.user !== 'string') continue
    const match = /^Part (\d+) of (\d+) of the (transcript of the recording|source text) [^\n]*:\n\n([\s\S]+)$/.exec(entry.user)
    if (!match) continue
    const index = Number(match[1])
    const count = Number(match[2])
    if (!Number.isSafeInteger(index) || !Number.isSafeInteger(count) || index < 1 || index > count) return null
    if (partCount !== null && partCount !== count) return null
    partCount = count
    const rawContent = match[4]!.trim()
    const content = match[3] === 'source text'
      ? rawContent.split('\n').map((line) => line.replace(/^S\d+:\s*/, '')).join('\n')
      : rawContent
    const existing = parts.get(index)
    if (existing !== undefined && existing !== content) return null
    parts.set(index, content)
  }
  if (!partCount || parts.size !== partCount) return null
  const ordered: string[] = []
  for (let index = 1; index <= partCount; index += 1) {
    const part = parts.get(index)
    if (!part) return null
    ordered.push(part)
  }
  return ordered.join('\n')
}

function artifactContext(ctx: CanonicalAgentExecutorContext) {
  const { input } = ctx
  return {
    tenant_id: input.tenantId,
    owner_user_id: input.userId ?? null,
    agent_id: input.agentId,
    causative: {
      session_id: input.runtime?.sessionId ?? null,
      run_id: input.runtime?.runId ?? null,
      step_id: input.runtime?.stepId ?? null,
    },
  }
}

export async function executeCanonicalAgentPresentationReviseTool(
  ctx: CanonicalAgentExecutorContext,
  getSourceService: () => Promise<RevisionSourcePort> = defaultRevisionSourceService,
  createArtifactService: (db: Db) => Pick<CanonicalArtifactService, 'resolve' | 'appendRevision'> =
    createCanonicalArtifactService as never
): Promise<string | null> {
  const { input } = ctx
  if (input.toolName !== 'presentation_revise') return null
  const parsed = presentationReviseSchema.safeParse(ctx.parsed.data)
  if (!parsed.success) return validationError(parsed.error.message, { tool_name: 'presentation_revise' })
  if (!input.userId) {
    return actingUserRefusalError(
      'Eine Präsentation kann nur mit dem Zugriff einer angemeldeten Person geändert werden; dieser Lauf handelt für keine Person.',
      { tool_name: 'presentation_revise' }
    )
  }
  const runtime = input.runtime
  if (!runtime?.chatThreadId || !runtime.sessionId || !runtime.runId || !runtime.toolCallId) {
    return validationError('presentation_revise requires an active conversation and durable tool-call identity.')
  }

  const payload = parsed.data
  const artifactService = createArtifactService(ctx.db)
  const context = artifactContext(ctx)
  try {
    const artifact = await artifactService.resolve(payload.artifact_id, context)
    if (artifact.artifact_type !== 'presentation') {
      return notFoundError('Diese Präsentation wurde in dieser Unterhaltung nicht gefunden.')
    }
    const sourceEnvelope = artifact.current_revision.source_json
    // Stored revisions retain the creation envelope; use the render path's canonical projection.
    const { normalizeRenderSource } = await import('../../../../artifacts/worker/artifactRenderExecutor')
    const currentSpec = parsePresentationSpec(normalizeRenderSource('presentation', sourceEnvelope))
    const sourceService = await getSourceService()
    const pipeline = await sourceService.revisionSource({
      tenantId: input.tenantId,
      userId: input.userId,
      conversationId: runtime.chatThreadId,
      artifactRef: artifact.public_id,
    })
    const previousCount = sourceEnvelope && typeof sourceEnvelope === 'object'
      ? (sourceEnvelope as Record<string, unknown>).requested_content_slide_count : undefined
    if (previousCount !== undefined && (
      typeof previousCount !== 'number' || !Number.isInteger(previousCount) ||
      previousCount < 1 || previousCount > PRESENTATION_MAX_CONTENT_SLIDES
    )) throw new Error('The stored presentation content-slide count is invalid.')
    const requestedContentSlideCount = payload.requested_content_slide_count
      ?? (previousCount as number | undefined) ?? pipeline?.requested_content_slide_count
    const rawPin = await ctx.db
      .selectFrom('artifact_revision' as never)
      .select('template_pin' as never)
      .where('tenant_id' as never, '=', input.tenantId as never)
      .where('id' as never, '=', artifact.current_revision.id as never)
      .executeTakeFirst() as { template_pin?: string | null } | undefined
    const templates = new ArtifactTemplateService(ctx.db as unknown as Kysely<Database>)
    const currentPin = rawPin?.template_pin ?? pipeline?.template_pin ?? null
    const parsedPin = currentPin ? parsePresentationTemplatePin(currentPin) : null
    if (currentPin && !parsedPin) throw new Error('Stored presentation template pin is invalid.')
    if (!payload.template && !parsedPin) {
      return validationError(
        'Für diese Präsentation ist keine gespeicherte Vorlagenversion hinterlegt. Bitte wähle beim Ändern eine Vorlage aus.',
        { tool_name: 'presentation_revise', template_pin_unavailable: true }
      )
    }
    const selectedPin = payload.template
      ? await templates.pinForNewArtifact(input.tenantId, { template: payload.template })
      : parsedPin
        ? { ...parsedPin, pin: currentPin! }
        : null
    if (!selectedPin) throw new Error('A presentation revision requires a pinned template.')

    let nextSpec: ReturnType<typeof parsePresentationSpec>
    let incomplete: OutlineIncomplete[] = []
    let condensedContent: string[] | null = null
    let condensationDisclosureUnknown = false
    let gate: PresentationFitGateResult | null = null
    const fitPorts = createPresentationFitPorts(ctx.db)
    let grounding: 'verified' | 'summarized' | 'unavailable' = 'verified'
    if (pipeline) {
      const transcript = transcriptFromTrace(pipeline.trace)
      if (!transcript) {
        return validationError(
          'Die gespeicherten Quellen für diese Präsentation sind nicht verfügbar. Ich ändere sie nicht ohne die ursprüngliche Grundlage.',
          { tool_name: 'presentation_revise', revision_source_unavailable: true }
        )
      }
      const template = await templates.resolve({ tenantId: input.tenantId, templatePin: selectedPin.pin })
      const model = createOutlineModel({
        tenantId: input.tenantId,
        userId: input.userId,
        jobId: pipeline.job_id,
        profileKey: pipeline.outline_model_profile,
        thinking: pipeline.outline_thinking as never,
      })
      const outline = await buildPresentationOutline({
        source_kind: pipeline.source.kind,
        transcript: {
          text: transcript,
          status: pipeline.transcript?.status ?? 'complete',
          language: pipeline.transcript?.language ?? null,
          duration_seconds: pipeline.transcript?.duration_seconds ?? null,
          missing_ranges: pipeline.transcript?.missing_ranges ?? [],
        },
        recording_name: pipeline.recording_name,
        template: {
          key: template.key,
          version: template.version,
          ...(template.record.native ? { native: template.record.native } : {}),
          name: template.record.name,
          outline_instruction: template.outline_instruction,
          layout_hints: template.record.layout_hints,
        },
        instruction: `${pipeline.instruction}\n\nRevise the current presentation according to the revision request. Preserve its existing deck title exactly unless the request asks to change it; when a new title is requested, use it exactly as given. Preserve all other content unless the request asks to change it.\n\nRevision request: ${payload.instruction}\n\nCurrent presentation spec to revise: ${JSON.stringify(currentSpec)}`,
        // The model applies rename intent from the full request; an old fixed title would overwrite it.
        title: null,
        language: null,
        focus: payload.instruction,
        ...(requestedContentSlideCount === undefined ? {} : {
          requested_content_slide_count: requestedContentSlideCount,
          ...(template.record.native ? {} : { fit: {
            capacity: () => fitPorts.capacityInstructionFor(template.theme, resolveTemplateFit(template.record)),
            measure: async (spec: ReturnType<typeof parsePresentationSpec>) =>
              (await fitPorts.measure([spec], template.theme, resolveTemplateFit(template.record)))[0] ?? [],
          } }),
        }),
        model,
        estimateTokens: estimateTextTokensConservative,
      })
      incomplete = outline.incomplete ?? []
      condensedContent = outline.info.condensed_content ?? null
      condensationDisclosureUnknown = outline.info.condensation_disclosure_unknown ?? false
      if (outline.info.mode === 'summaries') grounding = 'summarized'
      nextSpec = parsePresentationSpec({
        ...outline.spec,
        template: selectedPin.key,
        template_version: selectedPin.version,
      })
    } else if (artifact.current_revision.source_kind === 'agent_created') {
      const originalRevision = await ctx.db
        .selectFrom('artifact_revision' as never)
        .select(['source_kind', 'revision_number'] as never)
        .where('tenant_id' as never, '=', input.tenantId as never)
        .where('artifact_id' as never, '=', artifact.id as never)
        .orderBy('revision_number' as never, 'asc')
        .limit(1)
        .executeTakeFirst() as { source_kind?: string; revision_number?: string | number | bigint } | undefined
      if (
        originalRevision?.source_kind !== 'agent_created' ||
        String(originalRevision.revision_number) !== '1'
      ) {
        return validationError(
          'Die ursprüngliche Grundlage dieser Präsentation ist nicht verfügbar. Ich ändere sie nicht ohne nachweisbare Herkunft.',
          { tool_name: 'presentation_revise', revision_source_unavailable: true }
        )
      }
      grounding = 'unavailable'
      const effective = await audioPresentationSettingsService.getEffective(input.tenantId)
      const model = createOutlineModel({
        tenantId: input.tenantId,
        userId: input.userId,
        jobId: runtime.toolCallId,
        profileKey: effective.outline_model_profile.value,
        thinking: effective.outline_thinking.value as never,
      })
      const legacyTemplate = requestedContentSlideCount === undefined ? null
        : await templates.resolve({ tenantId: input.tenantId, templatePin: selectedPin.pin })
      const capacity = legacyTemplate
        ? await fitPorts.capacityInstructionFor(legacyTemplate.theme, resolveTemplateFit(legacyTemplate.record))
          .catch(() => null) : null
      const system = 'Revise the supplied presentation.v1 JSON according to the request. Preserve all correct content, change only what is requested, and return one valid presentation.v1 JSON object. No sources or factual claims may be invented. This presentation has no stored source transcript, so do not add source citations or covers.'
        + (requestedContentSlideCount === undefined ? ''
          : ` ${presentationContentCountInstruction(requestedContentSlideCount)}`)
      const user = JSON.stringify({ instruction: payload.instruction, current: currentSpec,
        ...(requestedContentSlideCount === undefined ? {} : {
          requested_content_slide_count: requestedContentSlideCount,
          measured_capacity: capacity,
        }),
      })
      let answer = await model.complete({ purpose: 'outline', json: true, system, user })
      let candidate: ReturnType<typeof parsePresentationSpec> | null = null
      for (let attempt = 0; ; attempt += 1) {
        let problems: string
        let physicallyOverflowing = false
        try {
          const body = answer.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
          const { condensed_content: rawCondensedContent, ...spec } = JSON.parse(body)
          candidate = parsePresentationSpec({ ...spec, template: selectedPin.key, template_version: selectedPin.version })
          if (requestedContentSlideCount === undefined) break
          const problem = presentationContentCountProblem(candidate, requestedContentSlideCount)
          if (problem) throw new Error(problem)
          condensationDisclosureUnknown = rawCondensedContent === undefined
          condensedContent = condensationDisclosureUnknown ? null
            : readPresentationCondensedContent(rawCondensedContent)
          gate = await gatePresentationSpecForFit(input.tenantId, candidate, fitPorts, requestedContentSlideCount + 1)
          if (gate.kind !== 'overflow') break
          physicallyOverflowing = true
          problems = `Slides ${gate.slides.join(', ')} do not fit. Shorten wording and rebalance within exactly ${requestedContentSlideCount} content slides plus the cover. If detail must be condensed, name it in condensed_content. Never add a slide. Capacity: ${gate.capacity ?? capacity ?? 'not measured'}`
        } catch (error) {
          if (requestedContentSlideCount === undefined) throw error
          problems = error instanceof Error ? error.message : String(error)
        }
        if (attempt >= AUDIO_PRESENTATION_FIT_MODEL_REPAIR_ATTEMPTS) {
          if (physicallyOverflowing && candidate && legacyTemplate) {
            const condensed = await condenseOverflowingSlides({ spec: candidate, german: true,
              measure: async (spec) => (await fitPorts.measure([spec], legacyTemplate.theme,
                resolveTemplateFit(legacyTemplate.record)))[0] ?? [],
            })
            if (condensed.unresolved.length === 0) {
              candidate = condensed.spec
              condensedContent = [...(condensedContent ?? []), ...condensed.condensed_content]
              gate = { kind: 'fits', pin: selectedPin.pin, template: selectedPin.key,
                spec: candidate, continuation_slides: 0, measured: true }
              break
            }
          }
          throw new Error(`The requested revision could not be made safely within ${requestedContentSlideCount} content slides plus the cover: ${problems}. No revision was stored.`)
        }
        answer = await model.complete({
          purpose: 'fit_repair', json: true, system,
          user: `${user}\n\n<previous_answer>\n${answer.text}\n</previous_answer>\n\n<problems>\n${problems}\n</problems>\nReturn the complete corrected JSON, keeping the count and disclosing condensed content.`,
        })
      }
      if (!candidate) throw new Error('The model did not return a valid revised presentation.')
      nextSpec = candidate
      if (requestedContentSlideCount !== undefined && condensedContent) {
        // A deck without stored original sources cannot restore detail lost in an earlier revision.
        const prior = sourceEnvelope && typeof sourceEnvelope === 'object'
          ? (sourceEnvelope as Record<string, unknown>).condensed_content : undefined
        if (prior !== undefined && prior !== null) {
          condensedContent = [...new Set([...readPresentationCondensedContent(prior), ...condensedContent])]
        }
        if (prior === null || sourceEnvelope && typeof sourceEnvelope === 'object'
          && (sourceEnvelope as Record<string, unknown>).condensation_disclosure_unknown === true) {
          condensationDisclosureUnknown = true
        }
        if (condensedContent.length > 0) {
          const topics = condensedContent.join('; ')
          incomplete.push({
            code: 'CONTENT_CONDENSED_FOR_SLIDE_COUNT',
            message: `Für ${requestedContentSlideCount} Inhaltsfolien wurde Inhalt verdichtet oder ausgelassen: ${topics}. Die ursprünglichen Quellen sind für diese Präsentation nicht gespeichert; vollständige Abdeckung ist nicht bestätigt.`,
            message_de: `Für ${requestedContentSlideCount} Inhaltsfolien wurde Inhalt verdichtet oder ausgelassen: ${topics}. Die ursprünglichen Quellen sind für diese Präsentation nicht gespeichert; vollständige Abdeckung ist nicht bestätigt.`,
            message_en: `To keep ${requestedContentSlideCount} content slides, content was condensed or omitted: ${topics}. This presentation has no stored original sources; complete coverage is not verified.`,
          })
        }
      }
      if (requestedContentSlideCount !== undefined && condensationDisclosureUnknown) {
        incomplete.push({ code: 'COVERAGE_NOT_CHECKED',
          message: 'Das Modell hat nicht angegeben, ob Inhalte zur Einhaltung der Folienzahl verdichtet oder ausgelassen wurden; vollständige Abdeckung ist nicht bestätigt.',
          message_de: 'Das Modell hat nicht angegeben, ob Inhalte zur Einhaltung der Folienzahl verdichtet oder ausgelassen wurden; vollständige Abdeckung ist nicht bestätigt.',
          message_en: 'The model did not report whether content was condensed or omitted to keep the slide count; complete coverage is not verified.',
        })
      }
    } else {
      return validationError(
        'Die gespeicherte Grundlage dieser Präsentation ist nicht verfügbar. Ich ändere sie nicht ohne die ursprünglichen Quellen.',
        { tool_name: 'presentation_revise', revision_source_unavailable: true }
      )
    }

    if (requestedContentSlideCount !== undefined && !nextSpec.slides.some(slide => slide.native)) {
      const problem = presentationContentCountProblem(nextSpec, requestedContentSlideCount)
      if (problem) throw new Error(problem)
    }
    gate ??= await gatePresentationSpecForFit(input.tenantId, nextSpec, fitPorts,
      requestedContentSlideCount === undefined ? undefined : requestedContentSlideCount + 1)
    if (gate.kind !== 'fits') {
      return validationError(
        gate.kind === 'overflow'
          ? `Die geänderte Präsentation passt noch nicht zur Vorlage (${gate.slides.join(', ')}). Bitte kürze den Text auf diesen Folien.`
          : gate.message,
        { tool_name: 'presentation_revise', presentation_fit: gate.kind }
      )
    }
    if (requestedContentSlideCount !== undefined && !gate.spec.slides.some(slide => slide.native)) {
      const problem = presentationContentCountProblem(gate.spec, requestedContentSlideCount)
      if (problem) throw new Error(problem)
    }
    const repaired = { schema: 'presentation.v1', spec: gate.spec,
      ...(requestedContentSlideCount === undefined ? {} : {
        requested_content_slide_count: requestedContentSlideCount,
        condensed_content: condensedContent,
        condensation_disclosure_unknown: condensationDisclosureUnknown,
      }),
    }
    const outputs = parsed.data.outputs ?? artifact.current_revision.outputs
      .filter((slot) => slot.format === 'pdf' || slot.format === 'pptx')
      .map((slot) => slot.format)
    const operationKey = canonicalArtifactCreateOperationKey({
      sessionId: runtime.sessionId,
      runId: runtime.runId,
      toolCallId: runtime.toolCallId,
    }).replace(/^artifact_create:/, 'presentation_revise:')
    const requestFingerprint = canonicalArtifactCreateRequestFingerprint({
      type: 'presentation',
      title: nextSpec.title ?? artifact.title,
      source: repaired,
      outputs,
    })
    const receipt = await artifactService.appendRevision(
      artifact.public_id,
      repaired,
      'agent_created',
      1,
      context,
      {
        expected_revision_ref: artifact.current_revision.id,
        outputs,
        template_pin: selectedPin.pin,
        idempotency_key: operationKey,
        request_fingerprint: requestFingerprint,
      }
    )
    await createArtifactRenderOperation(ctx.db as unknown as Kysely<Database>, {
      tenantId: input.tenantId,
      artifactId: artifact.id,
      revisionId: receipt.revision_ref,
      formats: outputs,
      idempotencyKey: operationKey,
      causative: { session_id: runtime.sessionId, run_id: runtime.runId, step_id: runtime.stepId ?? null },
      createdByUserId: input.userId,
      createdByAgentId: input.agentId,
      now: new Date(),
    })
    await persistCanonicalArtifactCard({
      db: ctx.db,
      tenantId: input.tenantId,
      runtime,
      receipt,
      operationKey,
    })
    return resultPayloadString({
      schema: 'sara.artifact-receipt.v1',
      receipt,
      message_part: { type: 'artifact', artifact_ref: receipt.artifact_ref, revision_ref: receipt.revision_ref, operation_ref: null },
      version: 'new revision queued',
      outputs_requested: parsed.data.outputs ?? outputs,
      ...presentationSlideCounts(gate.spec),
      requested_content_slide_count: requestedContentSlideCount ?? null,
      ...(gate.spec.output_capability ? { output_capability: gate.spec.output_capability } : {}),
      condensed_content: condensedContent,
      condensation_disclosure_unknown: requestedContentSlideCount === undefined
        ? null : condensationDisclosureUnknown,
      count_assumption: requestedContentSlideCount === undefined ? null
        : presentationCountAssumption(requestedContentSlideCount),
      completeness_message: 'Report content slides and the opening title slide separately. Compare only content slides with requested_content_slide_count. Explain every condensed_content topic and incomplete notice; do not claim complete coverage. This revision is queued for rendering, not a finished output.',
      incomplete,
      partial: incomplete.length > 0,
      grounding: grounding === 'verified'
        ? 'reused stored source and grounding checks'
        : grounding === 'summarized'
          ? 'reused the complete stored source in the original pipeline summary mode'
          : 'no stored sources; revised without source grounding',
      message: (requestedContentSlideCount === undefined ? ''
        : `${presentationCountAssumption(requestedContentSlideCount)} `) + (incomplete.length > 0
        ? `Die neue Version wird gerendert (Vorlage ${selectedPin.pin}). Die Quellenprüfung ist unvollständig; teile die vollständigen Hinweise aus incomplete mit.`
        : grounding === 'verified'
        ? `Die neue Version der Präsentation wird gerendert (Vorlage ${selectedPin.pin}).`
        : grounding === 'summarized'
          ? `Die gespeicherte vollständige Quelle wurde erneut verarbeitet; wegen ihrer Länge war wie bei der ursprünglichen Version eine Zusammenfassung nötig. Die neue Version wird mit Vorlage ${selectedPin.pin} gerendert.`
          : `Die neue Version wird ohne Quellenbelege gerendert, weil für diese Präsentation kein gespeichertes Quellentranskript vorliegt.`),
    })
  } catch (error) {
    const code = (error as { code?: unknown })?.code
    if (code === 'REFERENCE_NOT_ACCESSIBLE' || code === 'OWNER_CONTEXT_REQUIRED') {
      return notFoundError('Diese Präsentation wurde in dieser Unterhaltung nicht gefunden.')
    }
    return validationError(error instanceof Error ? error.message : String(error), {
      tool_name: 'presentation_revise',
      ...(typeof code === 'string' ? { error_code: code } : {}),
    })
  }
}
