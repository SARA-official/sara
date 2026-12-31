import { SemanticSourceAdmissionService } from '../admission/SemanticSourceAdmissionService'
import { WIKI_SECTION_KEYS, type ObjectWikiPage } from '@sara/contracts'
import { describe, expect, it, vi } from 'vitest'

import { AtomicContextReadDisabledError } from '../../atomic-units/AtomicContextReadCapability'
import type { AtomicContextResponseV2 } from '../../atomic-units/AtomicContextService'
import {
  ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
  type AtomicUnitEffectiveRollout,
} from '../../atomic-units/AtomicUnitRolloutService'
import {
  OBJECT_WIKI_EDIT_CAPABILITY_ID,
  OBJECT_WIKI_MAX_GENERATION_UNITS,
  OBJECT_WIKI_MODEL_MAX_TOKENS,
  OBJECT_WIKI_PROJECTION_CAPABILITY_ID,
  OBJECT_WIKI_RENDERER_VERSION,
  computeObjectWikiFingerprint,
  computeObjectWikiGenerationIdentity,
  type ObjectWikiFamilyVocabulary,
  type ObjectWikiInput,
  type ObjectWikiSubject,
} from './ObjectWikiProjectionContracts'
import { ObjectWikiProjectionGenerator, type ObjectWikiGenerationAttempt } from './ObjectWikiProjectionGenerator'
import {
  OBJECT_WIKI_REGENERATION_IDLE,
  type ObjectWikiRegenerationJobState,
  type ObjectWikiRegenerationQueuePort,
  type ObjectWikiRegenerationRequest,
} from './ObjectWikiRegenerationQueue'
import type {
  ObjectWikiCommitInput,
  ObjectWikiCommitResult,
  ObjectWikiProjectionPersistence,
  ObjectWikiStoredProjection,
} from './ObjectWikiProjectionPersistence'
import {
  ObjectWikiProjectionService,
  ObjectWikiRolloutDeniedError,
  ObjectWikiSafePageUnavailableError,
  ObjectWikiSubjectNotFoundError,
  type ObjectWikiProjectionServiceDependencies,
} from './ObjectWikiProjectionService'
import { initiativeWikiProjection } from './InitiativeWikiProjection'
import { buildObjectWikiPrompt } from './ObjectWikiProjectionGenerator'
import {
  OBJECT_WIKI_SEMANTIC_REVIEW_RULES,
  ObjectWikiSemanticReviewError,
  ObjectWikiSemanticReviewer,
} from './ObjectWikiSemanticReview'
import type {
  ObjectWikiVirtualUnitProvider,
  ObjectWikiVirtualUnitProviders,
} from './ObjectWikiVirtualUnits'
import {
  InitiativeWikiVirtualUnitProvider,
  type InitiativeCanonicalSnapshotReader,
} from '../../atomic-units/InitiativeWikiVirtualUnitProvider'

const TENANT = '10000000-0000-4000-8000-000000000001'
const USER = '10000000-0000-4000-8000-000000000002'
const OBJECT_ID = '40000000-0000-4000-8000-000000000001'
const OBJECT_REF = '50000000-0000-4000-8000-000000000001'
const UNIT_A = '10000000-0000-4000-8000-00000000000a'
const UNIT_B = '10000000-0000-4000-8000-00000000000b'
const DECISION_ID = '70000000-0000-4000-8000-000000000001'

interface UnitSpec {
  readonly unit_id: string
  readonly assessment_id: string
  readonly head_version?: number
  readonly unit_type?: string
  readonly value?: string
  readonly label_key?: string
  readonly source_object_type?: string
  readonly source_object_id?: string
  readonly source_object_ref_id?: string
  /** When the unit's head last moved; what `units_newer_than_page` is counted against. */
  readonly updated_at?: string
}

/**
 * The default fixture label deliberately is NOT `chat.*`: thread work state is excluded from every
 * object wiki page, so a `chat.` default would render every case in this suite empty and hide what
 * the case is actually about. The exclusion has its own case below.
 */
const DEFAULT_FIXTURE_LABEL = 'initiative.decision'

function contextResponse(units: readonly UnitSpec[]): AtomicContextResponseV2 {
  return {
    schema: 'sara.atomic-context-result.v2',
    status: 'success',
    subject_refs: [{ object_ref_id: OBJECT_REF, object_type: 'contact', object_id: OBJECT_ID }],
    current: {
      units: units.map((unit) => ({
        head: {
          head_key_hash: `${unit.unit_id.slice(-2)}`.repeat(32),
          head_version: unit.head_version ?? 1,
          label_key: unit.label_key ?? DEFAULT_FIXTURE_LABEL,
          label_major_version: 1,
          cardinality_key: `${unit.label_key ?? DEFAULT_FIXTURE_LABEL}:${unit.unit_id}`,
          exposure_state: 'active',
          updated_at: unit.updated_at ?? '2026-08-20T09:00:00.000Z',
        },
        assertion: {
          unit_id: unit.unit_id,
          unit_type: unit.unit_type ?? 'decision',
          label_key: unit.label_key ?? DEFAULT_FIXTURE_LABEL,
          label_schema_version: 1,
          value_type: 'string',
          value: { type: 'string', value: unit.value ?? 'Go with vendor Acme' },
          qualifier_schema_version: 1,
          qualifiers: { schema_id: 'empty.v1', schema_version: 1 },
          observed_at: '2026-07-29T14:00:00.000Z',
          assessment: {
            assessment_id: unit.assessment_id,
            support_state: 'supported',
            confirmation_state: 'system_confirmed',
            authority_class: 'user_statement',
            confidence_kind: 'deterministic',
            limitations: [],
            assessed_at: '2026-07-29T14:00:00.000Z',
          },
          lineage: {
            semantic_fingerprint: 'a1'.repeat(32),
            canonical_meaning_hash: 'a2'.repeat(32),
            source_set_hash: 'a3'.repeat(32),
            evidence_set_hash: 'a4'.repeat(32),
            origin_kind: 'chat_explicit',
            origin_ref: 'chat',
            creation_operation_id: '80000000-0000-4000-8000-000000000001',
            sources: [
              {
                object_ref_id:
                  unit.source_object_ref_id ?? '90000000-0000-4000-8000-000000000001',
                object_type: unit.source_object_type ?? 'chat_thread',
                object_id: unit.source_object_id ?? '20000000-0000-4000-8000-000000000001',
                role: 'terminal',
                source_version: '1',
                source_hash: 'b1'.repeat(32),
                address_hash: 'b2'.repeat(32),
                observed_at: '2026-07-29T14:00:00.000Z',
              },
            ],
            evidence_refs: [],
          },
        },
      })),
      contradictions: [],
    },
    events: [],
    coverage: {
      status: 'complete',
      scanned_head_count: units.length,
      returned_head_count: units.length,
      current_unit_count: units.length,
      contradiction_count: 0,
      evidence_ref_count: 0,
      omitted_head_count: 0,
      omitted_assertion_count: 0,
      continuation_available: false,
      scan_bound_reached: false,
      prepared_requirements: [],
      missing_sources: [],
      limitations: [],
      historical_event_count: 0,
      scanned_event_count: 0,
      omitted_event_count: 0,
    },
    freshness: {
      state: 'current',
      basis: 'source_version_and_prepared_generation',
      latest_head_updated_at: '2026-08-20T09:00:00.000Z',
      oldest_source_observed_at: '2026-07-29T14:00:00.000Z',
    },
    missing_source_state: 'none',
    omissions: {
      total_count: 0,
      policy_filtered_count: 0,
      missing_source_count: 0,
      lineage_bound_exceeded_count: 0,
      incomplete_head_count: 0,
      invalid_contradiction_count: 0,
      contract_rejected_count: 0,
      contract_rejected_head_count: 0,
      contract_rejected_assertion_count: 0,
      contested_assertion_count: 0,
      historical_event_count: 0,
    },
    omitted_count: 0,
    continuation_ref: null,
    unit_set_hash: 'c1'.repeat(32),
    prepared_generation: {
      state: 'current',
      generation_ref: 'c2'.repeat(32),
      latest_generation_number: 1,
      requirements: [],
      omitted_count: 0,
    },
    events_continuation_ref: null,
    limitations: [],
  }
}

function rollout(
  overrides: Partial<AtomicUnitEffectiveRollout> & { capability_id: string }
): AtomicUnitEffectiveRollout {
  return {
    schema: ATOMIC_UNIT_EFFECTIVE_ROLLOUT_SCHEMA,
    tenant_id: TENANT,
    capability_version: '1.0.0',
    stage: 'default',
    enabled: true,
    shadow_evaluation_enabled: true,
    fixture_evaluation_enabled: false,
    materialization_enabled: true,
    consumer_read_enabled: true,
    fallback_allowed: false,
    emergency_disabled: false,
    decision_id: DECISION_ID,
    decision_revision: '7',
    scorecard_id: null,
    scorecard_input_hash: 'd1'.repeat(32),
    state: 'decision_applied',
    reason: 'operator activation',
    ...overrides,
  }
}

/**
 * The two reads the service makes, kept distinct on purpose: `readCurrent` follows the head and
 * `readLastKnown` does not. `invalidate()` reproduces what the `atomic_unit_projection_lifecycle_v1`
 * trigger does on every unit head change -- the head stops exposing anything while the record it
 * pointed at is still perfectly readable -- which is the case the old code answered with a
 * synchronous generation.
 */
class MemoryPersistence implements ObjectWikiProjectionPersistence {
  readonly stored = new Map<string, ObjectWikiStoredProjection>()
  readonly commits: ObjectWikiCommitInput[] = []
  readServableCalls = 0
  private readonly invalidated = new Set<string>()

  async beginSourceAdmissionCertification() {
    return 1
  }

  async certifyCurrent() {
    return 'certified' as const
  }

  async readCurrent(input: { tenantId: string; headKeyHash: string }) {
    if (this.invalidated.has(input.headKeyHash)) return null
    return this.stored.get(input.headKeyHash) ?? null
  }

  async readServable(input: { tenantId: string; headKeyHash: string }) {
    this.readServableCalls += 1
    const stored = this.stored.get(input.headKeyHash)
    if (!stored) return null
    return this.invalidated.has(input.headKeyHash) ? { ...stored, exposed: false } : stored
  }

  /** What the projection lifecycle trigger does: the head stops pointing at the record. */
  invalidate(): void {
    for (const key of this.stored.keys()) this.invalidated.add(key)
  }

  async commit(input: ObjectWikiCommitInput): Promise<ObjectWikiCommitResult> {
    this.commits.push(input)
    const prior = this.stored.get(input.headKeyHash)
    const stored: ObjectWikiStoredProjection = {
      projection_id: `projection-${this.commits.length}`,
      head_version: (prior?.head_version ?? 0) + 1,
      unit_set_hash: input.unitSetHash,
      selection_revision: `${input.fingerprint}/${input.content.generation.state}${
        input.assessmentRevision ? `/assessment:${input.assessmentRevision}` : ''
      }`,
      fingerprint: input.fingerprint,
      generated_at: input.content.generation.generated_at,
      writer_decision_id: input.decision.id,
      content: input.content,
      exposed: true,
      source_admission_certified: true,
      source_refresh_pending: false,
    }
    this.stored.set(input.headKeyHash, stored)
    this.invalidated.delete(input.headKeyHash)
    return {
      status: 'committed',
      projection_id: stored.projection_id,
      head_version: stored.head_version,
    }
  }
}

/**
 * The regeneration queue, with the two rules the service depends on and nothing else: one job per
 * page, and a job that has started stays started. The real coalescing -- one transaction, one
 * per-page advisory lock -- is SQL and lives in `KyselyObjectWikiRegenerationQueue`.
 */
class MemoryQueue implements ObjectWikiRegenerationQueuePort {
  readonly enqueued: ObjectWikiRegenerationRequest[] = []
  private readonly jobs = new Map<string, ObjectWikiRegenerationJobState>()
  failWith: Error | null = null
  // What `peek()` reports next, independent of `jobs` -- `jobs` is only what `enqueue()` tracked,
  // and issue 0889 is exactly a case where a page's live `peek()` answer (idle, once a later job
  // settled the earlier failure) must not be reconstructed from -- or contaminated by -- whatever
  // `enqueue()` last recorded for that page.
  private peekOverride: ObjectWikiRegenerationJobState | null = null

  constructor(private readonly clock: () => Date = () => new Date()) {}

  private static key(tenantId: string, objectRefId: string, language: string): string {
    return `${tenantId}:${objectRefId}:${language}`
  }

  async enqueue(request: ObjectWikiRegenerationRequest): Promise<ObjectWikiRegenerationJobState> {
    if (this.failWith) throw this.failWith
    this.enqueued.push(request)
    const key = MemoryQueue.key(request.tenantId, request.objectRefId, request.language)
    const existing = this.jobs.get(key)
    if (existing && existing.status !== 'none' && existing.status !== 'failed') return existing
    const state: ObjectWikiRegenerationJobState = {
      status: 'queued',
      queued_at: this.clock().toISOString(),
      started_at: null,
      last_error_at: existing?.last_error_at ?? null,
      last_error_reason: existing?.last_error_reason ?? null,
    }
    this.jobs.set(key, state)
    return state
  }

  async peek(): Promise<ObjectWikiRegenerationJobState> {
    return this.peekOverride ?? OBJECT_WIKI_REGENERATION_IDLE
  }

  /** Test control: put the page's job into any lifecycle state the page has to disclose. */
  set(objectRefId: string, state: ObjectWikiRegenerationJobState, tenantId = TENANT): void {
    this.jobs.set(MemoryQueue.key(tenantId, objectRefId, 'en'), state)
  }

  /**
   * Test control: what the next `peek()` call answers, standing in for
   * `KyselyObjectWikiRegenerationQueue.peek()`'s real, fixed answer -- idle once the newest
   * SETTLED job for a page is a completion, not the earlier failure `jobs` above may still hold.
   */
  setPeekResult(state: ObjectWikiRegenerationJobState): void {
    this.peekOverride = state
  }
}

function llmOutput(unitAlias = 'u1'): ObjectWikiGenerationAttempt {
  return {
    status: 'ok',
    raw: {
      schema: 'sara.object-wiki-generation.v1',
      summary: { statement: '', unit_ids: [] },
      items: [
        { section: 'decisions', statement: 'Acme is the chosen vendor.', unit_ids: [unitAlias] },
      ],
    },
    model: { provider: 'deepseek', name: 'deepseek-v4-flash' },
    prompt_version: 'object-wiki-generation.v1',
  }
}

interface HarnessOptions {
  units?: readonly UnitSpec[]
  language?: 'de' | 'en'
  /** Units served for a participating thread's `object_ref` id; an absent ref reads as no context. */
  threadUnits?: Readonly<Record<string, readonly UnitSpec[]>>
  /** What the participant-thread resolver answers; the resolver is always composed. */
  participantThreadRefs?: readonly string[]
  /** Participating threads the resolver could not offer the read at all. */
  participantThreadsExcluded?: ReadonlyArray<{
    readonly reason: 'participant_thread_without_units' | 'participant_thread_unresolved'
    readonly ids: readonly string[]
  }>
  rollouts?: Partial<Record<string, AtomicUnitEffectiveRollout>>
  generate?: (
    input: ObjectWikiInput,
    vocabulary: ObjectWikiFamilyVocabulary
  ) => Promise<ObjectWikiGenerationAttempt>
  reviewer?: ObjectWikiProjectionServiceDependencies['reviewer']
  persistReviewDiagnostics?: ObjectWikiProjectionServiceDependencies['persistReviewDiagnostics']
  evidence?: ObjectWikiProjectionServiceDependencies['evidence']
  clock?: () => Date
  contextError?: Error
  /** The page's subject; a contact unless a case is about the initiative family. */
  subject?: ObjectWikiSubject
  /** Virtual-unit providers by registry key (AU6.initiative-wiki); none composed by default. */
  virtualUnits?: ObjectWikiVirtualUnitProviders
  onVirtualUnitError?: (error: unknown, providerKey: string) => void
}

function harness(options: HarnessOptions = {}) {
  const subject: ObjectWikiSubject = options.subject ?? {
    object_type: 'contact',
    object_id: OBJECT_ID,
    object_ref_id: OBJECT_REF,
    display_name: 'Nora Sonntag',
  }
  let units = options.units ?? [
    { unit_id: UNIT_A, assessment_id: '30000000-0000-4000-8000-000000000001' },
  ]
  let threadUnits: Readonly<Record<string, readonly UnitSpec[]>> = options.threadUnits ?? {}
  let participantThreadRefs = options.participantThreadRefs ?? []
  const persistence = new MemoryPersistence()
  const queue = new MemoryQueue(options.clock)
  // The cheap staleness signal, as the read path sees it: a count, not a unit read. The harness
  // derives it from the fixture's own `updated_at` values so a test moves a unit the same way the
  // product does.
  const staleness = {
    unitsNewer: 0,
    calls: 0,
    async countUnitsNewerThan(input: {
      readonly tenantId: string
      readonly objectRefIds: readonly string[]
      readonly since: string
    }) {
      staleness.calls += 1
      const boundary = Date.parse(input.since)
      const watched = new Set(input.objectRefIds)
      const all = [...units, ...Object.values(threadUnits).flat()]
      return all.filter((unit) => {
        const owner = units.includes(unit) ? OBJECT_REF : threadRefOf(unit)
        const moved = Date.parse(unit.updated_at ?? '2026-08-20T09:00:00.000Z')
        return watched.has(owner) && !Number.isNaN(moved) && moved > boundary
      }).length
    },
  }
  const threadRefOf = (unit: UnitSpec): string =>
    Object.entries(threadUnits).find(([, specs]) => specs.includes(unit))?.[0] ?? OBJECT_REF
  const generated: ObjectWikiInput[] = []
  // What the served read must NOT do. Reading the context is 2.4 s to resolve participating threads
  // plus 57.7 s to read them at 106 threads (measured on dev), and the ruling is that a stored page
  // is instant.
  const contextReads: string[] = []
  let threadResolutions = 0
  const rollouts: Record<string, AtomicUnitEffectiveRollout> = {
    [OBJECT_WIKI_PROJECTION_CAPABILITY_ID]: rollout({
      capability_id: OBJECT_WIKI_PROJECTION_CAPABILITY_ID,
    }),
    [OBJECT_WIKI_EDIT_CAPABILITY_ID]: rollout({ capability_id: OBJECT_WIKI_EDIT_CAPABILITY_ID }),
    ...options.rollouts,
  }
  const service = new ObjectWikiProjectionService({
    cachedSourceAdmission: {
      async certifyProjection() {
        return {
          admitted: true,
          manifest: {
            sourceObjectRefIds: [],
            sourceAccountIds: [],
            externalContainerIds: [],
            chatMessageIds: [],
            emailMessageIds: [],
            emailThreadIds: [],
            emailAttachmentIds: [],
          },
        }
      },
      async certifySourceRefs(input) {
        return {
          admitted: true,
          manifest: {
            sourceObjectRefIds: [...input.sourceObjectRefIds],
            sourceAccountIds: [],
            externalContainerIds: [],
            chatMessageIds: [],
            emailMessageIds: [],
            emailThreadIds: [],
            emailAttachmentIds: [],
          },
        }
      },
    },
    contextRead: {
      async execute(request: { readonly object_ref_id: string }) {
        contextReads.push(request.object_ref_id)
        if (options.contextError) throw options.contextError
        const served =
          request.object_ref_id === subject.object_ref_id
            ? units
            : threadUnits[request.object_ref_id]
        return {
          profile: 'current' as const,
          rollout_cell_id: 'cell',
          context: served === undefined ? undefined : contextResponse(served),
        }
      },
    },
    participantThreads: {
      async resolveThreadRefs() {
        threadResolutions += 1
        return { refs: participantThreadRefs, excluded: options.participantThreadsExcluded ?? [] }
      },
    },
    rollout: {
      async getEffectiveRollout(key) {
        return (
          rollouts[key.capability_id] ??
          rollout({
            capability_id: key.capability_id,
            state: 'decision_missing',
            enabled: false,
            decision_id: null,
            decision_revision: null,
            scorecard_input_hash: null,
            stage: 'disabled',
            reason:
              'Atomic Units are disabled until a governed decision enables this exact tenant, capability, and version.',
          })
        )
      },
    },
    persistence,
    generator: {
      async generate(input, vocabulary) {
        generated.push(input)
        return options.generate ? options.generate(input, vocabulary) : llmOutput()
      },
    },
    persistReviewDiagnostics: options.persistReviewDiagnostics,
    reviewer: options.reviewer ?? {
      async review(input) {
        return {
          content: input.content,
          review: {
            schema: 'object_wiki.semantic_review.v1' as const,
            reviewed_at: input.now,
            events: [],
          },
        }
      },
    },
    evidence: options.evidence ?? {
      async read() {
        return { status: 'unavailable' as const, reason: 'source_unavailable' as const }
      },
    },
    citations: {
      async resolve(input) {
        return new Map(
          input.sources.map((source) => [
            source.source_ref,
            {
              source_ref: source.source_ref,
              object_type: source.object_type,
              label: `Chat · thread · ${source.object_id.slice(0, 8)}`,
              observed_at: source.observed_at,
              href: null,
            },
          ])
        )
      },
    },
    subjects: {
      async resolve() {
        return subject
      },
    },
    ...(options.virtualUnits ? { virtualUnits: options.virtualUnits } : {}),
    ...(options.onVirtualUnitError ? { onVirtualUnitError: options.onVirtualUnitError } : {}),
    queue,
    staleness,
    labelRegistryVersion: '1',
    clock: options.clock,
  })
  const subjectInput = {
    tenantId: TENANT,
    userId: USER,
    objectType: subject.object_type,
    objectId: subject.object_id,
    language: options.language ?? 'en',
  }
  const read = () => service.read(subjectInput)
  const regenerate = () => service.regenerate(subjectInput)
  return {
    service,
    persistence,
    queue,
    staleness,
    generated,
    contextReads,
    threadResolutions: () => threadResolutions,
    read,
    regenerate,
    subjectInput,
    setUnits: (next: readonly UnitSpec[]) => {
      units = next
    },
    setThreadUnits: (next: Readonly<Record<string, readonly UnitSpec[]>>) => {
      threadUnits = next
    },
    setParticipantThreadRefs: (next: readonly string[]) => {
      participantThreadRefs = next
    },
  }
}

function itemsOf(page: ObjectWikiPage, key: string) {
  return page.sections.find((section) => section.key === key)?.items ?? []
}

/** Everything a reader of the page would actually see, in any section. */
function renderedText(page: ObjectWikiPage): string {
  return page.sections.flatMap((section) => section.items.map((item) => item.statement)).join('\n')
}

describe('ObjectWikiProjectionService', () => {
  it.each([
    ['contact', 'object-wiki-generation.v13'],
    ['company', 'object-wiki-generation.v11'],
    ['initiative', 'object-wiki-generation.v11'],
  ] as const)('keeps %s generation, persistence, and legacy reuse on its family version', async (objectType, version) => {
    const generator = new ObjectWikiProjectionGenerator({ async complete() {
      const attempt = llmOutput()
      return { status: 'ok', content: JSON.stringify(attempt.status === 'ok' ? attempt.raw : {}),
        provider: 'deepseek', model: 'synthetic-model' }
    } })
    const h = harness({ subject: { object_type: objectType, object_id: OBJECT_ID,
      object_ref_id: OBJECT_REF, display_name: 'Version scope fixture' },
      generate: (input, vocabulary) => generator.generate(input, vocabulary,
        { tenantId: TENANT, userId: USER }) })
    await h.regenerate()
    const content = h.persistence.commits.at(-1)!.content
    const assembled = h.generated[0]!
    const identity = { language: h.subjectInput.language, prompt_version: version,
      renderer_version: OBJECT_WIKI_RENDERER_VERSION, family_schema: assembled.family_schema,
      model_output_budget: OBJECT_WIKI_MODEL_MAX_TOKENS,
      generation_unit_budget: OBJECT_WIKI_MAX_GENERATION_UNITS }
    expect(content.generation.prompt_version).toBe(version)
    expect(content.generation_identity).toBe(computeObjectWikiGenerationIdentity(identity))
    expect(content.generation.fingerprint).toBe(computeObjectWikiFingerprint({ ...identity,
      unit_set_hash: assembled.unit_set_hash, assessment_ids: assembled.assessment_ids,
      heads: assembled.heads }))
    expect((await h.read()).generation.state).toBe('current')
    const [key, stored] = [...h.persistence.stored.entries()][0]!
    const { generation_identity: _identity, ...legacy } = stored.content
    h.persistence.stored.set(key, { ...stored, content: { ...legacy,
      generation: { ...legacy.generation, prompt_version: 'object-wiki-generation.v11' } } })
    const served = await h.read()
    expect(served.generation.state).toBe(objectType === 'contact' ? 'regenerating' : 'current')
    expect(h.queue.enqueued).toHaveLength(objectType === 'contact' ? 1 : 0)
  })

  it('pairs a fresh epoch with exact-source admission after generation', async () => {
    const sourceObjectRefId = '90000000-0000-4000-8000-000000000077'
    const participantThreadRef = '50000000-0000-4000-8000-000000000077'
    const order: string[] = []
    const h = harness({
      units: [
        {
          unit_id: UNIT_A,
          assessment_id: '30000000-0000-4000-8000-000000000001',
          source_object_ref_id: sourceObjectRefId,
        },
      ],
      participantThreadRefs: [participantThreadRef],
      threadUnits: { [participantThreadRef]: [] },
      generate: async () => {
        order.push('generate')
        return llmOutput()
      },
    })
    const deps = (h.service as unknown as { deps: ObjectWikiProjectionServiceDependencies }).deps
    const certifications = vi
      .spyOn(deps.cachedSourceAdmission, 'certifySourceRefs')
      .mockImplementation(async (input) => {
        order.push('certify')
        return {
          admitted: true,
          manifest: {
            sourceObjectRefIds: [...input.sourceObjectRefIds],
            sourceAccountIds: order.includes('begin') ? ['fresh-account'] : ['initial-account'],
            externalContainerIds: [],
            chatMessageIds: [],
            emailMessageIds: [],
            emailThreadIds: [],
            emailAttachmentIds: [],
          },
        }
      })
    vi.spyOn(h.persistence, 'beginSourceAdmissionCertification').mockImplementation(async () => {
      order.push('begin')
      return 11217
    })

    await h.regenerate()

    expect(order).toEqual(['certify', 'generate', 'begin', 'certify'])
    expect(certifications).toHaveBeenCalledTimes(2)
    for (const [input] of certifications.mock.calls) {
      expect(input).toEqual({
        tenantId: TENANT,
        userId: USER,
        sourceObjectRefIds: [OBJECT_REF, sourceObjectRefId],
        scopeObjectRefIds: [participantThreadRef],
      })
    }
    expect(h.persistence.commits).toHaveLength(1)
    expect(h.persistence.commits[0]).toMatchObject({
      sourceAdmissionEpoch: 11217,
      sourceAdmissionManifest: { sourceAccountIds: ['fresh-account'] },
    })
    expect(h.generated).toHaveLength(1)
  })

  it('hands its source admission to the model call for a retry or a fallback', async () => {
    const h = harness()
    const deps = (h.service as unknown as { deps: ObjectWikiProjectionServiceDependencies }).deps
    const generate = vi.spyOn(deps.generator, 'generate')
    await h.regenerate()
    const { recheckSource } = generate.mock.calls[0]![2]
    await expect(recheckSource!()).resolves.toBeUndefined()
    vi.spyOn(deps.cachedSourceAdmission, 'certifySourceRefs').mockResolvedValue({ admitted: false } as never)
    await expect(recheckSource!()).rejects.toThrow('OBJECT_WIKI_SOURCE_WITHDRAWN')
  })

  it('does not commit when an exact source is no longer admitted after generation', async () => {
    const h = harness()
    const deps = (h.service as unknown as { deps: ObjectWikiProjectionServiceDependencies }).deps
    vi.spyOn(deps.cachedSourceAdmission, 'certifySourceRefs')
      .mockResolvedValueOnce({
        admitted: true,
        manifest: {
          sourceObjectRefIds: [OBJECT_REF],
          sourceAccountIds: [],
          externalContainerIds: [],
          chatMessageIds: [],
          emailMessageIds: [],
          emailThreadIds: [],
          emailAttachmentIds: [],
        },
      })
      .mockResolvedValueOnce({
        admitted: false,
        manifest: {
          sourceObjectRefIds: [],
          sourceAccountIds: [],
          externalContainerIds: [],
          chatMessageIds: [],
          emailMessageIds: [],
          emailThreadIds: [],
          emailAttachmentIds: [],
        },
      })

    await expect(h.regenerate()).rejects.toThrow('OBJECT_WIKI_SOURCE_ADMISSION_REJECTED')
    expect(h.generated).toHaveLength(1)
    expect(h.persistence.commits).toHaveLength(0)
  })

  it('keeps the commit fence for an admission change during final certification', async () => {
    const h = harness()
    vi.spyOn(h.persistence, 'commit').mockResolvedValueOnce({
      status: 'admission_epoch_conflict',
    })

    await expect(h.regenerate()).rejects.toThrow(
      'OBJECT_WIKI_SOURCE_ADMISSION_EPOCH_CONFLICT'
    )
    expect(h.generated).toHaveLength(1)
  })

  it('persists and serves the governed review that rewords the June planned-admin claim', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const persistReviewDiagnostics = vi.fn(async () => undefined)
    const sourceId = '20000000-0000-4000-8000-000000000099'
    const reviewerModel = {
      complete: vi.fn(async (request: { user: string }) => {
        const data = JSON.parse(request.user) as {
          candidates: Array<{
            candidate_id: string
            statement: string
            evidence: Array<{
              sources: Array<{ source_context?: string; observed_at?: string }>
            }>
          }>
        }
        return {
          status: 'ok' as const,
          provider: 'openai',
          model: 'reviewer',
          content: JSON.stringify({
            schema: 'object_wiki.semantic_review.v1',
            verdicts: data.candidates.map((candidate) => ({
              candidate_id: candidate.candidate_id,
              outcome: 'stale',
              action: 'reword',
              replacement:
                'Nora freute sich im Juni 2026 über den geplanten Adminbereich der Auftragszone-Suche.',
              context_faithfulness: 'faithful',
              current_state_support: 'not_claimed',
              rendered_language: 'de',
            })),
          }),
        }
      }),
    }
    const h = harness({
      persistReviewDiagnostics,
      language: 'de',
      units: [
        {
          unit_id: UNIT_A,
          assessment_id: '30000000-0000-4000-8000-000000000001',
          label_key: 'person.attribute',
          unit_type: 'fact',
          value: 'Freude über den geplanten Adminbereich der Auftragszone-Suche',
          source_object_type: 'email_message',
          source_object_id: sourceId,
        },
      ],
      generate: async (input) => ({
        status: 'ok',
        raw: {
          schema: 'sara.object-wiki-generation.v1',
          summary: {
            statement: 'Nora freut sich aktuell über den Adminbereich.',
            unit_ids: [input.units[0]!.alias],
          },
          items: [
            {
              section: 'current',
              statement: 'Nora freut sich aktuell über den Adminbereich.',
              unit_ids: [input.units[0]!.alias],
            },
          ],
        },
        model: { provider: 'openai', name: 'writer' },
        prompt_version: 'object-wiki-generation.v5',
      }),
      reviewer: new ObjectWikiSemanticReviewer(
        reviewerModel,
        `shared voice\n${OBJECT_WIKI_SEMANTIC_REVIEW_RULES}`
      ),
      evidence: {
        async read(input) {
          expect(input.sourceRef).toBe(`email_message:${sourceId}`)
          return {
            status: 'ok',
            source_context: 'AW: Pflichtenheft Suche Auftragszone',
            evidence: {
              projection_id: input.projectionId,
              item_key: input.itemKey,
              claim: 'candidate',
              source_ref: input.sourceRef,
              why_cited: 'supporting',
              original_passage:
                'Im Juni 2026 schrieb Nora, sie freue sich über den geplanten Adminbereich der Auftragszone-Suche.',
              locator: {
                type: 'text_span',
                start_offset: 0,
                end_offset: 106,
                offset_unit: 'utf16_code_unit',
              },
              source_version: '1',
              source_hash: 'ab'.repeat(32),
              observed_at: '2026-06-22T09:00:00.000Z',
              href: null,
            },
          }
        },
      },
    })

    const generated = await h.service.regenerate(h.subjectInput, {
      assessmentRevision: '60000000-0000-4000-8000-000000000001',
      assessmentGeneration: 7,
    })
    expect(generated.summary?.statement).toContain('im Juni 2026')
    expect(generated.generation.semantic_review).toMatchObject({
      schema: 'object_wiki.semantic_review.v1',
      events: [
        expect.objectContaining({
          outcome: 'reworded',
          verdict: 'stale',
          original_statement: 'Nora freut sich aktuell über den Adminbereich.',
        }),
        expect.objectContaining({ outcome: 'reworded', verdict: 'stale' }),
      ],
    })
    expect(h.persistence.commits[0]?.assessmentRevision).toBe(
      '60000000-0000-4000-8000-000000000001'
    )
    expect(persistReviewDiagnostics).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT,
      jobId: '60000000-0000-4000-8000-000000000001',
      generation: 7,
      diagnostics: expect.objectContaining({
        candidate_ids: expect.arrayContaining(['summary:0']),
        deterministic_candidate_ids: expect.any(Array),
        raw_verdict_fields: expect.arrayContaining([expect.objectContaining({
          rendered_language: 'de', action: 'reword',
        })]),
      }),
    }))
    const reviewData = JSON.parse(reviewerModel.complete.mock.calls[0][0].user)
    expect(reviewData.candidates[0].evidence[0].sources[0]).toMatchObject({
      source_context: 'AW: Pflichtenheft Suche Auftragszone',
      observed_at: '2026-06-22T09:00:00.000Z',
    })

    const served = await h.read()
    expect(served.projection?.projection_id).toBe(generated.projection?.projection_id)
    expect(served.generation.semantic_review).toEqual(generated.generation.semantic_review)
    expect(reviewerModel.complete).toHaveBeenCalledTimes(1)
    const auditCall = info.mock.calls.find(([label]) =>
      label === '[object-wiki] semantic review coverage')
    expect(auditCall).toBeDefined()
    const audit = JSON.parse(auditCall![1] as string)
    expect(audit).toMatchObject({
      event: 'completed',
      job_id: '60000000-0000-4000-8000-000000000001',
      generation: 7,
      fingerprint: generated.generation.fingerprint,
      reviewed_at: expect.any(String),
    })
    expect(audit.candidate_ids).toEqual(expect.arrayContaining([
      'summary:0',
      expect.stringMatching(/^item:/),
    ]))
    expect(audit.verdict_actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'reword' }),
    ]))
    expect(JSON.stringify(audit)).not.toContain('Nora freut sich aktuell')
    info.mockRestore()
  })

  it('binds two merged units from one email to their own governed passages', async () => {
    const sourceId = '20000000-0000-4000-8000-000000000098'
    let reviewData: {
      candidates: Array<{
        candidate_id: string
        evidence: Array<{
          unit_id: string
          sources: Array<{ passage?: string }>
        }>
      }>
    } | null = null
    const reviewerModel = {
      complete: vi.fn(async (request: { user: string }) => {
        reviewData = JSON.parse(request.user)
        return {
          status: 'ok' as const,
          provider: 'openai',
          model: 'reviewer',
          content: JSON.stringify({
            schema: 'object_wiki.semantic_review.v1',
            verdicts: reviewData!.candidates.map((candidate) => ({
              candidate_id: candidate.candidate_id,
              outcome: 'supported',
              action: 'keep',
              context_faithfulness: 'faithful',
              current_state_support: 'not_claimed',
              rendered_language: 'en',
            })),
          }),
        }
      }),
    }
    const h = harness({
      units: [UNIT_A, UNIT_B].map((unitId, index) => ({
        unit_id: unitId,
        assessment_id: `30000000-0000-4000-8000-00000000000${index + 1}`,
        value: index === 0 ? 'Adminbereich geplant' : 'Suche in Arbeit',
        source_object_type: 'email_message',
        source_object_id: sourceId,
      })),
      generate: async (input) => ({
        status: 'ok',
        raw: {
          schema: 'sara.object-wiki-generation.v1',
          summary: { statement: '', unit_ids: [] },
          items: [
            {
              section: 'current',
              statement: 'Adminbereich und Suche sind geplant.',
              unit_ids: input.units.map((unit) => unit.alias),
            },
          ],
        },
        model: { provider: 'openai', name: 'writer' },
        prompt_version: 'object-wiki-generation.v5',
      }),
      reviewer: new ObjectWikiSemanticReviewer(
        reviewerModel,
        `shared voice\n${OBJECT_WIKI_SEMANTIC_REVIEW_RULES}`
      ),
      evidence: {
        async read(input) {
          const item = input.page.sections
            .flatMap((section) => section.items)
            .find((candidate) => candidate.item_key === input.itemKey)!
          expect(item.unit_ids).toHaveLength(1)
          const unitId = item.unit_ids[0]!
          return {
            status: 'ok',
            evidence: {
              projection_id: input.projectionId,
              item_key: input.itemKey,
              claim: item.statement,
              source_ref: input.sourceRef,
              why_cited: 'supporting',
              original_passage: unitId === UNIT_A ? 'Passage A' : 'Passage B',
              locator: {
                type: 'text_span',
                start_offset: 0,
                end_offset: 9,
                offset_unit: 'utf16_code_unit',
              },
              source_version: '1',
              source_hash: unitId === UNIT_A ? 'aa'.repeat(32) : 'bb'.repeat(32),
              observed_at: '2026-06-22T09:00:00.000Z',
              href: null,
            },
          }
        },
      },
    })

    await h.regenerate()

    const evidence = reviewData!.candidates.find((entry) => entry.candidate_id.startsWith('item:'))!
      .evidence
    expect(evidence.map((unit) => [unit.unit_id, unit.sources[0]?.passage])).toEqual([
      [UNIT_A, 'Passage A'],
      [UNIT_B, 'Passage B'],
    ])
  })

  it('uses only fully readable summary support while rejecting an unavailable home item', async () => {
    const availableSourceId = '20000000-0000-4000-8000-000000000096'
    const unavailableSourceId = '20000000-0000-4000-8000-000000000097'
    let reviewData: {
      candidates: Array<{
        candidate_id: string
        unit_ids: string[]
        evidence: Array<{ unit_id: string }>
        omitted_summary_support?: Array<{
          unit_id: string
          reasons: Array<{ source_ref: string; reason: string }>
        }>
      }>
    } | null = null
    const reviewerModel = {
      complete: vi.fn(async (request: { user: string }) => {
        reviewData = JSON.parse(request.user)
        return {
          status: 'ok' as const,
          provider: 'openai',
          model: 'reviewer',
          content: JSON.stringify({
            schema: 'object_wiki.semantic_review.v1',
            verdicts: reviewData!.candidates.map((candidate) => ({
              candidate_id: candidate.candidate_id,
              outcome: 'supported',
              action: 'keep',
              context_faithfulness: 'faithful',
              current_state_support: 'not_claimed',
              rendered_language: 'en',
            })),
          }),
        }
      }),
    }
    const h = harness({
      units: [
        {
          unit_id: UNIT_A,
          assessment_id: '30000000-0000-4000-8000-000000000001',
          value: 'Supported fact',
          source_object_type: 'email_message',
          source_object_id: availableSourceId,
        },
        {
          unit_id: UNIT_B,
          assessment_id: '30000000-0000-4000-8000-000000000002',
          value: 'Unavailable legacy fact',
          source_object_type: 'email_message',
          source_object_id: unavailableSourceId,
        },
      ],
      generate: async (input) => ({
        status: 'ok',
        raw: {
          schema: 'sara.object-wiki-generation.v1',
          summary: {
            statement: 'Nora has one supported and one legacy fact.',
            unit_ids: input.units.map((unit) => unit.alias),
          },
          items: input.units.map((unit) => ({
            section: 'current' as const,
            statement: unit.unit_id === UNIT_A ? 'Supported fact.' : 'Unavailable legacy fact.',
            unit_ids: [unit.alias],
          })),
        },
        model: { provider: 'openai', name: 'writer' },
        prompt_version: 'object-wiki-generation.v5',
      }),
      reviewer: new ObjectWikiSemanticReviewer(
        reviewerModel,
        `shared voice\n${OBJECT_WIKI_SEMANTIC_REVIEW_RULES}`
      ),
      evidence: {
        async read(input) {
          if (input.sourceRef === `email_message:${unavailableSourceId}`) {
            return { status: 'unavailable', reason: 'source_unavailable' }
          }
          return {
            status: 'ok',
            source_context: 'Supported project source',
            evidence: {
              projection_id: input.projectionId,
              item_key: input.itemKey,
              claim: 'candidate',
              source_ref: input.sourceRef,
              why_cited: 'supporting',
              original_passage: 'Supported original passage.',
              locator: {
                type: 'text_span',
                start_offset: 0,
                end_offset: 27,
                offset_unit: 'utf16_code_unit',
              },
              source_version: '1',
              source_hash: 'ab'.repeat(32),
              observed_at: '2026-06-22T09:00:00.000Z',
              href: null,
            },
          }
        },
      },
    })

    const generated = await h.regenerate()

    const summary = reviewData!.candidates.find((entry) => entry.candidate_id === 'summary:0')!
    expect(summary).toMatchObject({
      unit_ids: [UNIT_A, UNIT_B],
      evidence: [{ unit_id: UNIT_A }],
      omitted_summary_support: [{
        unit_id: UNIT_B,
        reasons: [{
          source_ref: `email_message:${unavailableSourceId}`,
          reason: 'source_unavailable',
        }],
      }],
    })
    expect(generated.summary?.unit_ids).toEqual([UNIT_A])
    expect(generated.sections
      .filter((section) => section.key !== 'recent_changes' && section.key !== 'sources')
      .flatMap((section) => section.items)
      .map((entry) => entry.unit_ids)).toEqual([[UNIT_A]])
    expect(generated.generation.semantic_review?.events).toContainEqual(expect.objectContaining({
      verdict: 'source_unavailable',
      unit_ids: [UNIT_B],
    }))
    expect(reviewerModel.complete).toHaveBeenCalledOnce()
  })

  it('reviews deterministic fallback content before it can be persisted', async () => {
    const review = vi.fn(async (input: Parameters<ObjectWikiSemanticReviewer['review']>[0]) => ({
      content: input.content,
      review: {
        schema: 'object_wiki.semantic_review.v1' as const,
        reviewed_at: input.now,
        events: [],
      },
    }))
    const h = harness({
      generate: async () => ({
        status: 'unavailable',
        reason: 'WORKLOAD_DISABLED',
        detail: 'fixture',
        provider: null,
        model: null,
      }),
      reviewer: { review },
    })

    const generated = await h.regenerate()

    expect(generated.generation.state).toBe('deterministic')
    expect(review).toHaveBeenCalledTimes(1)
    expect(h.persistence.commits[0]?.content.generation.semantic_review).toEqual({
      schema: 'object_wiki.semantic_review.v1',
      reviewed_at: expect.any(String),
      events: [],
    })
  })

  it('keeps the dated German contact through failed reviews, publishes once and drops a revoked head', async () => {
    let now = new Date('2026-11-16T12:00:00Z')
    const review = vi.fn(async (input: Parameters<ObjectWikiSemanticReviewer['review']>[0]) => ({
      content: input.content,
      review: { schema: 'object_wiki.semantic_review.v1' as const, reviewed_at: input.now, events: [] },
    }))
    const h = harness({ language: 'de', clock: () => now, reviewer: { review } })
    const rebuild = () => h.service.regenerate(h.subjectInput, { assessmentRevision: String(now.getTime()) })
    const first = await rebuild()
    now = new Date('2026-12-26T14:19:00Z')
    for (const reason of ['Duplicate evidence candidate id.', 'Unknown evidence candidate id.',
      'Summary correction is not grounded in its supporting facts.']) {
      review.mockRejectedValueOnce(new ObjectWikiSemanticReviewError(
        reason.startsWith('Summary') ? 'MODEL_OUTPUT_INVALID' : 'INVALID_EVIDENCE', reason))
      await expect(rebuild()).rejects.toThrow(reason)
      h.queue.setPeekResult({ ...OBJECT_WIKI_REGENERATION_IDLE, status: 'failed',
        last_error_at: now.toISOString(), last_error_reason: reason })
      const old = await h.read()
      expect(old.projection).toEqual(first.projection)
      expect(old.generation).toMatchObject({ state: 'stale', generated_at: '2026-11-16T12:00:00.000Z',
        regeneration: { status: 'failed', last_error_reason: reason, units_newer_than_page: null } })
      expect(h.persistence.commits).toHaveLength(1)
    }
    now = new Date('2026-12-26T14:30:00Z')
    const valid = await rebuild()
    expect(valid.projection).not.toEqual(first.projection)
    expect((await h.read()).projection).toEqual(valid.projection)
    expect((await h.read()).generation.regeneration.status).toBe('none')
    expect(h.persistence.commits).toHaveLength(2)
    for (const [key, page] of h.persistence.stored) {
      h.persistence.stored.set(key, { ...page, source_admission_certified: false })
    }
    await expect(h.read()).rejects.toBeInstanceOf(ObjectWikiSafePageUnavailableError)
    expect(h.persistence.commits).toHaveLength(2)
  })

  it('keeps the prior page current when semantic review fails before commit', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const review = vi.fn(async (input: Parameters<ObjectWikiSemanticReviewer['review']>[0]) => ({
      content: input.content,
      review: {
        schema: 'object_wiki.semantic_review.v1' as const,
        reviewed_at: input.now,
        events: [],
      },
    }))
    const h = harness({ reviewer: { review } })
    const first = await h.service.regenerate(h.subjectInput, {
      assessmentRevision: '60000000-0000-4000-8000-000000000001',
    })
    review.mockRejectedValueOnce(new ObjectWikiSemanticReviewError(
      'MODEL_OUTPUT_INVALID', 'semantic reviewer unavailable'
    ))

    await expect(h.service.regenerate(h.subjectInput, {
      assessmentRevision: '60000000-0000-4000-8000-000000000002',
      assessmentGeneration: 3,
    })).rejects.toThrow('semantic reviewer unavailable')

    expect(h.persistence.commits).toHaveLength(1)
    const served = await h.read()
    expect(served.projection?.projection_id).toBe(first.projection?.projection_id)
    const failureCall = info.mock.calls.find(([, detail]) => {
      if (typeof detail !== 'string') return false
      return JSON.parse(detail).event === 'failed'
    })
    expect(JSON.parse(failureCall![1] as string)).toMatchObject({
      event: 'failed',
      job_id: '60000000-0000-4000-8000-000000000002',
      generation: 3,
      failure_code: 'MODEL_OUTPUT_INVALID',
      candidate_ids: expect.arrayContaining([expect.stringMatching(/^item:/)]),
    })
    expect(failureCall![1]).not.toContain('semantic reviewer unavailable')
    info.mockRestore()
  })

  it('generates on a forced run, persists, and serves the hit without a second generation', async () => {
    const h = harness()
    const first = await h.regenerate()
    expect(first.generation.state).toBe('current')
    expect(first.projection).toEqual({
      projection_id: 'projection-1',
      head_version: 1,
      unit_set_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(itemsOf(first, 'decisions').map((item) => [item.rendering, item.unit_ids])).toEqual([
      ['llm', [UNIT_A]],
    ])
    expect(first.actions).toEqual({ enabled: true, reason: null })
    expect(h.persistence.commits[0]!.decision).toEqual({
      id: DECISION_ID,
      revision: 'd1'.repeat(32),
    })

    const second = await h.read()
    expect(h.generated).toHaveLength(1)
    expect(second.generation).toMatchObject({ state: 'current', in_progress: false })
    expect(second.generation.fingerprint).toBe(first.generation.fingerprint)
    expect(second.generation.regeneration).toMatchObject({
      status: 'none',
      units_newer_than_page: 0,
    })
    expect(h.queue.enqueued).toEqual([])
  })

  it('renders what the user knows about Nora and not the goal they are pursuing', async () => {
    // The A/B case behind the vocabulary change: the contact page asked "who is Nora" and could
    // only answer "what is Fabian working on". Person knowledge renders; ephemeral thread state
    // does not. Decisions and commitments are NOT ephemeral — see the case below.
    const contactKnowledge = {
      unit_id: UNIT_A,
      assessment_id: '30000000-0000-4000-8000-000000000001',
      label_key: 'person.attribute',
      unit_type: 'fact',
      value: "Nora' website is norasonntag.com",
    }
    const workState = {
      unit_id: UNIT_B,
      assessment_id: '30000000-0000-4000-8000-000000000002',
      label_key: 'chat.current_goal',
      unit_type: 'state',
      value: 'Ship the Atomic Units wiki',
    }

    // A. the LLM path.
    const llm = harness({
      units: [contactKnowledge, workState],
      generate: async (input) => ({
        status: 'ok',
        raw: {
          schema: 'sara.object-wiki-generation.v1',
          summary: { statement: '', unit_ids: [] },
          items: [
            {
              section: 'current',
              statement: "Nora' website is norasonntag.com.",
              unit_ids: [input.units[0]!.alias],
            },
          ],
        },
        model: { provider: 'deepseek', name: 'deepseek-v4-flash' },
        prompt_version: 'object-wiki-generation.v1',
      }),
    })
    const llmPage = await llm.regenerate()
    expect(llmPage.generation.state).toBe('current')
    // The work-state unit never reaches the model at all.
    expect(llm.generated[0]!.units.map((unit) => unit.label_key)).toEqual(['person.attribute'])
    expect(llm.generated[0]!.units.map((unit) => unit.unit_id)).toEqual([UNIT_A])
    expect(renderedText(llmPage)).toContain('norasonntag.com')
    expect(renderedText(llmPage)).not.toContain('Ship the Atomic Units wiki')
    expect(llmPage.coverage.omitted).toContainEqual(
      // Renderer v6: the entry now also names the ids, so a reader can fetch
      // what the page left out. `objectContaining` keeps this assertion about the reason and the
      // count, which is what this test is testing.
      expect.objectContaining({ reason: 'ephemeral_work_state_excluded', count: 1 })
    )

    // B. the deterministic fallback — same assembled input, no accepted model output to bind.
    const fallback = harness({
      units: [contactKnowledge, workState],
      generate: async () => ({
        status: 'unavailable',
        reason: 'WORKLOAD_DISABLED',
        detail: 'AI_WORKLOAD_CATALOG_VERSION_MISMATCH',
        model: null,
        prompt_version: 'object-wiki-generation.v1',
      }),
    })
    const fallbackPage = await fallback.regenerate()
    expect(fallbackPage.generation.state).toBe('deterministic')
    expect(renderedText(fallbackPage)).toContain('norasonntag.com')
    expect(renderedText(fallbackPage)).not.toContain('Ship the Atomic Units wiki')
    expect(renderedText(fallbackPage)).not.toContain('current goal')
    expect(fallbackPage.coverage.omitted).toContainEqual(
      // Renderer v6: the entry now also names the ids, so a reader can fetch
      // what the page left out. `objectContaining` keeps this assertion about the reason and the
      // count, which is what this test is testing.
      expect.objectContaining({ reason: 'ephemeral_work_state_excluded', count: 1 })
    )
  })

  it('keeps a decision bound to the contact — §27 makes Decisions a wiki section', async () => {
    // The exclusion is ephemeral runtime state, not the `chat.` namespace. "Decided: website
    // feedback by Friday" bound to Nora is knowledge about Nora and belongs on her page.
    const h = harness({
      units: [
        {
          unit_id: UNIT_A,
          assessment_id: '30000000-0000-4000-8000-000000000001',
          label_key: 'chat.confirmed_decision',
          unit_type: 'decision',
          value: 'Website feedback is due Friday',
        },
        {
          unit_id: UNIT_B,
          assessment_id: '30000000-0000-4000-8000-000000000002',
          label_key: 'chat.current_goal',
          unit_type: 'state',
          value: 'Ship the Atomic Units wiki',
        },
      ],
      generate: async () => ({
        status: 'unavailable',
        reason: 'WORKLOAD_DISABLED',
        detail: 'AI_WORKLOAD_CATALOG_VERSION_MISMATCH',
        model: null,
        prompt_version: 'object-wiki-generation.v1',
      }),
    })
    const page = await h.regenerate()
    expect(h.generated[0]!.units.map((unit) => unit.label_key)).toEqual(['chat.confirmed_decision'])
    expect(renderedText(page)).toContain('Website feedback is due Friday')
    expect(renderedText(page)).not.toContain('Ship the Atomic Units wiki')
    expect(itemsOf(page, 'decisions')).toHaveLength(1)
  })

  it('keeps an open question and a commitment bound to the contact', async () => {
    // §27 has Questions and Commitments sections; neither is ephemeral runtime state.
    const h = harness({
      units: [
        {
          unit_id: UNIT_A,
          assessment_id: '30000000-0000-4000-8000-000000000001',
          label_key: 'chat.open_question',
          unit_type: 'open_question',
          value: 'Which Lektorat rate applies?',
        },
        {
          unit_id: UNIT_B,
          assessment_id: '30000000-0000-4000-8000-000000000002',
          label_key: 'chat.commitment',
          unit_type: 'commitment',
          value: 'Nora sends the quote',
        },
      ],
      generate: async () => ({
        status: 'unavailable',
        reason: 'WORKLOAD_DISABLED',
        detail: 'AI_WORKLOAD_CATALOG_VERSION_MISMATCH',
        model: null,
        prompt_version: 'object-wiki-generation.v1',
      }),
    })
    const page = await h.regenerate()
    expect(h.generated[0]!.units).toHaveLength(2)
    expect(renderedText(page)).toContain('Which Lektorat rate applies?')
    expect(renderedText(page)).toContain('Nora sends the quote')
    expect(page.coverage.omitted).not.toContainEqual(
      expect.objectContaining({ reason: 'ephemeral_work_state_excluded' })
    )
  })

  it('drops a pending action, the other half of the ephemeral pair', async () => {
    const h = harness({
      units: [
        {
          unit_id: UNIT_A,
          assessment_id: '30000000-0000-4000-8000-000000000001',
          label_key: 'chat.pending_action',
          unit_type: 'next_action',
          value: 'Send Nora the draft',
        },
      ],
    })
    const page = await h.regenerate()
    // Nothing reached the model at all: with every unit excluded there is nothing to narrate, and
    // an empty unit list is no longer sent to the provider (findings register F13).
    expect(h.generated).toEqual([])
    expect(renderedText(page)).not.toContain('Send Nora the draft')
    expect(page.coverage.omitted).toContainEqual(
      // Renderer v6: the entry now also names the ids, so a reader can fetch
      // what the page left out. `objectContaining` keeps this assertion about the reason and the
      // count, which is what this test is testing.
      expect.objectContaining({ reason: 'ephemeral_work_state_excluded', count: 1 })
    )
  })

  it('leaves the page empty and says so when the thread produced only ephemeral state', async () => {
    const h = harness({
      units: [
        {
          unit_id: UNIT_A,
          assessment_id: '30000000-0000-4000-8000-000000000001',
          label_key: 'chat.current_goal',
          unit_type: 'state',
          value: 'Ship the Atomic Units wiki',
        },
      ],
    })
    const page = await h.regenerate()
    // Nothing reached the model at all: with every unit excluded there is nothing to narrate, and
    // an empty unit list is no longer sent to the provider (findings register F13).
    expect(h.generated).toEqual([])
    expect(renderedText(page)).not.toContain('Ship the Atomic Units wiki')
    expect(page.coverage.complete).toBe(false)
    expect(page.coverage.omitted).toContainEqual(
      // Renderer v6: the entry now also names the ids, so a reader can fetch
      // what the page left out. `objectContaining` keeps this assertion about the reason and the
      // count, which is what this test is testing.
      expect.objectContaining({ reason: 'ephemeral_work_state_excluded', count: 1 })
    )
  })

  it('changes the fingerprint on a new assessment with an unchanged unit set', () => {
    const base = {
      unit_set_hash: 'aa'.repeat(32),
      assessment_ids: ['30000000-0000-4000-8000-000000000001'],
      heads: [['bb'.repeat(32), 1] as const],
      language: 'en' as const,
      prompt_version: 'object-wiki-generation.v1',
      renderer_version: 'object-wiki-renderer.v1',
      family_schema: 'object_wiki.contact.v1',
      model_output_budget: 32_000,
    }
    const confirmed = computeObjectWikiFingerprint({
      ...base,
      assessment_ids: ['30000000-0000-4000-8000-000000000002'],
      heads: [['bb'.repeat(32), 2] as const],
    })
    expect(computeObjectWikiFingerprint(base)).toBe(computeObjectWikiFingerprint({ ...base }))
    expect(confirmed).not.toBe(computeObjectWikiFingerprint(base))
    // The output budget is generation identity (#746 rule): a budget change must re-render.
    expect(computeObjectWikiFingerprint({ ...base, model_output_budget: 4096 })).not.toBe(
      computeObjectWikiFingerprint(base)
    )
  })

  it('enqueues after a Confirm and serves the previous page instead of regenerating', async () => {
    // The Confirm case: same unit, new assessment, so the fingerprint moves. Before the ruling this
    // read awaited the full writer run; now it hands back the page it already has and says why.
    let now = new Date('2026-08-29T10:00:00.000Z')
    const h = harness({ clock: () => now })
    const first = await h.regenerate()
    h.setUnits([
      {
        unit_id: UNIT_A,
        assessment_id: '30000000-0000-4000-8000-000000000009',
        head_version: 2,
        // A Confirm bumps `current_assessment_id`, `head_version` AND `updated_at` on the head, so
        // the cheap count sees it -- measured 2026-09-05. It changes none of the three columns the
        // projection lifecycle trigger watches, so the trigger does not.
        updated_at: '2026-08-29T10:00:20.000Z',
      },
    ])

    now = new Date('2026-08-29T10:00:30.000Z')
    const stale = await h.read()
    expect(h.generated).toHaveLength(1)
    expect(stale.generation).toMatchObject({
      state: 'regenerating',
      in_progress: true,
      reason: 'UNITS_CHANGED',
      fingerprint: first.generation.fingerprint,
    })
    expect(stale.generation.regeneration).toMatchObject({
      status: 'queued',
      queued_at: '2026-08-29T10:00:30.000Z',
    })
    expect(stale.actions).toEqual({ enabled: false, reason: 'PAGE_REGENERATING' })
    expect(h.queue.enqueued).toHaveLength(1)
    expect(h.queue.enqueued[0]).toMatchObject({
      objectRefId: OBJECT_REF,
      language: 'en',
      origin: 'read',
    })
  })

  it('coalesces a burst of reads onto one job and never generates', async () => {
    // The harvest case: 175 re-harvested emails against one contact. Every read notices the page is
    // behind; none of them may start a generation, and together they may leave at most one job.
    let now = new Date('2026-08-29T10:00:00.000Z')
    const h = harness({ clock: () => now })
    await h.regenerate()
    h.setUnits([
      {
        unit_id: UNIT_A,
        assessment_id: '30000000-0000-4000-8000-000000000009',
        head_version: 2,
        // A Confirm bumps `current_assessment_id`, `head_version` AND `updated_at` on the head, so
        // the cheap count sees it -- measured 2026-09-05. It changes none of the three columns the
        // projection lifecycle trigger watches, so the trigger does not.
        updated_at: '2026-08-29T10:00:20.000Z',
      },
    ])

    const pages = []
    for (let read = 0; read < 20; read += 1) {
      now = new Date(Date.parse('2026-08-29T10:00:00.000Z') + read * 1_000)
      pages.push(await h.read())
    }

    expect(h.generated).toHaveLength(1)
    expect(h.queue.enqueued).toHaveLength(20)
    // Twenty requests, one job: every page reports the SAME job, queued at the first read.
    const queuedAt = new Set(pages.map((page) => page.generation.regeneration.queued_at))
    expect([...queuedAt]).toEqual(['2026-08-29T10:00:00.000Z'])
    expect(pages.every((page) => page.generation.state === 'regenerating')).toBe(true)
  })

  it('serves the last page the head pointed at after the lifecycle trigger invalidated it', async () => {
    // The storm path: `atomic_unit_projection_lifecycle_v1` NULLs `current_projection_id` on every
    // unit head change, so `readCurrent` answers null and the old code generated synchronously —
    // which is why a re-harvest turned every chat read into a 128 s wait.
    const h = harness()
    const generated = await h.regenerate()
    h.persistence.invalidate()

    const served = await h.read()
    expect(h.generated).toHaveLength(1)
    expect(served.generation).toMatchObject({
      state: 'regenerating',
      reason: 'PROJECTION_INVALIDATED',
    })
    expect(served.summary).toEqual(generated.summary)
    expect(served.projection?.projection_id).toBe(generated.projection?.projection_id)
  })

  it('discloses a failed job on the page instead of a silently stale one', async () => {
    // Fixed clock: the page's `generated_at` is the watermark the staleness count compares against.
    const h = harness({ clock: () => new Date('2026-08-29T10:00:00.000Z') })
    await h.regenerate()
    h.setUnits([
      {
        unit_id: UNIT_A,
        assessment_id: '30000000-0000-4000-8000-000000000009',
        head_version: 2,
        // A Confirm bumps `current_assessment_id`, `head_version` AND `updated_at` on the head, so
        // the cheap count sees it -- measured 2026-09-05. It changes none of the three columns the
        // projection lifecycle trigger watches, so the trigger does not.
        updated_at: '2026-08-29T10:00:20.000Z',
      },
    ])
    h.queue.set(OBJECT_REF, {
      status: 'failed',
      queued_at: '2026-08-29T10:00:00.000Z',
      started_at: null,
      last_error_at: '2026-08-29T10:04:00.000Z',
      last_error_reason: 'MODEL_FAILED: no content',
    })

    const page = await h.read()
    expect(page.generation.state).toBe('regenerating')
    expect(page.generation.regeneration.last_error_reason).toBe('MODEL_FAILED: no content')
    expect(h.generated).toHaveLength(1)
  })

  it('renders the idle/settled shape once peek() reports the failure was superseded (0889)', async () => {
    // Issue 0889, live on dev-preview 2026-09-07 13:41: `prepared.object_wiki` job d723dcfd
    // completed for the Nora DE page, yet the served page kept showing the earlier failed job
    // because `KyselyObjectWikiRegenerationQueue.peek()` only ever looked at the newest
    // `permanent_error` row. `peek()` itself is fixed and unit-tested in
    // `KyselyObjectWikiRegenerationQueue.test.ts`; this proves the OTHER half -- that this
    // service renders exactly what `peek()` says, with no `last_error`/failure trace of its own,
    // even for a page whose `enqueue()`-tracked job (below) is still a `failed` one. A page is not
    // "behind" here (no unit changed since `regenerate()`), so `serveStored` reaches `peek()`
    // rather than `enqueue()`.
    const h = harness({ clock: () => new Date('2026-08-29T10:00:00.000Z') })
    await h.regenerate()
    // What `enqueue()` last recorded for this page -- deliberately stale, to prove `peek()`'s
    // answer below is what gets served, not this.
    h.queue.set(OBJECT_REF, {
      status: 'failed',
      queued_at: '2026-08-29T09:00:00.000Z',
      started_at: null,
      last_error_at: '2026-08-29T09:04:00.000Z',
      last_error_reason: 'MODEL_FAILED: no content',
    })
    h.queue.setPeekResult(OBJECT_WIKI_REGENERATION_IDLE)

    const page = await h.read()

    expect(page.generation.regeneration).toEqual({
      status: 'none',
      queued_at: null,
      started_at: null,
      last_error_at: null,
      last_error_reason: null,
      units_newer_than_page: 0,
    })
  })

  it('drops a failure the page content has already overtaken, on the served page (0909)', async () => {
    // Issue 0909, measured live on release 2a0efb6f9 (2026-09-08 00:0x): the English contact page
    // for object_ref 1825afaa-c922-4c3f-b001-cac25de25505 reported `failed` with
    // `last_error_at 2026-09-06 09:05:14Z` while its own head record (head_version 7) was
    // generated at 09:09:37Z -- a warning three minutes OLDER than the content carrying it.
    // #831 (issue 0889) cannot decide this and is not the cause: no completed JOB exists after
    // that failure, because head_version 7 was written on a non-queue path. Clock pinned to the
    // page's real write time, so the fixture's timestamps are the measured ones.
    const h = harness({ clock: () => new Date('2026-09-06T09:09:37.000Z') })
    await h.regenerate()
    h.queue.setPeekResult({
      status: 'failed',
      queued_at: '2026-09-06T09:00:00.000Z',
      started_at: null,
      last_error_at: '2026-09-06T09:05:14.000Z',
      last_error_reason: 'MODEL_FAILED: no content',
    })

    const page = await h.read()

    expect(page.generation.regeneration).toEqual({
      status: 'none',
      queued_at: null,
      started_at: null,
      last_error_at: null,
      last_error_reason: null,
      units_newer_than_page: 0,
    })
    expect(page.generation.in_progress).toBe(false)
    // The consumer's view, not the field's: nothing a reader could render as a failure survives.
    expect(JSON.stringify(page)).not.toContain('MODEL_FAILED')
  })

  it('still reports a failure NEWER than the page content, on the served page (0909)', async () => {
    // The negative direction, and the reason the rule is a comparison rather than a suppression:
    // a page that really is behind a failed rewrite must keep saying so. Same fixture as above
    // with the two timestamps swapped -- the failure lands 5 minutes AFTER the page was written.
    const h = harness({ clock: () => new Date('2026-09-06T09:09:37.000Z') })
    await h.regenerate()
    h.queue.setPeekResult({
      status: 'failed',
      queued_at: '2026-09-06T09:10:00.000Z',
      started_at: null,
      last_error_at: '2026-09-06T09:14:51.000Z',
      last_error_reason: 'MODEL_FAILED: no content',
    })

    const page = await h.read()

    expect(page.generation.regeneration).toMatchObject({
      status: 'failed',
      last_error_at: '2026-09-06T09:14:51.000Z',
      last_error_reason: 'MODEL_FAILED: no content',
    })
  })

  it('leaves the 0889 case alone: a failure superseded by a later completed job stays silent', async () => {
    // #831 still decides its own case. `peek()` answers idle because a later job COMPLETED, and
    // the 0909 comparison has nothing to do here -- it never sees a `failed` state at all. The
    // stale state `enqueue()` last recorded for the page must not leak into the served page.
    const h = harness({ clock: () => new Date('2026-09-06T09:09:37.000Z') })
    await h.regenerate()
    h.queue.set(OBJECT_REF, {
      status: 'failed',
      queued_at: '2026-09-06T09:00:00.000Z',
      started_at: null,
      last_error_at: '2026-09-06T09:05:14.000Z',
      last_error_reason: 'MODEL_FAILED: no content',
    })
    h.queue.setPeekResult(OBJECT_WIKI_REGENERATION_IDLE)

    const page = await h.read()

    expect(page.generation.regeneration).toEqual({
      status: 'none',
      queued_at: null,
      started_at: null,
      last_error_at: null,
      last_error_reason: null,
      units_newer_than_page: 0,
    })
    expect(JSON.stringify(page)).not.toContain('MODEL_FAILED')
  })

  it('reads as idle for a page that has never had a job at all (0909)', async () => {
    // The base case the comparison must not disturb: no job has ever run for this page, so the
    // queue answers `none` and the served page says exactly that -- no invented failure, and no
    // invented job either.
    const h = harness({ clock: () => new Date('2026-09-06T09:09:37.000Z') })
    await h.regenerate()

    const page = await h.read()

    expect(page.generation.regeneration).toEqual({
      status: 'none',
      queued_at: null,
      started_at: null,
      last_error_at: null,
      last_error_reason: null,
      units_newer_than_page: 0,
    })
    expect(page.generation.in_progress).toBe(false)
  })

  it('reports a queue that refuses the enqueue as a failed regeneration, and still serves', async () => {
    // Fixed clock: the page's `generated_at` is the watermark the staleness count compares against.
    const h = harness({ clock: () => new Date('2026-08-29T10:00:00.000Z') })
    await h.regenerate()
    h.setUnits([
      {
        unit_id: UNIT_A,
        assessment_id: '30000000-0000-4000-8000-000000000009',
        head_version: 2,
        // A Confirm bumps `current_assessment_id`, `head_version` AND `updated_at` on the head, so
        // the cheap count sees it -- measured 2026-09-05. It changes none of the three columns the
        // projection lifecycle trigger watches, so the trigger does not.
        updated_at: '2026-08-29T10:00:20.000Z',
      },
    ])
    h.queue.failWith = new Error('queue unavailable')

    const page = await h.read()
    expect(page.generation).toMatchObject({ state: 'stale', in_progress: false })
    expect(page.generation.regeneration.status).toBe('failed')
    expect(page.generation.regeneration.last_error_reason).toContain('REGENERATION_ENQUEUE_FAILED')
    expect(h.generated).toHaveLength(1)
  })

  it('serves a stored page without reading a single unit', async () => {
    // The acceptance criterion for the 0851 ruling, as an assertion. Before this, EVERY page view
    // assembled the whole unit context to compute a fingerprint -- 2.4 s to resolve participating
    // threads plus 57.7 s to read them at 106 threads on dev, for a page that had not changed.
    const h = harness({ participantThreadRefs: [THREAD_REF] })
    await h.regenerate()
    const before = h.contextReads.length

    const served = await h.read()

    expect(served.generation.state).toBe('current')
    expect(h.contextReads.length).toBe(before)
    expect(h.threadResolutions()).toBe(1) // the forced generation's, not the read's
    expect(h.generated).toHaveLength(1)
    // One count, and it IS the disclosure: no second query for the same number.
    expect(h.staleness.calls).toBe(1)
    expect(served.generation.regeneration.units_newer_than_page).toBe(0)
  })

  it('watches the participating threads the stored page recorded, not the ones it resolves again', async () => {
    const h = harness({ participantThreadRefs: [THREAD_REF] })
    h.setThreadUnits({
      [THREAD_REF]: [
        {
          unit_id: UNIT_B,
          assessment_id: '30000000-0000-4000-8000-000000000002',
          label_key: 'email.commitment',
          unit_type: 'commitment',
          value: 'Nora sends the quote by Friday',
        },
      ],
    })
    await h.regenerate()
    const committed = h.persistence.commits.at(-1)!
    // The refs travel WITH the page, so the read never pays the resolver again.
    expect(committed.content.included_object_refs).toEqual([OBJECT_REF, THREAD_REF])
  })

  it('rewrites a page whose renderer version moved, with no unit change at all', async () => {
    // The half of the fingerprint that does not depend on the units. A stored page written under a
    // superseded renderer or prompt version, or a changed budget, is owed a rewrite -- and that has
    // to be decidable from the stored row, or the read is back to assembling every unit.
    const h = harness()
    await h.regenerate()
    const stored = [...h.persistence.stored.values()][0]!
    h.persistence.stored.set([...h.persistence.stored.keys()][0]!, {
      ...stored,
      content: { ...stored.content, generation_identity: 'a-superseded-generation-identity' },
    })

    const page = await h.read()
    expect(page.generation).toMatchObject({
      state: 'regenerating',
      reason: 'GENERATION_IDENTITY_CHANGED',
    })
    // Two per ref, not two passes: the forced generation reads the head-backed `current`
    // profile and the head-less `timeline` profile of the same ref.
    expect(h.contextReads.length).toBe(2) // still only the forced generation's
    expect(h.queue.enqueued).toHaveLength(1)
  })

  it('queues a first-ever page without reading its context in the request', async () => {
    const h = harness()
    const error = await h.read().catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(ObjectWikiSafePageUnavailableError)
    expect(error).toMatchObject({
      code: 'WIKI_SAFE_PAGE_UNAVAILABLE',
      reason: 'NO_SAFE_STORED_PAGE',
      regeneration: { status: 'queued' },
    })
    expect(h.generated).toHaveLength(0)
    expect(h.persistence.commits).toHaveLength(0)
    expect(h.contextReads).toEqual([])
    expect(h.threadResolutions()).toBe(0)
    expect(h.queue.enqueued).toHaveLength(1)
    expect(h.queue.enqueued[0]).toMatchObject({ fingerprint: null, origin: 'read' })
  })

  it('runs one generation for two concurrent reads of the same page', async () => {
    let release: (value: ObjectWikiGenerationAttempt) => void = () => {}
    const gate = new Promise<ObjectWikiGenerationAttempt>((resolve) => {
      release = resolve
    })
    const h = harness({ generate: () => gate })
    const reads = Promise.all([h.regenerate(), h.regenerate()])
    await new Promise((resolve) => setTimeout(resolve, 5))
    release(llmOutput())
    const [first, second] = await reads
    expect(h.generated).toHaveLength(1)
    expect(h.persistence.commits).toHaveLength(1)
    expect(second.projection).toEqual(first.projection)
  })

  it('never awaits the generator on the read path, even while a forced run is in flight', async () => {
    // The invariant, stated as a race: a forced regeneration is mid-provider-call and a reader
    // arrives. The reader must answer from what is stored, not join the call.
    let now = new Date('2026-08-29T10:00:00.000Z')
    let release: (value: ObjectWikiGenerationAttempt) => void = () => {}
    let calls = 0
    const h = harness({
      clock: () => now,
      generate: () => {
        calls += 1
        if (calls === 1) return Promise.resolve(llmOutput())
        return new Promise<ObjectWikiGenerationAttempt>((resolve) => {
          release = resolve
        })
      },
    })
    await h.regenerate()
    h.setUnits([
      {
        unit_id: UNIT_B,
        assessment_id: '30000000-0000-4000-8000-000000000003',
        updated_at: '2026-08-29T10:04:00.000Z',
      },
    ])
    now = new Date('2026-08-29T10:05:00.000Z')
    const regeneration = h.regenerate()
    await new Promise((resolve) => setTimeout(resolve, 5))

    const concurrent = await h.read()
    expect(concurrent.generation).toMatchObject({
      state: 'regenerating',
      in_progress: true,
      reason: 'UNITS_CHANGED',
    })
    expect(concurrent.generation.regeneration.units_newer_than_page).toBe(1)

    release(llmOutput())
    const fresh = await regeneration
    expect(fresh.generation.state).toBe('current')
  })

  it('degrades to a complete deterministic page when the workload is unavailable', async () => {
    const h = harness({
      generate: async () => ({
        status: 'unavailable',
        reason: 'WORKLOAD_DISABLED',
        detail: 'AI_WORKLOAD_CATALOG_VERSION_MISMATCH',
        model: null,
        prompt_version: 'object-wiki-generation.v1',
      }),
    })
    const page = await h.regenerate()
    expect(page.generation).toMatchObject({
      state: 'deterministic',
      reason: 'WORKLOAD_DISABLED',
      model: null,
      llm_items_accepted: 0,
      deterministic_items: 1,
    })
    expect(itemsOf(page, 'decisions')).toHaveLength(1)
    expect(page.projection?.projection_id).toBe('projection-1')
    expect(page.actions.enabled).toBe(true)
  })

  it('degrades to deterministic when the model output is rejected by the validator', async () => {
    const h = harness({
      generate: async () => ({
        status: 'ok',
        raw: { schema: 'sara.object-wiki-generation.v1', items: [], surprise: true },
        model: { provider: 'deepseek', name: 'deepseek-v4-flash' },
        prompt_version: 'object-wiki-generation.v1',
      }),
    })
    const page = await h.regenerate()
    expect(page.generation).toMatchObject({ state: 'deterministic', reason: 'GENERATION_REJECTED' })
    expect(page.limitations.some((entry) => entry.startsWith('GENERATION_REJECTED:'))).toBe(true)
  })

  it('preserves the validated contact head when its replacement is rejected', async () => {
    let reject = false
    const h = harness({ generate: async () => reject
      ? { ...llmOutput(), raw: { schema: 'sara.object-wiki-generation.v1', surprise: true } }
      : llmOutput() })
    const accepted = await h.regenerate()
    const committed = h.persistence.commits.length
    // New unit harvests invalidate the head pointer; the last admitted good page still matters.
    h.persistence.invalidate()
    reject = true
    await expect(h.regenerate()).rejects.toMatchObject({
      code: 'OBJECT_WIKI_GENERATION_PRESERVED',
      feedback: { reason: 'OUTPUT_SCHEMA_INVALID' },
      terminal: true,
    })
    const served = await h.read()
    expect(h.persistence.commits).toHaveLength(committed)
    expect(served.projection).toEqual(accepted.projection)
    expect(served.sections).toEqual(accepted.sections)
  })

  it('preserves the validated contact head when the provider is unavailable', async () => {
    let unavailable = false
    const h = harness({ generate: async () => unavailable
      ? { status: 'unavailable', reason: 'MODEL_FAILED', detail: 'provider unavailable',
          model: null, prompt_version: 'object-wiki-generation.v13' }
      : llmOutput() })
    const accepted = await h.regenerate()
    const committed = h.persistence.commits.length
    unavailable = true
    await expect(h.regenerate()).rejects.toMatchObject({
      code: 'OBJECT_WIKI_GENERATION_PRESERVED', terminal: false,
    })
    expect(h.persistence.commits).toHaveLength(committed)
    expect((await h.read()).projection).toEqual(accepted.projection)
  })

  it('does not replace an accepted summary with an empty replacement summary', async () => {
    let removeSummary = false
    const h = harness({ generate: async () => {
      const result = llmOutput()
      if (result.status !== 'ok' || removeSummary) return result
      return { ...result, raw: { ...(result.raw as Record<string, unknown>),
        summary: { statement: 'Acme is the chosen vendor.', unit_ids: ['u1'] } } }
    } })
    const accepted = await h.regenerate()
    expect(accepted.summary).not.toBeNull()
    const committed = h.persistence.commits.length
    removeSummary = true
    await expect(h.regenerate()).rejects.toMatchObject({
      code: 'OBJECT_WIKI_GENERATION_PRESERVED', feedback: { reason: 'SUMMARY_REMOVED' },
    })
    expect(h.persistence.commits).toHaveLength(committed)
    expect((await h.read()).summary).toEqual(accepted.summary)
  })

  it('does not substitute recertification for a requested restore and its fresh authorization', async () => {
    const h = harness()
    await h.regenerate()
    for (const [key, stored] of h.persistence.stored) {
      h.persistence.stored.set(key, { ...stored, source_admission_certified: false })
    }
    await expect(h.service.regenerate(h.subjectInput, { restore: {
      projection_id: '5223a90a-b14b-461a-8df2-72486a249190', request_id: 'restore-test',
    } })).rejects.toMatchObject({ code: 'WIKI_RESTORE_FORBIDDEN' })
    expect(h.persistence.commits).toHaveLength(1)
  })

  it('renders deterministically without the model when the projection is emergency-disabled', async () => {
    const h = harness({
      rollouts: {
        [OBJECT_WIKI_PROJECTION_CAPABILITY_ID]: rollout({
          capability_id: OBJECT_WIKI_PROJECTION_CAPABILITY_ID,
          state: 'emergency_disabled',
          enabled: false,
          emergency_disabled: true,
          stage: 'disabled',
        }),
      },
    })
    const page = await h.regenerate()
    expect(h.generated).toHaveLength(0)
    expect(page.generation).toMatchObject({
      state: 'deterministic',
      reason: 'ROLLOUT_EMERGENCY_DISABLED',
    })
    expect(page.projection).not.toBeNull()
  })

  it('returns a disabled page that says why when the governed decision is missing', async () => {
    const h = harness({
      rollouts: {
        [OBJECT_WIKI_PROJECTION_CAPABILITY_ID]: rollout({
          capability_id: OBJECT_WIKI_PROJECTION_CAPABILITY_ID,
          state: 'decision_missing',
          enabled: false,
          stage: 'disabled',
          decision_id: null,
          decision_revision: null,
          scorecard_input_hash: null,
          reason:
            'Atomic Units are disabled until a governed decision enables this exact tenant, capability, and version.',
        }),
      },
    })
    const page = await h.regenerate()
    expect(h.generated).toHaveLength(0)
    expect(h.persistence.commits).toHaveLength(0)
    expect(page.generation).toMatchObject({
      state: 'disabled',
      in_progress: false,
      reason: 'ROLLOUT_DENIED:decision_missing',
    })
    expect(page.projection).toBeNull()
    expect(page.actions).toEqual({ enabled: false, reason: 'NO_PROJECTION' })
    expect(page.limitations).toContain('ROLLOUT_DENIED:decision_missing')
    expect(page.limitations).toContain(
      'Atomic Units are disabled until a governed decision enables this exact tenant, capability, and version.'
    )
    // The units the AU4 read allowed are still shown, verbatim.
    expect(itemsOf(page, 'decisions').map((item) => item.rendering)).toEqual(['deterministic'])
    expect(page.sections.map((section) => section.key)).toEqual([...WIKI_SECTION_KEYS])
  })

  it('disables actions when the edit capability has no decision', async () => {
    const h = harness({
      rollouts: {
        [OBJECT_WIKI_EDIT_CAPABILITY_ID]: rollout({
          capability_id: OBJECT_WIKI_EDIT_CAPABILITY_ID,
          state: 'decision_missing',
          enabled: false,
          stage: 'disabled',
        }),
      },
    })
    const page = await h.regenerate()
    expect(page.actions).toEqual({ enabled: false, reason: 'WIKI_ACTIONS_DECISION_MISSING' })
  })

  it('maps an AU4 regeneration denial to a rollout-denied error and an unknown subject to not found', async () => {
    const denied = harness({
      contextError: new AtomicContextReadDisabledError('decision_missing', 'disabled', 'no cell'),
    })
    await expect(denied.regenerate()).rejects.toBeInstanceOf(ObjectWikiRolloutDeniedError)

    // Reach the private `deps` to rebuild the service with one dependency swapped. Typed as the
    // real dependency shape rather than `never`: spreading `never` is not a valid object spread
    // (TS2698), and naming the type is what makes the override below type-checked at all.
    const base = harness()
    const service = new ObjectWikiProjectionService({
      ...(base.service as unknown as { deps: ObjectWikiProjectionServiceDependencies }).deps,
      subjects: {
        async resolve() {
          return null
        },
      },
    })
    await expect(service.read(base.subjectInput)).rejects.toBeInstanceOf(
      ObjectWikiSubjectNotFoundError
    )
    expect(base.persistence.readServableCalls).toBe(0)
    expect(base.contextReads).toEqual([])
    expect(base.generated).toEqual([])
    expect(base.queue.enqueued).toEqual([])
  })

  // Owner decision: a contact's page includes ALL atomic
  // units from threads the contact participates in, with no attribution filtering beyond the
  // ephemeral-label exclusions.
  const THREAD_REF = '60000000-0000-4000-8000-000000000001'
  const unavailableGenerate = async (): Promise<ObjectWikiGenerationAttempt> => ({
    status: 'unavailable',
    reason: 'WORKLOAD_DISABLED',
    detail: 'AI_WORKLOAD_CATALOG_VERSION_MISMATCH',
    model: null,
    prompt_version: 'object-wiki-generation.v1',
  })

  it('includes units from a participating email thread as the same units, exclusions intact', async () => {
    // The measured Nora shape: the contact's own subject carries nothing renderable, every unit
    // lives on the threads she participates in.
    const h = harness({
      units: [],
      threadUnits: {
        [THREAD_REF]: [
          {
            unit_id: UNIT_B,
            assessment_id: '30000000-0000-4000-8000-000000000002',
            label_key: 'email.commitment',
            unit_type: 'commitment',
            value: 'Nora sends the quote by Friday',
          },
          {
            unit_id: UNIT_A,
            assessment_id: '30000000-0000-4000-8000-000000000001',
            label_key: 'chat.pending_action',
            unit_type: 'next_action',
            value: 'Send Nora the draft',
          },
        ],
      },
      participantThreadRefs: [THREAD_REF],
      generate: unavailableGenerate,
    })
    const page = await h.regenerate()
    // The thread unit reaches the model input under its own id: ONE unit, not a copy.
    expect(h.generated[0]!.units.map((unit) => unit.unit_id)).toEqual([UNIT_B])
    expect(renderedText(page)).toContain('Nora sends the quote by Friday')
    const items = itemsOf(page, 'commitments')
    expect(items.map((item) => item.unit_ids)).toEqual([[UNIT_B]])
    // The item carries the unit's OWN head, so the item-action fence targets the thread unit
    // exactly as it targets a subject-bound unit.
    expect(items[0]!.unit_heads).toEqual([
      { unit_id: UNIT_B, head_key_hash: '0b'.repeat(32), head_version: 1 },
    ])
    // The ephemeral-label exclusion applies to thread units unchanged.
    expect(renderedText(page)).not.toContain('Send Nora the draft')
    expect(page.coverage.omitted).toContainEqual(
      // Renderer v6: the entry now also names the ids, so a reader can fetch
      // what the page left out. `objectContaining` keeps this assertion about the reason and the
      // count, which is what this test is testing.
      expect.objectContaining({ reason: 'ephemeral_work_state_excluded', count: 1 })
    )
  })

  it('maps the email labels through their unit types into the §27 sections', async () => {
    const spec = (suffix: string, label: string, unitType: string, value: string): UnitSpec => ({
      unit_id: `10000000-0000-4000-8000-0000000000${suffix}`,
      assessment_id: `30000000-0000-4000-8000-0000000000${suffix}`,
      label_key: label,
      unit_type: unitType,
      value,
    })
    const h = harness({
      units: [],
      threadUnits: {
        [THREAD_REF]: [
          spec('21', 'email.confirmed_decision', 'decision', 'Angebot B ist fixiert'),
          spec('22', 'email.commitment', 'commitment', 'Nora liefert das Lektorat'),
          spec('23', 'email.pending_action', 'next_action', 'Fabian schickt den Entwurf'),
          spec('24', 'email.open_question', 'open_question', 'Welcher Satz gilt?'),
          spec('25', 'email.risk_or_blocker', 'risk', 'Deadline kollidiert mit Messe'),
          spec('26', 'email.requirement', 'requirement', 'Zwei Korrekturschleifen'),
          spec('27', 'email.stated_constraint', 'constraint', 'Budget max 900 EUR'),
        ],
      },
      participantThreadRefs: [THREAD_REF],
      generate: unavailableGenerate,
    })
    const page = await h.regenerate()
    // The seven email labels land in the five §27 sections their unit types map to; the derived
    // recent_changes and sources sections mirror them and are not part of the mapping contract.
    const assignable = [
      'current',
      'decisions',
      'commitments',
      'open_loops',
      'risks',
      'relationships',
      'questions',
    ]
    const sectionCounts = Object.fromEntries(
      page.sections
        .filter((section) => assignable.includes(section.key) && section.items.length > 0)
        .map((section) => [section.key, section.items.length])
    )
    expect(sectionCounts).toEqual({
      decisions: 1,
      commitments: 2,
      questions: 1,
      risks: 1,
      current: 2,
    })
  })

  describe('a subject with no units (findings register F13)', () => {
    const threadUnit: UnitSpec = {
      unit_id: UNIT_B,
      assessment_id: '30000000-0000-4000-8000-000000000002',
      label_key: 'email.commitment',
      unit_type: 'commitment',
      value: 'Nora sends the quote by Friday',
    }

    it('writes the empty page without calling the model, and stores it as settled', async () => {
      const h = harness({ units: [] })
      const page = await h.regenerate()

      // No provider call: the writer's own rule says an empty unit list yields an empty page.
      expect(h.generated).toEqual([])
      expect(renderedText(page)).toBe('')
      // `current`, not `deterministic`: nothing failed and no rewrite is owed. What marks the
      // page as not model-written is the absent model together with the reason.
      expect(page.generation).toMatchObject({ state: 'current', reason: 'NO_UNITS', model: null })
      expect(h.persistence.commits).toHaveLength(1)
    })

    it('serves the stored empty page on every later read without enqueueing anything', async () => {
      const h = harness({ units: [] })
      await h.regenerate()

      for (let read = 0; read < 3; read += 1) {
        const served = await h.read()
        expect(served.generation).toMatchObject({ state: 'current', reason: 'NO_UNITS' })
        expect(served.generation.regeneration.status).toBe('none')
      }
      expect(h.queue.enqueued).toEqual([])
      expect(h.generated).toEqual([])
    })

    it('is rewritten once a thread the page never covered carries a unit', async () => {
      // The gap the empty page had: it recorded no thread, so the head count over its own refs
      // could not see a unit that arrives on a thread — where a contact's knowledge arrives.
      let now = new Date('2026-08-29T10:00:00.000Z')
      const h = harness({ units: [], clock: () => now, generate: unavailableGenerate })
      await h.regenerate()
      expect(h.generated).toEqual([])

      h.setParticipantThreadRefs([THREAD_REF])
      h.setThreadUnits({ [THREAD_REF]: [threadUnit] })
      now = new Date('2026-08-29T10:05:00.000Z')
      const behind = await h.read()

      expect(behind.generation).toMatchObject({ state: 'regenerating', reason: 'UNITS_CHANGED' })
      expect(behind.generation.regeneration.units_newer_than_page).toBe(1)
      expect(h.queue.enqueued).toHaveLength(1)

      // The job on the far side of the queue: now there IS something to narrate.
      const rewritten = await h.regenerate()
      expect(h.generated).toHaveLength(1)
      expect(renderedText(rewritten)).toContain('Nora sends the quote by Friday')
    })

    it('does not loop when the unseen thread yields nothing this page may show', async () => {
      // A unit-bearing thread whose only unit the page excludes: the rewrite stays empty, but it
      // recorded the thread, so the next read finds nothing unseen and enqueues nothing more.
      const h = harness({ units: [] })
      await h.regenerate()
      h.setParticipantThreadRefs([THREAD_REF])
      h.setThreadUnits({
        [THREAD_REF]: [
          { ...threadUnit, label_key: 'chat.pending_action', unit_type: 'next_action' },
        ],
      })
      await h.read()
      expect(h.queue.enqueued).toHaveLength(1)

      const rewritten = await h.regenerate()
      expect(renderedText(rewritten)).toBe('')
      await h.read()
      await h.read()
      expect(h.queue.enqueued).toHaveLength(1)
    })

    it('never asks the participation resolver again for a page that has content', async () => {
      const h = harness()
      await h.regenerate()
      const resolved = h.threadResolutions()
      await h.read()
      await h.read()
      expect(h.threadResolutions()).toBe(resolved)
    })
  })

  it('rebuilds a page cached before its thread units existed, without manual invalidation', async () => {
    // The deployed Nora page: cached "aus 0 Einheiten" while 54 units sat on her threads. The
    // fingerprint is computed over the assembled input, participation included, so the next read
    // regenerates on its own.
    let now = new Date('2026-08-29T10:00:00.000Z')
    const h = harness({ units: [], clock: () => now, generate: unavailableGenerate })
    const empty = await h.regenerate()
    expect(renderedText(empty)).toBe('')

    h.setParticipantThreadRefs([THREAD_REF])
    h.setThreadUnits({
      [THREAD_REF]: [
        {
          unit_id: UNIT_B,
          assessment_id: '30000000-0000-4000-8000-000000000002',
          label_key: 'email.commitment',
          unit_type: 'commitment',
          value: 'Nora sends the quote by Friday',
        },
      ],
    })
    now = new Date('2026-08-29T10:01:01.000Z')
    const rebuilt = await h.regenerate()
    expect(rebuilt.generation.fingerprint).not.toBe(empty.generation.fingerprint)
    expect(renderedText(rebuilt)).toContain('Nora sends the quote by Friday')
    expect(h.persistence.commits).toHaveLength(2)
  })

  it('counts an unreadable participating thread as an omission, never an error', async () => {
    const h = harness({
      participantThreadRefs: ['60000000-0000-4000-8000-00000000dead'],
      generate: unavailableGenerate,
    })
    const page = await h.regenerate()
    expect(page.generation.state).toBe('deterministic')
    expect(itemsOf(page, 'decisions')).toHaveLength(1)
    expect(page.coverage.omitted).toContainEqual(
      // Renderer v6: the entry now also names the ids, so a reader can fetch
      // what the page left out. `objectContaining` keeps this assertion about the reason and the
      // count, which is what this test is testing.
      expect.objectContaining({ reason: 'participant_thread_unreadable', count: 1 })
    )
  })
})

/**
 * The initiative family, end to end for the first time (AU6.initiative-wiki). Until the virtual
 * unit supply existed there was nothing to generate a page from, so no case here could have
 * passed; these are the acceptance assertions of the plan item, on the service, not the provider.
 */
describe('ObjectWikiProjectionService initiative family', () => {
  const INITIATIVE_ID = '34f7676a-1336-42a6-937e-8f3862c6383d'
  const INITIATIVE_REF = '93ccab3a-9cba-4497-91d6-cab665f1da4c'
  const initiativeSubject: ObjectWikiSubject = {
    object_type: 'initiative',
    object_id: INITIATIVE_ID,
    object_ref_id: INITIATIVE_REF,
    display_name: 'SARA Soft-Launch',
  }

  function initiativeReader(
    read: InitiativeCanonicalSnapshotReader['read'] = async () => ({
      tenant_id: TENANT,
      initiative_id: INITIATIVE_ID,
      name: 'SARA Soft-Launch',
      status: 'active',
      owner_display_name: 'Nora Sonntag',
      target_date: '2026-12-31',
      risk_level: 'medium',
      goals: [
        {
          id: '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b',
          title: 'Two active testers',
          status: 'active',
        },
      ],
      source_version: '1756720800000',
      source_hash: 'b'.repeat(64),
      observed_at: '2026-09-01T10:00:00.000Z',
      current: true,
      visible: true,
      deleted: false,
      no_ai_usage: false,
    })
  ): ObjectWikiVirtualUnitProviders {
    const provider: ObjectWikiVirtualUnitProvider = new InitiativeWikiVirtualUnitProvider({ read })
    return new Map([[provider.provider_key, provider]])
  }

  /** The stored AU4 read of an initiative ref finds nothing: that is the fact this item closes. */
  function initiativeHarness(options: HarnessOptions = {}) {
    return harness({
      units: [],
      subject: initiativeSubject,
      virtualUnits: initiativeReader(),
      ...options,
    })
  }

  it('denies a policy-rejected initiative before serving its cached page or queuing generation', async () => {
    const base = initiativeHarness()
    await base.regenerate()
    expect(base.persistence.stored.size).toBeGreaterThan(0)
    const priorContextReads = [...base.contextReads]
    const priorGeneratedCount = base.generated.length
    const priorQueuedJobs = [...base.queue.enqueued]
    const denied = new ObjectWikiProjectionService({
      ...(base.service as unknown as { deps: ObjectWikiProjectionServiceDependencies }).deps,
      subjects: {
        async resolve() {
          return null
        },
      },
    })

    await expect(denied.read(base.subjectInput)).rejects.toBeInstanceOf(
      ObjectWikiSubjectNotFoundError
    )
    expect(base.persistence.readServableCalls).toBe(0)
    expect(base.contextReads).toEqual(priorContextReads)
    expect(base.generated).toHaveLength(priorGeneratedCount)
    expect(base.queue.enqueued).toEqual(priorQueuedJobs)
  })

  it('writes an initiative page in the initiative schema from virtual units alone', async () => {
    const h = initiativeHarness()
    const page = await h.regenerate()

    expect(page.subject).toMatchObject({ object_type: 'initiative', object_id: INITIATIVE_ID })
    expect(h.persistence.commits[0]!.content.schema).toBe('object_wiki.initiative.v1')
    expect(page.coverage.unit_count).toBe(6)
    expect(page.coverage.complete).toBe(true)
    expect(page.coverage.virtual_sources).toEqual([
      expect.objectContaining({
        provider_key: 'virtual_unit.initiative.v1',
        status: 'read',
        unit_count: 6,
      }),
    ])
    // The provider's own record, not a thread, was what the page read.
    expect(h.contextReads).toContain(INITIATIVE_REF)
    expect(renderedText(page)).toContain('Two active testers')
    expect(renderedText(page)).not.toMatch(/virtual_unit\.initiative\.v1:/)
  })

  it('serves the stored initiative page on the next read without a provider or context read', async () => {
    let providerReads = 0
    const h = initiativeHarness({
      virtualUnits: initiativeReader(async () => {
        providerReads += 1
        return {
          tenant_id: TENANT,
          initiative_id: INITIATIVE_ID,
          name: 'SARA Soft-Launch',
          status: 'active',
          source_version: '1',
          source_hash: 'c'.repeat(64),
          observed_at: '2026-09-01T10:00:00.000Z',
          current: true,
          visible: true,
          deleted: false,
          no_ai_usage: false,
        }
      }),
    })
    const first = await h.regenerate()
    expect(providerReads).toBe(1)
    const reads = h.contextReads.length

    const second = await h.read()
    expect(providerReads).toBe(1)
    expect(h.contextReads.length).toBe(reads)
    expect(h.generated).toHaveLength(1)
    expect(second.generation.fingerprint).toBe(first.generation.fingerprint)
    expect(second.coverage.virtual_sources).toEqual(first.coverage.virtual_sources)
  })

  it('hands the initiative vocabulary to the generator: hints in the prompt, emphasis in order', async () => {
    const seen: ObjectWikiFamilyVocabulary[] = []
    const h = initiativeHarness({
      generate: async (input, vocabulary) => {
        seen.push(vocabulary)
        const prompt = buildObjectWikiPrompt(input, vocabulary, new Date('2026-09-07T10:00:00Z'))
        for (const hint of initiativeWikiProjection.prompt_hints) {
          expect(prompt.system).toContain(hint)
        }
        expect(prompt.user).toContain(JSON.stringify(initiativeWikiProjection.section_emphasis))
        return {
          status: 'unavailable',
          reason: 'WORKLOAD_DISABLED',
          detail: 'vocabulary probe',
          model: null,
          prompt_version: 'object-wiki-generation.v1',
        }
      },
    })
    await h.regenerate()
    expect(seen).toEqual([initiativeWikiProjection])
    expect(initiativeWikiProjection.section_emphasis).toEqual([
      'current',
      'decisions',
      'commitments',
      'risks',
      'open_loops',
      'questions',
      'relationships',
    ])
  })

  it('renders a page that names a failed provider read instead of an empty one', async () => {
    const errors: string[] = []
    const h = initiativeHarness({
      virtualUnits: initiativeReader(async () => {
        throw new Error('connection refused')
      }),
      onVirtualUnitError: (_error, providerKey) => errors.push(providerKey),
    })
    const page = await h.regenerate()

    expect(page.coverage.unit_count).toBe(0)
    expect(page.coverage.complete).toBe(false)
    expect(page.coverage.omitted).toEqual([
      expect.objectContaining({ reason: 'virtual_units_unavailable', count: 1 }),
    ])
    expect(page.coverage.virtual_sources).toEqual([
      expect.objectContaining({ status: 'unavailable', reason: 'PROVIDER_READ_FAILED' }),
    ])
    expect(errors).toEqual(['virtual_unit.initiative.v1'])
    expect(JSON.stringify(page)).not.toContain('connection refused')
  })

  it('leaves the contact page exactly as it was: no provider consulted, no disclosure field', async () => {
    let providerReads = 0
    const h = harness({
      virtualUnits: initiativeReader(async () => {
        providerReads += 1
        return null
      }),
    })
    const page = await h.regenerate()
    expect(providerReads).toBe(0)
    expect(page.subject.object_type).toBe('contact')
    expect(page.coverage.virtual_sources).toBeUndefined()
    expect(h.persistence.commits[0]!.content.schema).toBe('object_wiki.contact.v1')
  })
})

it('rechecks effective source admission before serving cached content after revocation', async () => {
  let allowed = true
  const admission = new SemanticSourceAdmissionService({
    readObject: async ({ objectRefId }) => ({
      objectRefId,
      objectType: 'chat_message',
      objectId: OBJECT_ID,
      sourceHash: 'a'.repeat(64),
      sourceVersion: '1',
      visibilityScope: 'tenant',
      noAiUsage: false,
      deleted: false,
    }),
    readChatSource: async () => ({
      role: 'user',
      aiContextEnabled: allowed,
      occurredAt: new Date('2026-09-01T00:00:00Z'),
    }),
    readEmailSource: async () => undefined,
    readCurrentRules: async () => [],
  })
  const h = harness()
  await h.regenerate()
  const deps = (h.service as unknown as { deps: ObjectWikiProjectionServiceDependencies }).deps
  let gateCalls = 0
  const service = new ObjectWikiProjectionService({
    ...deps,
    cachedSourceAdmission: {
      isAdmitted: async (input) => {
        gateCalls++
        return (await admission.read(input))?.admitted === true
      },
    },
  })
  const before = h.contextReads.length
  const first = await service.read(h.subjectInput)
  expect(first.projection).not.toBeNull()
  expect(h.contextReads).toHaveLength(before)
  allowed = false
  // The existing context port now contains only the currently admitted population.
  h.setUnits([])
  const second = await service.read(h.subjectInput).catch((cause: unknown) => cause)
  expect(gateCalls).toBe(2)
  expect(second).toBeInstanceOf(ObjectWikiSafePageUnavailableError)
  expect(second).toMatchObject({
    reason: 'SOURCE_ADMISSION_CHANGED',
    regeneration: { status: 'queued' },
  })
  expect(h.contextReads).toHaveLength(before)
  expect(h.queue.enqueued).toHaveLength(1)
  expect(h.generated).toHaveLength(1)
})
