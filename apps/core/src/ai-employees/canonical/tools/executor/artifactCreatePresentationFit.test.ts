import { describe, expect, it, vi } from 'vitest'
import type { ResolvedPresentationTemplate } from '../../../../artifacts/templates/ArtifactTemplateService'
import {
  masterTemplateProblemSentence,
  resolveTemplateFit,
} from '../../../../artifacts/templates/presentationTemplate'
import {
  parsePresentationSpec,
  PRESENTATION_THEME,
  type PresentationSpec,
} from '../../../../artifacts/render/presentationSpec'
import { measurePresentationFit } from '../../../../artifacts/render/presentationRenderer'
import {
  ARTIFACT_DOCUMENT_PRESENTATION_CONTRACT,
  PRESENTATION_SLIDE_CONTRACT,
  buildArtifactDocumentPresentationContract,
} from '../../../../artifacts/render/artifactSourceContract'
import { artifactCreateSchema } from '../schemas'
import type { ArtifactReceipt, CreateArtifactInput, ArtifactCtx } from '../../../../artifacts/types'
import {
  executeCanonicalAgentArtifactCreateTool,
  type CanonicalArtifactCreatePort,
} from './artifactCreate'
import type { PresentationFitPorts } from './artifactCreatePresentationFit'
import { PRESENTATION_FIT_MAX_REVISION_ROUNDS } from './artifactCreatePresentationFit'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

/**
 * The fit gate `artifact_create` runs before a presentation artifact exists, with the measurement
 * INJECTED: `PresentationFitPorts.measure` is the seam `createPresentationFitPorts` normally fills
 * with `measurePresentationFit` (Chromium). Nothing here starts a browser, so these tests decide
 * what "does not fit" means with one deterministic rule of their own and then assert what the gate
 * does about it.
 *
 * The deck shapes are invented neutral German filler — the same layouts and bullet counts as a deck
 * that overflowed in production, none of its words.
 */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '33333333-3333-4333-8333-333333333333'
const SESSION_ID = '55555555-5555-4555-8555-555555555555'
const RUN_ID = '66666666-6666-4666-8666-666666666666'
const STEP_ID = '77777777-7777-4777-8777-777777777777'
const TURN_ID = '88888888-8888-4888-8888-888888888888'
const THREAD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const SOURCE_MESSAGE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const PROVIDER_TOOL_CALL_ID = 'call_9f2c1b7a'

const RECEIPT: ArtifactReceipt = {
  artifact_ref: 'art_2kdxj3fmqh8n7bpzq4sw6v',
  revision_ref: '99999999-9999-9999-9999-999999999999',
  operation_ref: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  state: 'queued',
  outputs: [
    { format: 'pdf', state: 'queued', output_ref: null },
    { format: 'pptx', state: 'queued', output_ref: null },
  ],
  warnings: [],
}

const CHAT_RUNTIME = {
  sessionId: SESSION_ID,
  runId: RUN_ID,
  stepId: STEP_ID,
  toolCallId: PROVIDER_TOOL_CALL_ID,
  chatThreadId: THREAD_ID,
  chatTurnId: TURN_ID,
  sourceMessageId: SOURCE_MESSAGE_ID,
}

/** The fake db only ever serves the durable card row's turn lookup. */
function fakeDb(): CanonicalAgentExecutorContext['db'] {
  const db = {
    isTransaction: false,
    transaction() {
      return { execute: async (write: (trx: unknown) => Promise<void>) => write(db) }
    },
    selectFrom() {
      const query = {
        selectAll: () => query,
        where: () => query,
        forUpdate: () => query,
        forNoKeyUpdate: () => query,
        executeTakeFirst: async () => ({
          id: TURN_ID,
          tenant_id: TENANT_ID,
          thread_id: THREAD_ID,
          agent_session_id: SESSION_ID,
          active_run_id: RUN_ID,
          status: 'running',
          final_message_id: null,
        }),
      }
      return query
    },
    insertInto() {
      return {
        values: () => ({ onConflict: () => ({ execute: async () => undefined }) }),
      }
    },
  }
  return db as unknown as CanonicalAgentExecutorContext['db']
}

function fakeService() {
  const calls: Array<{ createInput: CreateArtifactInput; ctx: ArtifactCtx }> = []
  const service: CanonicalArtifactCreatePort = {
    createWithFirstRevision: vi.fn(async (createInput: CreateArtifactInput, ctx: ArtifactCtx) => {
      calls.push({ createInput, ctx })
      return RECEIPT
    }),
    resolve: vi.fn(async () => {
      throw new Error('Unexpected Page reference resolution in a presentation fit test')
    }),
    loadOutputBytes: vi.fn(async () => ({
      bytes: Buffer.alloc(0),
      mime: 'application/octet-stream',
      size_bytes: 0,
    })),
  }
  return { service, calls, create: service.createWithFirstRevision }
}

function context(payload: Record<string, unknown>): CanonicalAgentExecutorContext {
  const executorInput: CanonicalAgentExecutorInput = {
    tenantId: TENANT_ID,
    agentId: AGENT_ID,
    userId: USER_ID,
    toolName: 'artifact_create',
    payload,
    runtime: CHAT_RUNTIME,
  }
  return {
    input: executorInput,
    db: fakeDb(),
    parsed: { data: artifactCreateSchema.parse(payload) },
  }
}

function presentationPayload(spec: Record<string, unknown>) {
  return {
    type: 'presentation',
    title: 'Quartalsbericht',
    schema: 'presentation.v1',
    spec: { schema: 'presentation.v1', ...spec },
  }
}

/** A resolved template that is not a master and has no `fit` block: fixed sizes, nothing to confirm. */
function resolvedTemplate(key = 'business'): ResolvedPresentationTemplate {
  return {
    key,
    version: 1,
    pin: `${key}@1`,
    record: { kind: 'system' } as unknown as ResolvedPresentationTemplate['record'],
    theme: {} as ResolvedPresentationTemplate['theme'],
    outline_instruction: '',
    fallback_from: null,
    logo_missing: false,
  }
}

/**
 * One deterministic overflow rule for every test below: a `bullets` slide does not fit when its
 * bullet text passes `MAX_BULLET_CHARS`. `repairOverflowingSlides` halves the bullets, so a slide
 * that fits after ONE halving is repairable and a slide with a single over-long bullet is not —
 * which is exactly the pair the gate has to tell apart.
 */
const MAX_BULLET_CHARS = 120

function overflowingIndexes(spec: PresentationSpec): number[] {
  return spec.slides
    .map((slide, index) => {
      if (slide.layout !== 'bullets' || !slide.bullets) return null
      const chars = slide.bullets.reduce((total, bullet) => total + bullet.length, 0)
      return chars > MAX_BULLET_CHARS ? index : null
    })
    .filter((index): index is number => index !== null)
}

function filler(chars: number): string {
  return 'x'.repeat(chars)
}

interface FitPortsOverrides {
  defaultTemplate?: string | null
  template?: ResolvedPresentationTemplate | null
  measure?: PresentationFitPorts['measure']
  capacityInstructionFor?: PresentationFitPorts['capacityInstructionFor']
}

/** The port set, with the browser replaced and every pin recorded. */
function fitPorts(overrides: FitPortsOverrides = {}) {
  const pinCalls: Array<{ tenantId: string; spec: { template?: string; template_version?: number } }> =
    []
  const key = overrides.template?.key ?? 'business'
  const ports: PresentationFitPorts = {
    resolveDefaultTemplate: vi.fn(async () => overrides.defaultTemplate ?? null),
    pinTemplate: vi.fn(async (tenantId, spec) => {
      pinCalls.push({ tenantId, spec })
      return { key, version: 1, pin: `${key}@1` }
    }),
    resolveTemplate: vi.fn(
      async () =>
        overrides.template === undefined ? resolvedTemplate(key) : overrides.template
    ),
    measure: vi.fn(
      overrides.measure ??
        (async (specs) => specs.map((spec) => overflowingIndexes(spec)))
    ),
    capacityInstructionFor: vi.fn(
      overrides.capacityInstructionFor ??
        (async () => 'Measured capacity of this template: at most 3 bullets of 40 characters.')
    ),
    timeoutMs: 5_000,
  }
  return { ports, pinCalls }
}

async function run(spec: Record<string, unknown>, overrides: FitPortsOverrides = {}) {
  const { ports } = fitPorts(overrides)
  const { service, calls, create } = fakeService()
  /*
   * The executor's injectable pinner stays the authority for WHICH version is pinned, so the gate's
   * own `pinTemplate` port is only reached when that pinner returns something unparseable. These
   * tests record the pinner, which is where the template choice is actually observable.
   */
  const pinnerCalls: Array<{ tenantId: string; spec: { template?: string; template_version?: number } }> = []
  const key = overrides.template?.key ?? 'business'
  const result = await executeCanonicalAgentArtifactCreateTool(
    context(presentationPayload(spec)),
    () => service,
    async (_db, tenantId, pinSpec) => {
      pinnerCalls.push({ tenantId, spec: pinSpec })
      return `${key}@1`
    },
    () => ports
  )
  return {
    result,
    envelope: result === null ? null : (JSON.parse(result) as Record<string, unknown>),
    calls,
    create,
    ports,
    pinnerCalls,
  }
}

/** 21 slides; the four marked ones carry six 40-character bullets and therefore do not fit. */
const OVERFLOWING_SLIDE_INDEXES = [3, 8, 13, 18]

function ownerShapedDeck() {
  const slides: Array<Record<string, unknown>> = [
    { layout: 'title', title: 'Quartalsbericht', body: 'Stand und Ausblick' },
  ]
  for (let index = 1; index <= 20; index += 1) {
    const heavy = OVERFLOWING_SLIDE_INDEXES.includes(index)
    slides.push({
      layout: 'bullets',
      title: `Abschnitt ${index}`,
      bullets: heavy
        ? Array.from({ length: 6 }, (_unused, bullet) => filler(40))
        : Array.from({ length: 3 }, (_unused, bullet) => filler(20)),
    })
  }
  return { title: 'Quartalsbericht', slides }
}

function allBullets(spec: PresentationSpec): string[] {
  return spec.slides.flatMap((slide) =>
    slide.layout === 'bullets' || slide.layout === 'split' ? (slide.bullets ?? []) : []
  )
}

describe('artifact_create presentation fit gate', () => {
  it('(a) continues the four overflowing slides of a 21-slide deck and cuts no text', async () => {
    const authored = ownerShapedDeck()
    const spec = parsePresentationSpec({ schema: 'presentation.v1', ...authored })

    // The raw deck fails the fit check on exactly the four heavy slides — the state that used to be
    // stored and came back as `state: failed / CONTENT_OVERFLOW`.
    expect(overflowingIndexes(spec)).toEqual(OVERFLOWING_SLIDE_INDEXES)

    const { envelope, calls, create } = await run(authored)

    expect(create).toHaveBeenCalledTimes(1)
    expect(envelope?.error).toBeUndefined()

    const stored = (calls[0]!.createInput.source as { spec: PresentationSpec }).spec
    // Four continuation slides, German, and every authored bullet still present in order.
    expect(stored.slides).toHaveLength(25)
    expect(
      stored.slides.filter((slide) => slide.title.endsWith(' (Fortsetzung)'))
    ).toHaveLength(4)
    expect(overflowingIndexes(stored)).toEqual([])
    expect(allBullets(stored)).toEqual(allBullets(spec))
  })

  it('(b) refuses a slide nothing can be moved off, naming it, and creates nothing', async () => {
    const authored = {
      title: 'Quartalsbericht',
      slides: [
        { layout: 'title', title: 'Quartalsbericht' },
        { layout: 'bullets', title: 'Kernaussage', bullets: ['Kurzer Punkt'] },
        // One bullet longer than any capacity: `splitSlide` has nothing left to move.
        { layout: 'bullets', title: 'Ausnahme', bullets: [filler(400)] },
      ],
    }

    const { envelope, create, calls } = await run(authored)

    expect(create).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
    expect(envelope?.error_code).toBeDefined()
    const message = JSON.stringify(envelope)
    // 1-based slide numbers, and the measured capacity of THIS template.
    expect(message).toContain('slide 3')
    expect(message).toContain('nothing was created')
    expect(message).toContain('Measured capacity of this template')
  })

  it('(c) stores a deck that already fits exactly as the model authored it', async () => {
    const authored = {
      title: 'Quartalsbericht',
      slides: [
        { layout: 'title', title: 'Quartalsbericht' },
        { layout: 'bullets', title: 'Stand', bullets: [filler(30), filler(30)] },
      ],
    }
    const { calls, create } = await run(authored)

    expect(create).toHaveBeenCalledTimes(1)
    /*
     * A deck that already fits is stored as the model authored it, envelope and all — including the
     * inner `spec.schema` the authoring contract requires. Only a deck the split actually changed
     * is re-assembled (and drops that inner key), so the untouched path stays byte-identical.
     */
    expect(calls[0]!.createInput.source).toEqual({
      schema: 'presentation.v1',
      spec: { schema: 'presentation.v1', ...authored },
    })
    expect(
      JSON.stringify(calls[0]!.createInput.source)
    ).toBe(JSON.stringify({ schema: 'presentation.v1', spec: { schema: 'presentation.v1', ...authored } }))
  })

  it('persists the shared zero-slide title repair before the business renderer sees the deck', async () => {
    const title = 'Warum Immobilien mein Lieblingsinvestment sind und was das mit Steuern zu tun hat'
    const authored = {
      title: 'Immobilien und Steuern',
      template: 'business',
      slides: [{
        layout: 'title',
        title,
        body: 'Erklärung der steuerlichen Gestaltungsmöglichkeiten in Deutschland und Österreich.',
        notes: 'Source sentence S12 (00:01:20).',
      }],
    }
    expect(title).toHaveLength(81)

    const { calls, create, envelope } = await run(authored, {
      template: { ...resolvedTemplate('business'), theme: PRESENTATION_THEME },
      measure: async (specs) => measurePresentationFit(specs, PRESENTATION_THEME),
    })

    expect(envelope?.error).toBeUndefined()
    expect(create).toHaveBeenCalledTimes(1)
    const stored = (calls[0]!.createInput.source as { spec: PresentationSpec }).spec
    expect(stored.slides).toHaveLength(1)
    expect(stored.slides[0]!.title).toHaveLength(46)
    expect(stored.slides[0]!.body).toMatch(/^und was das mit Steuern zu tun hat/)
    expect(`${stored.slides[0]!.title} ${stored.slides[0]!.body}`.replace(/\s+/g, ' ')).toContain(title)
    expect(stored.slides[0]!.notes).toBe('Source sentence S12 (00:01:20).')
    expect(await measurePresentationFit([stored], PRESENTATION_THEME)).toEqual([[]])
  }, 60_000)

  it('(d) pins the process `default_template` when the model names none', async () => {
    const authored = {
      title: 'Quartalsbericht',
      slides: [{ layout: 'title', title: 'Quartalsbericht' }],
    }

    const { pinnerCalls, ports } = await run(authored, {
      defaultTemplate: 'minutes',
      template: resolvedTemplate('minutes'),
    })

    expect(ports.resolveDefaultTemplate).toHaveBeenCalledWith(TENANT_ID)
    expect(pinnerCalls).toEqual([{ tenantId: TENANT_ID, spec: { template: 'minutes' } }])
  })

  it('(d) does not consult the process setting when the model names a template', async () => {
    const authored = {
      template: 'pitch',
      title: 'Quartalsbericht',
      slides: [{ layout: 'title', title: 'Quartalsbericht' }],
    }

    const { pinnerCalls, ports } = await run(authored, { template: resolvedTemplate('pitch') })

    expect(ports.resolveDefaultTemplate).not.toHaveBeenCalled()
    expect(pinnerCalls).toEqual([{ tenantId: TENANT_ID, spec: { template: 'pitch' } }])
  })

  it('(d) refuses an unconfirmed master with the one plain shared sentence', async () => {
    const authored = {
      title: 'Quartalsbericht',
      slides: [{ layout: 'title', title: 'Quartalsbericht' }],
    }
    const unconfirmed = {
      ...resolvedTemplate('business'),
      record: {
        kind: 'master',
        master: { pages: [{ roles: ['bullets'], confirmed: false }] },
      },
    } as unknown as ResolvedPresentationTemplate

    const { envelope, create, ports } = await run(authored, { template: unconfirmed })

    expect(create).not.toHaveBeenCalled()
    expect(ports.measure).not.toHaveBeenCalled()
    // The ONE plain shared sentence, verbatim, as the whole message — not reworded per path.
    expect(envelope?.message).toBe(
      `SOURCE_INVALID: ${masterTemplateProblemSentence('business', 'MASTER_UNCONFIRMED_PAGES')}`
    )
    expect((envelope?.detected as Record<string, unknown>)?.problem).toBe('MASTER_UNCONFIRMED_PAGES')
  })

  it('stores the deck unmeasured when the measurement is unavailable, never blocking creation', async () => {
    const authored = ownerShapedDeck()

    const { calls, create } = await run(authored, {
      measure: async () => {
        throw new Error('browser unavailable')
      },
    })

    expect(create).toHaveBeenCalledTimes(1)
    expect((calls[0]!.createInput.source as { spec: PresentationSpec }).spec.slides).toHaveLength(21)
  })

  it('resolves the template fit the gate measures against', () => {
    expect(resolveTemplateFit(resolvedTemplate().record).mode).toBe('fixed')
  })
})

describe('the authoring contract the capacity block is threaded into', () => {
  it('is byte-identical without a capacity block', () => {
    expect(buildArtifactDocumentPresentationContract()).toBe(
      ARTIFACT_DOCUMENT_PRESENTATION_CONTRACT
    )
    expect(buildArtifactDocumentPresentationContract(null)).toBe(
      ARTIFACT_DOCUMENT_PRESENTATION_CONTRACT
    )
  })

  it('carries the measured capacity inside the contract, before the call examples', () => {
    const capacity = 'Measured capacity of this template: at most 3 bullets of 40 characters.'
    const built = buildArtifactDocumentPresentationContract(capacity)

    expect(built).toContain(capacity)
    expect(built.startsWith(ARTIFACT_DOCUMENT_PRESENTATION_CONTRACT.split(' ')[0]!)).toBe(true)
    expect(built.indexOf(capacity)).toBeLessThan(built.indexOf('Valid presentation call example: '))
    // Nothing was dropped to make room for it.
    expect(built).toContain(PRESENTATION_SLIDE_CONTRACT)
    expect(built.replace(` ${capacity}`, '')).toBe(ARTIFACT_DOCUMENT_PRESENTATION_CONTRACT)
  })
})

/**
 * The overflow answer as a bounded revision loop.
 *
 * The run that made this necessary (Demo, `5ecd11ef`, 2026-10-10) proved the loop DOES continue on
 * a `planner_retryable` tool error — the provider was called twice more after the refusal — and
 * that what killed it was the cost of the correction: re-emitting the whole deck took 100.8 s, the
 * retry hit `PROVIDER_TIMEOUT` at 120.5 s, and the chat no-progress watchdog (120 s, measured from
 * the failed tool's own progress event) released the run while the third turn was still streaming.
 * So the answer has to be cheap to read, bounded in how often it is issued, and honest about the
 * round it is on. Everything below drives the round count through the settled-step history the
 * counter reads, with no browser and no second implementation of the gate.
 */

/** The executor db plus the settled-step history `countPresentationFitRevisionRounds` reads. */
function dbWithFitRevisionHistory(priorRevisions: number): CanonicalAgentExecutorContext['db'] {
  const rows = Array.from({ length: priorRevisions }, (_unused, index) => ({
    id: `prior-fit-revision-${index + 1}`,
    // The loop persists the raw tool result as `{ message: <the envelope, stringified> }`.
    error_json: {
      message: JSON.stringify({
        error_code: 'SCHEMA_VALIDATION_FAILED',
        message: 'SOURCE_INVALID: an earlier revision refusal of this run',
        detected: { tool_name: 'artifact_create', presentation_fit_revision: true },
      }),
    },
  }))
  const query = {
    select: () => query,
    selectAll: () => query,
    where: () => query,
    forUpdate: () => query,
    forNoKeyUpdate: () => query,
    execute: async () => rows,
    executeTakeFirst: async () => undefined,
  }
  const db = {
    isTransaction: false,
    selectFrom: () => query,
    transaction: () => ({
      execute: async (write: (trx: unknown) => Promise<void>) => write(db),
    }),
    insertInto: () => ({
      values: () => ({ onConflict: () => ({ execute: async () => undefined }) }),
    }),
  }
  return db as unknown as CanonicalAgentExecutorContext['db']
}

async function runRevisionRound(
  authored: Record<string, unknown>,
  priorRevisions: number
): Promise<{
  envelope: Record<string, unknown>
  message: string
  create: unknown
  calls: unknown[]
}> {
  const { ports } = fitPorts()
  const { service, calls, create } = fakeService()
  const result = await executeCanonicalAgentArtifactCreateTool(
    { ...context(presentationPayload(authored)), db: dbWithFitRevisionHistory(priorRevisions) },
    () => service,
    async () => 'business@1',
    () => ports
  )
  const envelope = (result === null ? {} : JSON.parse(result)) as Record<string, unknown>
  return { envelope, message: String(envelope.message ?? ''), create, calls }
}

/** One bullet of 400 characters with no sentence boundary: nothing deterministic can divide it. */
function indivisibleDeck(slides = 1) {
  const authored: Array<Record<string, unknown>> = [
    { layout: 'title', title: 'Quartalsbericht' },
    { layout: 'bullets', title: 'Kernaussage', bullets: ['Kurzer Punkt'] },
  ]
  for (let index = 0; index < slides; index += 1) {
    authored.push({ layout: 'bullets', title: `Ausnahme ${index + 1}`, bullets: [filler(400)] })
  }
  return { title: 'Quartalsbericht', slides: authored }
}

describe('the presentation fit revision loop', () => {
  it('(b) answers an indivisible slide as a revision the loop continues on, actionable part first', async () => {
    const { envelope, message, create } = await runRevisionRound(indivisibleDeck(), 0)

    expect(create).not.toHaveBeenCalled()
    /*
     * The recoverable-error class the loop continues on: `SCHEMA_VALIDATION_FAILED` with
     * `planner_retryable: true` pushes a recovery diagnostic and the iteration carries on
     * (loop.ts:4961). Both flags false would instead register a terminal task-tool failure
     * candidate (loop.ts:1846-1856), which is why the give-up round below keeps this one too.
     */
    expect(envelope.error_code).toBe('SCHEMA_VALIDATION_FAILED')
    expect(envelope.runtime_retryable).toBe(false)
    expect(envelope.planner_retryable).toBe(true)

    const detected = envelope.detected as Record<string, unknown>
    expect(detected.slides).toEqual([3])
    expect(detected.capacity).toContain('Measured capacity of this template')
    expect(detected.presentation_fit_revision).toBe(true)
    expect(detected.revision_round).toBe(1)
    expect(detected.revision_rounds_left).toBe(PRESENTATION_FIT_MAX_REVISION_ROUNDS - 1)

    // Slides, what to do and the measured capacity all come BEFORE the ~4,000-character contract.
    const contractAt = message.indexOf('For documents and presentations')
    expect(contractAt).toBeGreaterThan(0)
    expect(message.indexOf('slide 3')).toBeLessThan(contractAt)
    expect(message.indexOf('nothing was created')).toBeLessThan(contractAt)
    expect(message.indexOf('Measured capacity of this template')).toBeLessThan(contractAt)
    expect(message.indexOf('call artifact_create again')).toBeLessThan(contractAt)
  })

  it("counts the round from this run's own settled steps and stops asking at the bound", async () => {
    const second = await runRevisionRound(indivisibleDeck(), 1)
    expect(second.message).toContain('slide 3')
    expect((second.envelope.detected as Record<string, unknown>).revision_round).toBe(2)
    expect((second.envelope.detected as Record<string, unknown>).revision_rounds_left).toBe(0)
  })

  it('(c) answers the third overflow in one run in plain German, creates nothing and asks for no further revision', async () => {
    const { envelope, message, create, calls } = await runRevisionRound(
      indivisibleDeck(),
      PRESENTATION_FIT_MAX_REVISION_ROUNDS
    )

    expect(create).not.toHaveBeenCalled()
    expect(calls).toHaveLength(0)
    expect(message).toContain('Die Präsentation wurde nicht erstellt')
    expect(message).toContain('Folie 3')
    expect(message).toContain('Korrekturrunden')
    // The person, not the schema: no contract, no capacity wall, no further call invited.
    expect(message).not.toContain('For documents and presentations')
    expect(message).not.toContain('Measured capacity')
    expect((envelope.detected as Record<string, unknown>).presentation_fit_revision).toBeUndefined()
    expect(envelope.corrective_action).toContain('Do not call artifact_create again')
    // Still the continuing class, so the model gets the turn it needs to tell the person.
    expect(envelope.planner_retryable).toBe(true)
    expect(envelope.runtime_retryable).toBe(false)
  })

  it('(c) names every slide that stayed too long, in German plural', async () => {
    const { message } = await runRevisionRound(
      indivisibleDeck(2),
      PRESENTATION_FIT_MAX_REVISION_ROUNDS
    )

    expect(message).toContain('Die Folien 3, 4 sind')
    expect(message).toContain('auf den Folien 3, 4')
  })

  it("treats an unreadable step history as this run's first round instead of refusing the deck", async () => {
    // `fakeDb` answers no step query at all; the count falls back to 0 and the answer stays
    // actionable, exactly like every other best-effort read in the gate.
    const { envelope, create } = await run(indivisibleDeck())

    expect(create).not.toHaveBeenCalled()
    expect((envelope?.detected as Record<string, unknown>).revision_round).toBe(1)
  })
})
