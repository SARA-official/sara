import { z } from 'zod'
import {
  AtomicUnitSemanticResolutionFacade,
  type AtomicContextCursorSecretProvider,
  AtomicUnitSemanticResolutionContractError,
  type AtomicSemanticResolutionResult,
} from './AtomicUnitSemanticResolutionFacade'
import {
  ATOMIC_SEMANTIC_RESOLUTION_REQUEST_SCHEMA,
  AtomicSemanticContinuationMismatchError,
  atomicSemanticResolutionRequestSchema,
} from './AtomicUnitSemanticResolutionContracts'
import { stableHash, TENANT_WORKSPACE_KEY } from './AtomicUnitStore'
import { atomicSnapshotRead } from './AtomicUnitStoreDomain'
import { readOncePerSnapshot, snapshotReadKey } from './snapshotReadOnce'

import {
  atomicContextPartsReadInputSchema,
  atomicContextSourceStateSchema,
  atomicContextSubjectsReadInputSchema,
  type AtomicContextPartsCoverageScope,
  type AtomicContextPartsReadInput,
  type AtomicContextReader,
  type AtomicContextKnownMemoryPage,
  type AtomicContextCoverageScope,
  type AtomicContextResponse,
  type AtomicContextResponseV2,
  type AtomicContextSubjectsReadInput,
  type AtomicContextV2Reader,
} from './AtomicContextService'
import {
  atomicContextReadProfileSchema,
  getAtomicContextProfileContract,
  listAtomicContextProfileContracts,
  type AtomicContextReadProfile,
} from './AtomicContextProfileContract'
import {
  AtomicUnitConsumerRoutingService,
  atomicUnitConsumerRouteFenceMatches,
  type AtomicUnitConsumerCohort,
  type AtomicUnitConsumerRouteCell,
  type AtomicUnitConsumerRouteDecision,
} from './AtomicUnitConsumerRoutingService'
import type { AtomicUnitRolloutService } from './AtomicUnitRolloutService'

/**
 * `semantics.context.read` is the promoted Tool Broker capability id for
 * this bounded Atomic Context read (AU4.context-read / C5). See
 * docs/SARA-Semantic-Memory-Wave-1-Production-Spec.md:2002 ("The existing
 * `atomic-context.read` capability becomes a compatibility alias of
 * `semantics.context.read` during cutover.").
 */
export const ATOMIC_CONTEXT_READ_CAPABILITY_ID = 'semantics.context.read' as const
export const ATOMIC_CONTEXT_READ_CAPABILITY_VERSION = '1.0.0' as const

/**
 * Pre-cutover identity, kept as a compatibility alias. A live tenant may
 * hold an applied Tool Broker rollout decision keyed on this exact id (one
 * tenant, nine `atomic-context.read%` rows, all `applied`/`to_stage:
 * 'default'`, measured against production). `ToolBrokerRolloutService`
 * resolves decisions by an exact `capability_id` + `capability_version`
 * match with no fallback, so any caller that enforces
 * `ATOMIC_CONTEXT_READ_CAPABILITY_ID` must also accept an applied decision
 * under this alias — see `assertAtomicContextReadExecutionAllowed` in
 * `atomicContextTools.ts` — or that tenant's existing grant stops resolving.
 */
export const ATOMIC_CONTEXT_READ_CAPABILITY_ALIAS_ID = 'atomic-context.read' as const

export const atomicContextCapabilityInputSchema = z
  .object({
    tenant_id: z.string().uuid(),
    user_id: z.string().uuid(),
    object_ref_id: z.string().uuid(),
    profile: atomicContextReadProfileSchema.default('current'),
    cohort: z.enum(['control', 'canary']).default('control'),
    limit: z.number().int().min(1).max(100).default(50),
    after: z
      .string()
      .regex(/^(?:[a-f0-9]{64}|acu2\.[a-f0-9]{64}\.[0-9]+\.[0-9]+(?:\.[a-f0-9]{64})?)$/i)
      .max(300)
      .optional(),
    events_after: z.string().max(200).optional(),
    continuations: atomicSemanticResolutionRequestSchema.shape.continuations,
    label_keys: z.array(z.string().trim().min(1).max(200)).max(25).optional(),
    source_state: atomicContextSourceStateSchema.optional(),
  })
  .strict()

export type AtomicContextCapabilityInput = z.input<typeof atomicContextCapabilityInputSchema>

export interface AtomicContextCapabilityResult {
  profile: AtomicContextReadProfile
  rollout_cell_id: string
  context: AtomicContextResponse | AtomicContextResponseV2 | undefined
  semantic_resolution?: AtomicSemanticResolutionResult
}

const cells: readonly AtomicUnitConsumerRouteCell[] = listAtomicContextProfileContracts().map(
  (profile) => ({
    cell_id: profile.cellId,
    consumer_key: profile.consumerKey,
    object_family: profile.objectFamily,
    profile_key: profile.profileKey,
    label_key: profile.labelKey,
    source_class: profile.sourceClass,
    capability_id: profile.rolloutCapabilityId,
    capability_version: profile.rolloutCapabilityVersion,
  })
)

export function createAtomicContextReadRoutingService(
  rollout: Pick<AtomicUnitRolloutService, 'getEffectiveRollout'>
): AtomicUnitConsumerRoutingService {
  return new AtomicUnitConsumerRoutingService(rollout, cells)
}

export class AtomicContextReadDisabledError extends Error {
  readonly code = 'ATOMIC_CONTEXT_DISABLED'

  constructor(
    readonly state: string,
    readonly stage: string,
    readonly reason: string
  ) {
    super('Atomic context is not enabled for this exact tenant and profile cell.')
    this.name = 'AtomicContextReadDisabledError'
  }
}

export class AtomicContextReadCapabilityHandler {
  constructor(
    private readonly reader: AtomicContextReader & Partial<AtomicContextV2Reader>,
    private readonly routing: Pick<AtomicUnitConsumerRoutingService, 'resolve'>,
    private readonly cursorSecret?: AtomicContextCursorSecretProvider,
    /** The connection the routing reads use; a registered read snapshot runs each route read once. */
    private readonly db?: object
  ) {}

  /** First pages of independent current-context parts for one subject in a Chat read snapshot. */
  async executeParts(
    input: AtomicContextPartsReadInput,
    options: { coverageScope: AtomicContextPartsCoverageScope }
  ): Promise<Record<string, AtomicContextCapabilityResult>> {
    const parsed = atomicContextPartsReadInputSchema.parse(input)
    const profile = getAtomicContextProfileContract('current')
    const snapshot = options.coverageScope.snapshot
    const route = await this.readRoute(parsed, profile.cellId, snapshot)
    this.assertAtomicRoute(route)
    if (!this.reader.readV2Parts) {
      throw new AtomicUnitSemanticResolutionContractError('Atomic Context parts are unavailable from this reader.')
    }
    const parts = await this.reader.readV2Parts(parsed, options.coverageScope)
    await this.recheckRoute(parsed, route, snapshot)
    return Object.fromEntries(Object.entries(parts).map(([part, context]) => [part, Object.freeze({
      profile: profile.profile,
      rollout_cell_id: route.cell.cell_id,
      context,
    })]))
  }

  /** Current known-memory pages use the same AU4 route fence as the individual reads. */
  async executeSubjects(
    input: AtomicContextSubjectsReadInput,
    coverageScope?: AtomicContextCoverageScope
  ): Promise<ReadonlyMap<string, AtomicContextKnownMemoryPage | undefined>> {
    return this.withSubjectRoute(input, async parsed => {
      if (!this.reader.readV2Subjects) {
        throw new AtomicUnitSemanticResolutionContractError('Atomic Context grouped current reads are unavailable from this reader.')
      }
      return this.reader.readV2Subjects(parsed, coverageScope)
    })
  }

  async executeExactSubjects(
    input: AtomicContextSubjectsReadInput,
    coverageScope: AtomicContextCoverageScope,
    exactUnitIdsBySubject: ReadonlyMap<string, readonly string[]>
  ): Promise<ReadonlyMap<string, AtomicContextResponseV2 | undefined>> {
    return this.withSubjectRoute(input, async parsed => {
      if (!this.reader.readV2ExactSubjects) {
        throw new AtomicUnitSemanticResolutionContractError('Atomic Context grouped exact reads are unavailable from this reader.')
      }
      return this.reader.readV2ExactSubjects(parsed, coverageScope, exactUnitIdsBySubject)
    })
  }

  private async withSubjectRoute<T>(
    input: AtomicContextSubjectsReadInput,
    read: (parsed: z.output<typeof atomicContextSubjectsReadInputSchema>) => Promise<ReadonlyMap<string, T>>
  ): Promise<ReadonlyMap<string, T>> {
    const parsed = atomicContextSubjectsReadInputSchema.parse(input)
    if (!parsed.subjects.length) return new Map()
    const actor = { tenant_id: parsed.tenant_id, cohort: 'control' as const }
    const route = await this.readRoute(actor, getAtomicContextProfileContract('current').cellId)
    this.assertAtomicRoute(route)
    const pages = await read(parsed)
    await this.recheckRoute(actor, route)
    return pages
  }

  private readRoute(
    input: { tenant_id: string; cohort: AtomicUnitConsumerCohort },
    cellId: string,
    snapshot?: AtomicContextCoverageScope['snapshot']
  ) {
    const route = { tenant_id: input.tenant_id, cohort: input.cohort, cell_id: cellId }
    return atomicSnapshotRead(snapshot, `route:${input.tenant_id}:${input.cohort}:${cellId}`,
      () => readOncePerSnapshot(this.db, snapshotReadKey('AtomicContextReadCapability.readRoute', route),
        () => this.routing.resolve(route)))
  }

  private assertAtomicRoute(route: Readonly<AtomicUnitConsumerRouteDecision>) {
    if (route.primary_read !== 'atomic') {
      throw new AtomicContextReadDisabledError(
        route.rollout.state,
        route.rollout.stage,
        route.rollout.reason
      )
    }
  }

  private async recheckRoute(
    input: { tenant_id: string; cohort: AtomicUnitConsumerCohort },
    route: Readonly<AtomicUnitConsumerRouteDecision>,
    snapshot?: AtomicContextCoverageScope['snapshot']
  ) {
    const currentRoute = await this.readRoute(input, route.cell.cell_id, snapshot)
    if (
      currentRoute.primary_read !== 'atomic' ||
      !atomicUnitConsumerRouteFenceMatches(route, currentRoute)
    ) {
      throw new AtomicContextReadDisabledError(
        currentRoute.rollout.state,
        currentRoute.rollout.stage,
        'The Atomic Context rollout fence changed during the read.'
      )
    }
  }

  async execute(
    input: AtomicContextCapabilityInput,
    options: {
      includeSemanticResolution?: boolean
      coverageScope?: AtomicContextCoverageScope
    } = {}
  ): Promise<AtomicContextCapabilityResult> {
    const parsed = atomicContextCapabilityInputSchema.parse(input)
    const profile = getAtomicContextProfileContract(parsed.profile)
    const snapshot = options.coverageScope?.snapshot
    const route = await this.readRoute(parsed, profile.cellId, snapshot)
    this.assertAtomicRoute(route)
    if (options.includeSemanticResolution && !this.reader.readV2) {
      throw new AtomicUnitSemanticResolutionContractError(
        'Requested semantic Atomic Context is unavailable from this legacy reader. Tell the user this view is incomplete.'
      )
    }
    const readInput = {
      tenant_id: parsed.tenant_id,
      user_id: parsed.user_id,
      object_ref_id: parsed.object_ref_id,
      profile: parsed.profile,
      limit: parsed.limit,
      after: parsed.after,
      events_after: parsed.events_after,
      label_keys: parsed.label_keys,
      ...(parsed.source_state ? { source_state: parsed.source_state } : {}),
    }
    let context: AtomicContextCapabilityResult['context']
    let semanticResolution: AtomicSemanticResolutionResult | undefined
    if (options.includeSemanticResolution && this.reader.readV2) {
      const continuations = { ...parsed.continuations }
      for (const [selector, cursor] of [
        ['current', parsed.after],
        ['historical', parsed.events_after],
      ] as const) {
        if (!cursor) continue
        if (
          !cursor.startsWith('acu2.') ||
          (continuations[selector] && continuations[selector] !== cursor)
        ) {
          throw new AtomicSemanticContinuationMismatchError(
            'Legacy or conflicting Atomic Context cursor requires a fresh read.'
          )
        }
        continuations[selector] = cursor
      }
      const request = atomicSemanticResolutionRequestSchema.parse({
        schema: ATOMIC_SEMANTIC_RESOLUTION_REQUEST_SCHEMA,
        server_owned: true,
        actor: {
          tenant_id: parsed.tenant_id,
          user_id: parsed.user_id,
          workspace_key: TENANT_WORKSPACE_KEY,
          visibility_policy_revision: 'atomic-context.visibility-policy.unversioned.v1',
          source_policy_revision: 'atomic-context.source-policy.unversioned.v1',
          allowed_visibility_scopes: ['tenant', 'scope'],
          deletion_enforced: true,
          no_ai_usage_enforced: true,
          memory_firewall_enforced: true,
        },
        route: {
          consumer_key: 'context-read',
          profile_key: profile.profileKey,
          capability_id: ATOMIC_CONTEXT_READ_CAPABILITY_ID,
          capability_version: ATOMIC_CONTEXT_READ_CAPABILITY_VERSION,
          cohort: parsed.cohort,
          route_revision: stableHash('atomic-context-governed-route-v1', {
            cell: route.cell,
            stage: route.rollout.stage,
            decision: route.rollout.decision_id,
            revision: route.rollout.decision_revision,
          }),
        },
        query: {
          text: '',
          normalized_hash: stableHash('atomic-context-profile-query-v1', {
            object_ref_id: parsed.object_ref_id,
            profile: parsed.profile,
            label_keys: parsed.label_keys,
            ...(parsed.source_state && parsed.source_state !== 'active'
              ? { source_state: parsed.source_state }
              : {}),
          }),
        },
        current_refs: [
          { object_ref_id: parsed.object_ref_id, selection_reason: 'selected_object' },
        ],
        working_context: {
          schema: 'sara.working-context.v1',
          items: [],
          omissions: { total_count: 0, reason_codes: [] },
        },
        effective_selectors: { exact: true, relationships: false, vector: false, evidence: 'none' },
        bounds: { max_claims: parsed.limit, max_chars: 20_000, deadline_ms: 5_000 },
        ...(Object.keys(continuations).length > 0 ? { continuations } : {}),
      })
      const resolution = await new AtomicUnitSemanticResolutionFacade(
        {
          readV2: (input, scope) => this.reader.readV2!({
            ...input,
            ...(parsed.source_state ? { source_state: parsed.source_state } : {}),
          }, scope ? {
            ...scope,
            ...options.coverageScope,
            // A wider caller assembly already owns its batch; preserve its source fences too.
            completenessBatch: options.coverageScope?.completenessBatch ?? scope.completenessBatch,
          } : options.coverageScope),
        },
        undefined,
        this.cursorSecret
      ).resolve(request, { profile: parsed.profile, label_keys: parsed.label_keys })
      context = resolution.atomic_context
      semanticResolution = resolution.result
    } else {
      if (
        parsed.continuations ||
        parsed.after?.startsWith('acu2.') ||
        parsed.events_after?.startsWith('acu2.')
      ) {
        throw new AtomicSemanticContinuationMismatchError(
          'This caller cannot consume a fenced Atomic Context continuation. Restart through the current reader.'
        )
      }
      context = this.reader.readV2
        ? await this.reader.readV2(readInput, options.coverageScope)
        : await this.reader.read(readInput, options.coverageScope)
    }
    await this.recheckRoute(parsed, route, snapshot)
    return Object.freeze({
      profile: parsed.profile,
      rollout_cell_id: route.cell.cell_id,
      context,
      ...(semanticResolution ? { semantic_resolution: semanticResolution } : {}),
    })
  }
}
