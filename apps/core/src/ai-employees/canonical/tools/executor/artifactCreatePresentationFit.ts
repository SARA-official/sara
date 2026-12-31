import { agentSessionScope, listArtifactFitRevisionStepsPage } from '../../../../db/repositories/agentSession'
import type { Kysely } from 'kysely'
import type { Database } from '../../../../config/database'
import {
  ArtifactTemplateService,
  getArtifactTemplateService,
  type ResolvedPresentationTemplate,
} from '../../../../artifacts/templates/ArtifactTemplateService'
import {
  masterTemplateProblem,
  masterTemplateProblemSentence,
  resolveTemplateFit,
} from '../../../../artifacts/templates/presentationTemplate'
import { measurePresentationFit } from '../../../../artifacts/render/presentationRenderer'
import {
  capacityInstruction,
  measureCapacity,
  repairOverflowingSlides,
} from '../../../../artifacts/render/presentationFitRepair'
import type {
  PresentationSpec,
  PresentationTheme,
  ResolvedTemplateFit,
} from '../../../../artifacts/render/presentationSpec'
import { audioPresentationSettingsService } from '../../../../services/AudioPresentationSettingsService'
import type { Db } from './shared'
import { splitNativePptxOverflow } from '../../../../artifacts/templates/nativePptxCatalogue'
import { mirrorNativeSlide } from '../../../../services/audio-presentation/nativePresentationOutline'

/**
 * The fit gate `artifact_create` runs BEFORE a presentation artifact exists.
 *
 * The renderer's own validator (`settled-print-dom-fit`) refuses a deck whose slides overflow, so
 * storing the model's spec as it comes creates an artifact that can never render — the failure the
 * owner saw as `state: failed / CONTENT_OVERFLOW` on a deck SARA wrote from pasted text. The
 * "Audio → Präsentation" job never hits it because it measures and continues overflowing slides
 * first; this is the same measurement and the same deterministic split, on the chat path.
 *
 * Two rules bound it:
 *
 * 1. **The measurement is best-effort, the creation is not.** [PV] `artifact_create` executes
 *    in-process with the canonical agent loop (`AgentSessionService.processSession` →
 *    `executeCanonicalAgentLoop` → `executor/index.ts` → this tool) — the Core API process for a
 *    chat turn, the same process a heartbeat-driven run uses; it is NOT the artifact render
 *    worker. Launching Chromium there is already precedented and bounded: the diagram branch of
 *    this very tool validates Mermaid through `runMermaidInChromium`. So the measurement runs
 *    here, under `PRESENTATION_FIT_MEASURE_TIMEOUT_MS`. When the browser is unavailable or the
 *    measurement times out, we DO NOT block creation: the deck is stored unchanged and the
 *    renderer decides, exactly as today. Failing a chat tool because a headless browser did not
 *    start would be a worse outcome than the one this gate prevents.
 * 2. **A slide that cannot be continued is a tool error, not a broken artifact.** Whole rows,
 *    bullets or cards move to "(Fortsetzung)" slides and text is never cut; what is left over is
 *    reported to the model with the measured capacity of the resolved template so it can shorten
 *    and call again.
 */

/** Upper bound for the whole measurement+repair pass inside one chat tool call. */
export const PRESENTATION_FIT_MEASURE_TIMEOUT_MS = 45_000

/**
 * How many times ONE run may be asked to shorten a deck before the tool stops asking.
 *
 * Measured on the run that made this necessary (Demo, run `5ecd11ef`, 2026-10-10): a corrective
 * `artifact_create` call means re-emitting the WHOLE deck, and that turn cost 100.8 s and 6,954
 * output tokens the first time. The second such turn hit `PROVIDER_TIMEOUT` at 120.5 s, and the
 * chat no-progress watchdog (`noProgressAbortMs` = 120 s, measured from the last non-heartbeat
 * `chat.progress` event — the failed tool itself) released the run at 07:55:09 while the retry
 * that followed was still streaming. Two asks are therefore already more than one chat run
 * reliably survives; a third would only burn tokens on a deck nobody could make fit.
 */
export const PRESENTATION_FIT_MAX_REVISION_ROUNDS = 2

/**
 * `detected` key that identifies a fit-revision refusal among this run's own settled steps. It is
 * what makes the round count above readable from `agent_session_step.error_json` — the loop
 * persists the raw tool result there as `{ message: <the envelope, stringified> }`
 * (`runtime/loop.ts:4679`).
 */
export const PRESENTATION_FIT_REVISION_MARKER = 'presentation_fit_revision'

function carriesFitRevisionMarker(errorJson: unknown): boolean {
  const record =
    errorJson && typeof errorJson === 'object' ? (errorJson as Record<string, unknown>) : null
  if (!record) return false
  if (record[PRESENTATION_FIT_REVISION_MARKER] === true) return true
  const detected =
    record.detected && typeof record.detected === 'object'
      ? (record.detected as Record<string, unknown>)
      : null
  if (detected?.[PRESENTATION_FIT_REVISION_MARKER] === true) return true
  if (typeof record.message !== 'string') return false
  try {
    return carriesFitRevisionMarker(JSON.parse(record.message))
  } catch {
    return false
  }
}

/**
 * How many fit-revision refusals THIS run has already issued — the round the next refusal would be.
 *
 * Read from the durable step rows the loop writes for every settled tool call, so the bound
 * survives a crash-recovery replay of the same run instead of restarting at zero. The read is
 * best-effort exactly like every other read in this module (rule 1 in the header above): a count
 * that cannot be read answers 0, which makes the refusal actionable rather than terminal. The run
 * stays bounded either way, because a refusal at or past the limit never carries the marker and so
 * never raises the count again.
 */
export async function countPresentationFitRevisionRounds(input: {
  db: Db
  tenantId: string
  runId: string
  /** This execution's own write-ahead step row, which must not count itself. */
  stepId?: string | null
}): Promise<number> {
  try {
    const rows = await (async () => {
    const rows: Awaited<ReturnType<typeof listArtifactFitRevisionStepsPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listArtifactFitRevisionStepsPage(agentSessionScope(input.tenantId, (input.db as unknown as Kysely<Database>)), { runId: input.runId }, { after })
      rows.push(...page.rows)
      after = page.next
    } while (after)
    return rows
  })()
    const revisions = rows.filter(
      (row) => row.id !== input.stepId && carriesFitRevisionMarker(row.error_json)
    )
    return revisions.length
  } catch {
    return 0
  }
}

/**
 * Continuation titles are German. The product's authoring language is German end to end (the
 * card's "Vorlage:" line, the process settings, the audio job's own default), and the split never
 * cuts text either way, so a non-German deck loses nothing but a suffix.
 */
const CONTINUATION_GERMAN = true

export interface PresentationFitPorts {
  /** The process setting `default_template`, read-only; `null` when it cannot be read. */
  resolveDefaultTemplate(tenantId: string): Promise<string | null>
  pinTemplate(
    tenantId: string,
    spec: { template?: string; template_version?: number }
  ): Promise<{ key: string; version: number; pin: string }>
  resolveTemplate(tenantId: string, pin: string): Promise<ResolvedPresentationTemplate | null>
  measure(
    specs: readonly PresentationSpec[],
    theme: PresentationTheme,
    fit: ResolvedTemplateFit
  ): Promise<number[][]>
  /** The measured capacity of one template version as the paragraph the model reads. */
  capacityInstructionFor(
    theme: PresentationTheme,
    fit: ResolvedTemplateFit
  ): Promise<string>
  timeoutMs: number
}

export function createPresentationFitPorts(db: Db): PresentationFitPorts {
  const templates = getArtifactTemplateService()
  return {
    // A settings read that fails must never fail the tool call: the template service's own
    // default then applies. This is a read of the process setting, not a second default.
    resolveDefaultTemplate: (tenantId) =>
      audioPresentationSettingsService
        .getEffective(tenantId)
        .then((settings) => settings.default_template.value)
        .catch(() => null),
    // The same seam `pinPresentationTemplate` uses: the service over the executor's db handle.
    pinTemplate: (tenantId, spec) =>
      new ArtifactTemplateService(db as unknown as Kysely<Database>).pinForNewArtifact(
        tenantId,
        spec
      ),
    resolveTemplate: (tenantId, pin) =>
      templates.resolve({ tenantId, templatePin: pin }).catch(() => null),
    measure: (specs, theme, fit) => measurePresentationFit(specs, theme, fit),
    capacityInstructionFor: (theme, fit) =>
      measureCapacity((specs) => measurePresentationFit(specs, theme, fit)).then((capacity) =>
        capacityInstruction(capacity, fit.mode)
      ),
    timeoutMs: PRESENTATION_FIT_MEASURE_TIMEOUT_MS,
  }
}

export type PresentationFitGateResult =
  | {
      kind: 'template_unusable'
      message: string
      details: Record<string, unknown>
    }
  | {
      /** Slides (1-based) that still do not fit and have nothing left to move. */
      kind: 'overflow'
      slides: number[]
      capacity: string | null
      template: string
    }
  | {
      kind: 'fits'
      pin: string
      template: string
      /** The spec to store: the repaired deck, or the model's deck when nothing was moved. */
      spec: PresentationSpec
      continuation_slides: number
      /** False when the measurement could not run; the deck was stored unmeasured. */
      measured: boolean
    }

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`presentation fit measurement exceeded ${ms}ms`)),
          ms
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Resolve the template, refuse an unusable master, then measure and continue what does not fit.
 * `ArtifactTemplateError` (an unknown template key) propagates: the tool already maps it.
 */
export async function gatePresentationSpecForFit(
  tenantId: string,
  spec: PresentationSpec,
  ports: PresentationFitPorts,
  /** Caller-specific total bound (cover included); omission retains the renderer's bound. */
  maxSlides?: number
): Promise<PresentationFitGateResult> {
  // The model names a template only when the person did; otherwise the PROCESS SETTING decides,
  // not a built-in constant — the same default the audio job starts from.
  const defaultTemplate = spec.template ? null : await ports.resolveDefaultTemplate(tenantId)
  const pinned = await ports.pinTemplate(tenantId, {
    ...(spec.template ? { template: spec.template } : {}),
    ...(defaultTemplate ? { template: defaultTemplate } : {}),
    ...(spec.template_version === undefined ? {} : { template_version: spec.template_version }),
  })

  const resolved = await ports.resolveTemplate(tenantId, pinned.pin)
  const problem = resolved ? masterTemplateProblem(resolved.record) : null
  if (problem !== null) {
    return {
      kind: 'template_unusable',
      message: masterTemplateProblemSentence(pinned.key, problem),
      details: { template: pinned.key, template_pin: pinned.pin, problem },
    }
  }
  if (resolved === null) {
    // No record to measure against: store as today and let the renderer decide.
    return { kind: 'fits', pin: pinned.pin, template: pinned.key, spec, continuation_slides: 0, measured: false }
  }

  if (resolved.record.native) {
    if (spec.slides.some((slide) => !slide.native)) return {
      kind: 'template_unusable',
      message: `Template '${pinned.key}' is a native PowerPoint template. Use presentation_create with the original source and this template so its real catalogue and shared outline pipeline are used.`,
      details: { template: pinned.key, template_pin: pinned.pin, native_template: true, use_tool: 'presentation_create' },
    }
    const catalogue = resolved.record.native.catalogue
    const slides = spec.slides.flatMap((slide) => splitNativePptxOverflow(catalogue, {
      title: spec.title ?? slide.title, slides: [{ ...slide.native!, notes: slide.notes ?? slide.title }],
    }).slides.map((part) => ({ ...slide, ...mirrorNativeSlide(catalogue, part) })))
    const { output_capability: _legacyCapability, ...nativeSpec } = spec
    return { kind: 'fits', pin: pinned.pin, template: pinned.key,
      spec: { ...nativeSpec, slides },
      continuation_slides: slides.length - spec.slides.length, measured: true }
  }

  const fit = resolveTemplateFit(resolved.record)
  try {
    const repaired = await withTimeout(
      repairOverflowingSlides({
        spec,
        german: CONTINUATION_GERMAN,
        maxSlides,
        measure: async (deck) =>
          (await ports.measure([deck], resolved.theme, fit))[0] ?? [],
      }),
      ports.timeoutMs
    )
    if (repaired.unresolved.length > 0) {
      // One more bounded pass so the error names the real capacity of THIS template; a capacity
      // measurement that fails must not hide the overflow itself.
      const capacity = await withTimeout(
        ports.capacityInstructionFor(resolved.theme, fit),
        ports.timeoutMs
      ).catch(() => null)
      return {
        kind: 'overflow',
        slides: repaired.unresolved,
        capacity,
        template: pinned.key,
      }
    }
    return {
      kind: 'fits',
      pin: pinned.pin,
      template: pinned.key,
      spec: repaired.spec,
      continuation_slides: repaired.continuation_slides,
      measured: true,
    }
  } catch {
    // Browser unavailable, or the measurement did not finish in time. Creation is NOT blocked:
    // the deck is stored exactly as the model authored it and the renderer's own validator
    // decides, which is today's behaviour. See rule 1 in this file's header.
    return { kind: 'fits', pin: pinned.pin, template: pinned.key, spec, continuation_slides: 0, measured: false }
  }
}
