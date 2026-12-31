import { createHash } from 'crypto'
import {
  getCapturedRuntimeEnvironment,
  getCapturedRuntimeEnvironmentIfPresent,
  type RuntimeEnvironment,
} from '../../config/runtimeEnvironment'
import { EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY } from '../semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'
import {
  getRuntimeHeartbeatQueueName,
  type RuntimeHeartbeatQueueKind,
} from '../../queues/runtimeQueueNames'

// v4 adds `prepared.object_wiki`. Bumped for the reason v2 -> v3 was (5492a384b, the change that
// added `prepared.atomic_unit` and `prepared.projection`): this label is stamped onto every row as
// `prepared_job.lane_registry_version`, so leaving it at v3 while the registry hash moves would make
// the label name a generation the row was not written under. It costs nothing operationally --
// `PreparedWorkLedgerService.ensure` re-stamps on a version OR hash mismatch, and the hash moved.
// v5 adds the contact-overview refresh variant to this registry generation.
// v5 registers the deterministic contact-overview refresh variant in the existing refresh lane.
// v6 registers the detached chat memory-pass variant in the existing atomic-unit lane.
// v7 registers internal memory-write rejudgment on the existing atomic-unit lane.
// v8 registers journal-only chat memory apply on the same lane.
export const PREPARATION_LANE_REGISTRY_VERSION = 'preparation-lanes.v8' as const
export const PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS = Object.freeze(
  Object.values(EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY)
)

export type PreparationLaneStatus = 'active' | 'declared'
export type PreparationCostClass = 'metadata' | 'cpu' | 'storage' | 'provider' | 'model' | 'mixed'
export type PreparationOutputProbe =
  | 'object_metadata_current'
  | 'asset_text_usable'
  | 'rag_chunks_current'
  | 'chunk_embeddings_current'
  | 'retrieval_index_ready'
  | 'email_signals_current'
  | 'atomic_units_current'
  | 'object_projection_current'
  | 'declared_only'
  | 'none'
export type PreparationRequirementKey =
  | 'registration'
  | 'metadata'
  | 'text'
  | 'pages'
  | 'tables'
  | 'document_signals'
  | 'email_signals'
  | 'chunks'
  | 'embeddings'
  | 'entity_links'
  | 'semantic_entities'
  | 'evidence_spans'
  | 'graph_edges'
  | 'retrieval_index'
  | 'atomic_units'
  | 'projections'

export type PreparationLaneId =
  | 'prepared.object_register'
  | 'prepared.object_enrich'
  | 'prepared.asset_extract'
  | 'prepared.ocr'
  | 'prepared.document_parse'
  | 'prepared.chunk'
  | 'prepared.embedding'
  | 'prepared.entity_link'
  | 'prepared.signal'
  | 'prepared.evidence_span'
  | 'prepared.graph'
  | 'prepared.retrieval_index'
  | 'prepared.atomic_unit'
  | 'prepared.projection'
  | 'prepared.eval'
  | 'prepared.refresh'
  | 'prepared.object_wiki'

export interface PreparationLaneDefinition {
  id: PreparationLaneId
  version: string
  status: PreparationLaneStatus
  aliases: readonly string[]
  executorOwner: string
  outputs: readonly PreparationRequirementKey[]
  priorityClass: 'p0' | 'p1' | 'p2' | 'p3' | 'p4' | 'p5'
  maxAttempts: number
  leaseSeconds: number | null
  costClass: PreparationCostClass
  policy: {
    preparesContent: boolean
    requiresAi: boolean
    exposesToRetrieval: boolean
  }
}

export interface PreparationRequirementDefinition {
  key: PreparationRequirementKey
  laneId: PreparationLaneId
  dependencies: readonly PreparationRequirementKey[]
  costClass: PreparationCostClass
}

export interface PreparationRuntimeAdapter {
  heartbeatLaneId: 'asset.extract' | 'object.enrich' | 'prepared.advance'
  queue: string
  discriminator:
    | 'text_extract'
    | 'ocr'
    | 'recipe'
    | 'chunk'
    | 'embedding'
    | 'retrieval_index'
    | 'email_intelligence'
    | 'email_signal_refresh'
    | 'contact_overview_refresh'
    | 'atomic_unit_relink'
    | 'semantic_source_policy'
    | 'atomic_unit_shadow'
    | 'atomic_unit_materialization'
    | 'email_atomic_unit_materialization'
    | 'chat_memory_apply'
    | 'chat_memory_pass'
    | 'memory_write_rejudgment'
    | 'object_wiki_regenerate'
    | null
  requirementKeys?: readonly PreparationRequirementKey[]
  variants?: readonly string[]
}

export interface PreparationLaneOperationalPolicy {
  retryOwner: 'prepared_job'
  queueAttempts: 1
  timeoutSeconds: number
  retry: {
    maxAttempts: number
    backoff: 'exponential'
    baseDelaySeconds: number
    retryableErrorClasses: readonly string[]
    permanentErrorClasses: readonly string[]
  }
  admission: {
    maxQueuedPerTenant: number
    maxQueuedGlobal: number
    maxConcurrentPerTenant: number
    maxConcurrentGlobal: number
    interactiveReserve: number
    reserveInteractiveCapacity: boolean
    pauseBackfillWhenInteractive: boolean
  }
}

const laneDefinitions: readonly PreparationLaneDefinition[] = [
  {
    id: 'prepared.object_register',
    version: '1.0.0',
    status: 'declared',
    aliases: [],
    executorOwner: 'object registration services',
    outputs: ['registration'],
    priorityClass: 'p2',
    maxAttempts: 3,
    leaseSeconds: 60,
    costClass: 'metadata',
    policy: { preparesContent: false, requiresAi: false, exposesToRetrieval: false },
  },
  {
    id: 'prepared.object_enrich',
    version: '1.0.0',
    status: 'active',
    aliases: ['object.enrich'],
    executorOwner: 'object_enrichment_job',
    outputs: ['metadata'],
    priorityClass: 'p3',
    maxAttempts: 3,
    leaseSeconds: 120,
    costClass: 'mixed',
    policy: { preparesContent: true, requiresAi: false, exposesToRetrieval: false },
  },
  {
    id: 'prepared.asset_extract',
    version: '1.0.0',
    status: 'active',
    aliases: ['asset.extract'],
    executorOwner: 'asset_processing_jobs:text_extract',
    outputs: ['text', 'pages'],
    priorityClass: 'p3',
    maxAttempts: 3,
    leaseSeconds: 180,
    costClass: 'cpu',
    policy: { preparesContent: true, requiresAi: false, exposesToRetrieval: false },
  },
  {
    id: 'prepared.ocr',
    version: '1.0.0',
    status: 'active',
    aliases: [],
    executorOwner: 'asset_processing_jobs:ocr',
    outputs: ['text', 'pages'],
    priorityClass: 'p3',
    maxAttempts: 3,
    leaseSeconds: 300,
    costClass: 'provider',
    policy: { preparesContent: true, requiresAi: true, exposesToRetrieval: false },
  },
  {
    id: 'prepared.document_parse',
    version: '1.0.0',
    status: 'declared',
    aliases: [],
    executorOwner: 'prepared document parser',
    outputs: ['tables'],
    priorityClass: 'p3',
    maxAttempts: 3,
    leaseSeconds: 120,
    costClass: 'cpu',
    policy: { preparesContent: true, requiresAi: false, exposesToRetrieval: false },
  },
  {
    id: 'prepared.chunk',
    version: '1.0.0',
    status: 'active',
    aliases: [],
    executorOwner: 'prepared chunker',
    outputs: ['chunks'],
    priorityClass: 'p3',
    maxAttempts: 3,
    leaseSeconds: 90,
    costClass: 'cpu',
    policy: { preparesContent: true, requiresAi: false, exposesToRetrieval: false },
  },
  {
    id: 'prepared.embedding',
    version: '1.0.0',
    status: 'active',
    aliases: [],
    executorOwner: 'prepared embedding worker',
    outputs: ['embeddings'],
    priorityClass: 'p4',
    maxAttempts: 4,
    leaseSeconds: 180,
    costClass: 'model',
    policy: { preparesContent: true, requiresAi: true, exposesToRetrieval: false },
  },
  {
    id: 'prepared.entity_link',
    version: '1.0.0',
    status: 'declared',
    aliases: [],
    executorOwner: 'prepared entity linker',
    outputs: ['entity_links', 'semantic_entities'],
    priorityClass: 'p4',
    maxAttempts: 3,
    leaseSeconds: 180,
    costClass: 'mixed',
    policy: { preparesContent: true, requiresAi: false, exposesToRetrieval: false },
  },
  {
    id: 'prepared.signal',
    version: '2.0.0',
    status: 'active',
    aliases: [],
    executorOwner: 'prepared signal worker',
    outputs: ['document_signals', 'email_signals'],
    priorityClass: 'p3',
    maxAttempts: 3,
    leaseSeconds: 120,
    costClass: 'mixed',
    policy: { preparesContent: true, requiresAi: false, exposesToRetrieval: false },
  },
  {
    id: 'prepared.evidence_span',
    version: '1.0.0',
    status: 'declared',
    aliases: [],
    executorOwner: 'prepared evidence worker',
    outputs: ['evidence_spans'],
    priorityClass: 'p3',
    maxAttempts: 3,
    leaseSeconds: 180,
    costClass: 'mixed',
    policy: { preparesContent: true, requiresAi: false, exposesToRetrieval: false },
  },
  {
    id: 'prepared.graph',
    version: '1.0.0',
    status: 'declared',
    aliases: [],
    executorOwner: 'prepared graph worker',
    outputs: ['graph_edges'],
    priorityClass: 'p4',
    maxAttempts: 3,
    leaseSeconds: 180,
    costClass: 'mixed',
    policy: { preparesContent: true, requiresAi: false, exposesToRetrieval: false },
  },
  {
    id: 'prepared.retrieval_index',
    version: '1.0.0',
    status: 'active',
    aliases: [],
    executorOwner: 'prepared retrieval index worker',
    outputs: ['retrieval_index'],
    priorityClass: 'p3',
    maxAttempts: 4,
    leaseSeconds: 180,
    costClass: 'storage',
    policy: { preparesContent: true, requiresAi: false, exposesToRetrieval: true },
  },
  {
    id: 'prepared.atomic_unit',
    version: '1.0.0',
    status: 'active',
    aliases: [],
    executorOwner: 'atomic unit preparation worker',
    outputs: ['atomic_units'],
    priorityClass: 'p4',
    maxAttempts: 3,
    leaseSeconds: 180,
    costClass: 'mixed',
    policy: { preparesContent: true, requiresAi: false, exposesToRetrieval: false },
  },
  {
    id: 'prepared.projection',
    version: '1.0.0',
    status: 'declared',
    aliases: [],
    executorOwner: 'atomic unit projection worker',
    outputs: ['projections'],
    priorityClass: 'p4',
    maxAttempts: 3,
    leaseSeconds: 180,
    costClass: 'mixed',
    policy: { preparesContent: true, requiresAi: false, exposesToRetrieval: false },
  },
  {
    id: 'prepared.eval',
    version: '1.0.0',
    status: 'declared',
    aliases: [],
    executorOwner: 'prepared evaluation worker',
    outputs: [],
    priorityClass: 'p5',
    maxAttempts: 2,
    leaseSeconds: 300,
    costClass: 'mixed',
    policy: { preparesContent: false, requiresAi: false, exposesToRetrieval: false },
  },
  {
    id: 'prepared.refresh',
    version: '2.0.0',
    status: 'active',
    aliases: [],
    executorOwner: 'prepared refresh planner',
    outputs: [],
    priorityClass: 'p4',
    maxAttempts: 3,
    leaseSeconds: 120,
    costClass: 'metadata',
    policy: { preparesContent: false, requiresAi: false, exposesToRetrieval: false },
  },
  {
    id: 'prepared.object_wiki',
    version: '1.0.0',
    status: 'active',
    aliases: [],
    executorOwner: 'object wiki regeneration worker',
    // Untracked, like `prepared.refresh`: the subject is a wiki page, not a
    // `PreparationRequirementKey`, so there is no requirement row to produce or probe. The job
    // carries its whole subject in `metrics_json` instead.
    outputs: [],
    // p2, matching `prepared.object_register`. Untracked discovery is ONE shared window across all
    // lanes -- `ORDER BY priority_class, run_after, created_at, id LIMIT 100` -- and dev holds
    // 57,372 due p3 and 22,103 due p4 rows, so a p4 job with `run_after = now + 60 s` is never in
    // it and the page would report `queued` forever. Not higher than p2: it ties with
    // `prepared.object_register`, which other lanes depend on, and the tie breaks on `run_after`.
    priorityClass: 'p2',
    maxAttempts: 3,
    // Measured today at 103 s / 162 s / 109 s per generation, bounded above by the 600 s provider
    // timeout; 900 s is past the worst case, so a lease can never expire under a running generation
    // and hand the same page to a second worker.
    leaseSeconds: 900,
    costClass: 'model',
    policy: { preparesContent: true, requiresAi: true, exposesToRetrieval: false },
  },
] as const

const requirementDefinitions: readonly PreparationRequirementDefinition[] = [
  {
    key: 'registration',
    laneId: 'prepared.object_register',
    dependencies: [],
    costClass: 'metadata',
  },
  { key: 'metadata', laneId: 'prepared.object_enrich', dependencies: [], costClass: 'mixed' },
  { key: 'text', laneId: 'prepared.asset_extract', dependencies: [], costClass: 'cpu' },
  { key: 'pages', laneId: 'prepared.asset_extract', dependencies: ['text'], costClass: 'cpu' },
  { key: 'tables', laneId: 'prepared.document_parse', dependencies: ['text'], costClass: 'cpu' },
  {
    key: 'document_signals',
    laneId: 'prepared.signal',
    dependencies: ['text'],
    costClass: 'mixed',
  },
  {
    key: 'email_signals',
    laneId: 'prepared.signal',
    dependencies: [],
    costClass: 'metadata',
  },
  { key: 'chunks', laneId: 'prepared.chunk', dependencies: ['text'], costClass: 'cpu' },
  {
    key: 'embeddings',
    laneId: 'prepared.embedding',
    dependencies: ['chunks'],
    costClass: 'model',
  },
  {
    key: 'entity_links',
    laneId: 'prepared.entity_link',
    dependencies: ['metadata', 'text'],
    costClass: 'mixed',
  },
  {
    key: 'semantic_entities',
    laneId: 'prepared.entity_link',
    dependencies: ['entity_links'],
    costClass: 'mixed',
  },
  {
    key: 'evidence_spans',
    laneId: 'prepared.evidence_span',
    dependencies: ['chunks', 'document_signals'],
    costClass: 'mixed',
  },
  {
    key: 'graph_edges',
    laneId: 'prepared.graph',
    dependencies: ['entity_links', 'evidence_spans'],
    costClass: 'mixed',
  },
  {
    key: 'retrieval_index',
    laneId: 'prepared.retrieval_index',
    dependencies: ['chunks', 'embeddings'],
    costClass: 'storage',
  },
  {
    key: 'atomic_units',
    laneId: 'prepared.atomic_unit',
    dependencies: ['metadata'],
    costClass: 'mixed',
  },
  {
    key: 'projections',
    laneId: 'prepared.projection',
    dependencies: ['atomic_units'],
    costClass: 'mixed',
  },
] as const

const runtimeAdapters: Partial<Record<PreparationLaneId, PreparationRuntimeAdapter>> = {
  'prepared.object_enrich': {
    heartbeatLaneId: 'object.enrich',
    queue: 'queue.heartbeat.object_enrich',
    discriminator: 'recipe',
  },
  'prepared.asset_extract': {
    heartbeatLaneId: 'asset.extract',
    queue: 'queue.heartbeat.asset_extract',
    discriminator: 'text_extract',
  },
  'prepared.ocr': {
    heartbeatLaneId: 'asset.extract',
    queue: 'queue.heartbeat.asset_extract',
    discriminator: 'ocr',
  },
  'prepared.chunk': {
    heartbeatLaneId: 'prepared.advance',
    queue: 'queue.heartbeat.prepared',
    discriminator: 'chunk',
  },
  'prepared.embedding': {
    heartbeatLaneId: 'prepared.advance',
    queue: 'queue.heartbeat.prepared',
    discriminator: 'embedding',
  },
  'prepared.retrieval_index': {
    heartbeatLaneId: 'prepared.advance',
    queue: 'queue.heartbeat.prepared',
    discriminator: 'retrieval_index',
  },
  'prepared.signal': {
    heartbeatLaneId: 'prepared.advance',
    queue: 'queue.heartbeat.prepared',
    discriminator: 'email_intelligence',
    requirementKeys: ['email_signals'],
    variants: ['email-intelligence.v2'],
  },
  'prepared.refresh': {
    heartbeatLaneId: 'prepared.advance',
    queue: 'queue.heartbeat.prepared',
    discriminator: 'email_signal_refresh',
    variants: ['email-signals-tenant.v1', 'semantic-source-policy.v1', 'contact-overview.v1'],
  },
  'prepared.atomic_unit': {
    heartbeatLaneId: 'prepared.advance',
    queue: 'queue.heartbeat.prepared',
    discriminator: 'atomic_unit_shadow',
    requirementKeys: ['atomic_units'],
    variants: [
      'initiative-shadow.v1',
      'dam-document-shadow.v1',
      'chat-explicit-materialization.v1',
      'chat_memory_apply.v1',
      'chat_memory_pass',
      'memory-write-rejudgment.v1',
      ...PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS,
    ],
  },
  'prepared.object_wiki': {
    heartbeatLaneId: 'prepared.advance',
    queue: 'queue.heartbeat.prepared',
    discriminator: 'object_wiki_regenerate',
    // No `requirementKeys`: the untracked discovery branch matches on `job_version` alone, so the
    // variant is the only thing that has to line up with the row.
    variants: ['object-wiki-regeneration.v1'],
  },
}

const outputProbes: Record<PreparationLaneId, PreparationOutputProbe> = {
  'prepared.object_register': 'declared_only',
  'prepared.object_enrich': 'object_metadata_current',
  'prepared.asset_extract': 'asset_text_usable',
  'prepared.ocr': 'asset_text_usable',
  'prepared.document_parse': 'declared_only',
  'prepared.chunk': 'rag_chunks_current',
  'prepared.embedding': 'chunk_embeddings_current',
  'prepared.entity_link': 'declared_only',
  'prepared.signal': 'email_signals_current',
  'prepared.evidence_span': 'declared_only',
  'prepared.graph': 'declared_only',
  'prepared.retrieval_index': 'retrieval_index_ready',
  'prepared.atomic_unit': 'atomic_units_current',
  'prepared.projection': 'object_projection_current',
  'prepared.eval': 'none',
  'prepared.refresh': 'none',
  'prepared.object_wiki': 'none',
}

const operationalPolicies = Object.fromEntries(
  laneDefinitions.map((lane) => {
    const heavy = ['provider', 'model', 'mixed'].includes(lane.costClass)
    // `timeoutSeconds` is a claim-lease duration, never a wall-clock abort. Its only two readers are
    // `PreparedEmailSignalPipelineService.ts:247` and `PreparedRetrievalPipelineService.ts:201`,
    // both `leaseSeconds: policy.timeoutSeconds` inside their own standalone `execute()` (the path
    // that claims for itself). The heartbeat `prepared.advance` path never reads it: it claims at
    // `heartbeat/lanes/preparedAdvanceLane.ts:158` with `options.lease_duration_seconds` and hands
    // the runner an already-claimed job. So 180 s cannot abort `prepared.object_wiki`, whose 103-162 s
    // generations run only on that path -- the expression stays as it is. What DOES bite there is
    // the heartbeat lease itself (`HEARTBEAT_LEASE_SECONDS`, default 120 s at `heartbeat/config.ts:228`),
    // which `ObjectWikiRegenerationRunner` keeps alive with the shared lease keeper.
    const timeoutSeconds = lane.id === 'prepared.ocr' ? 120 : heavy ? 180 : 90
    return [
      lane.id,
      {
        retryOwner: 'prepared_job',
        queueAttempts: 1,
        timeoutSeconds,
        retry: {
          maxAttempts: lane.maxAttempts,
          backoff: 'exponential',
          baseDelaySeconds: 5,
          retryableErrorClasses: ['timeout', 'rate_limit', 'provider_5xx', 'transient_io'],
          permanentErrorClasses: ['policy', 'auth', 'invalid_input', 'unsupported'],
        },
        admission: {
          maxQueuedPerTenant: 10,
          maxQueuedGlobal: 25,
          maxConcurrentPerTenant: heavy ? 1 : 2,
          maxConcurrentGlobal: heavy ? 2 : 4,
          interactiveReserve: 5,
          reserveInteractiveCapacity: true,
          pauseBackfillWhenInteractive: true,
        },
      } satisfies PreparationLaneOperationalPolicy,
    ]
  })
) as unknown as Record<PreparationLaneId, PreparationLaneOperationalPolicy>

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function validateRegistry(): void {
  const lanes = new Map(laneDefinitions.map((lane) => [lane.id, lane]))
  const aliases = new Set<string>()
  for (const lane of laneDefinitions) {
    if (lanes.get(lane.id) !== lane) throw new Error(`Duplicate preparation lane: ${lane.id}`)
    for (const alias of lane.aliases) {
      if (lanes.has(alias as PreparationLaneId) || aliases.has(alias)) {
        throw new Error(`Duplicate preparation lane alias: ${alias}`)
      }
      aliases.add(alias)
    }
    const adapter = runtimeAdapters[lane.id]
    if (lane.status === 'active' && !adapter) {
      throw new Error(`Active preparation lane has no runtime adapter: ${lane.id}`)
    }
    if (lane.status === 'declared' && adapter) {
      throw new Error(`Declared preparation lane unexpectedly has a runtime adapter: ${lane.id}`)
    }
    if (!outputProbes[lane.id]) throw new Error(`Preparation lane has no output probe: ${lane.id}`)
    const operational = operationalPolicies[lane.id]
    if (
      !operational ||
      operational.queueAttempts !== 1 ||
      operational.retryOwner !== 'prepared_job'
    ) {
      throw new Error(`Preparation lane has no single-owner retry policy: ${lane.id}`)
    }
  }

  const requirements = new Map(requirementDefinitions.map((item) => [item.key, item]))
  for (const requirement of requirementDefinitions) {
    if (!lanes.has(requirement.laneId)) {
      throw new Error(`Unknown requirement lane: ${requirement.laneId}`)
    }
    for (const dependency of requirement.dependencies) {
      if (!requirements.has(dependency)) {
        throw new Error(`Unknown requirement dependency: ${dependency}`)
      }
    }
  }

  const visiting = new Set<PreparationRequirementKey>()
  const visited = new Set<PreparationRequirementKey>()
  const visit = (key: PreparationRequirementKey) => {
    if (visiting.has(key)) throw new Error(`Preparation requirement cycle at ${key}`)
    if (visited.has(key)) return
    visiting.add(key)
    for (const dependency of requirements.get(key)!.dependencies) visit(dependency)
    visiting.delete(key)
    visited.add(key)
  }
  for (const key of requirements.keys()) visit(key)
}

validateRegistry()

const laneByIdOrAlias = new Map<string, PreparationLaneDefinition>()
for (const lane of laneDefinitions) {
  laneByIdOrAlias.set(lane.id, lane)
  for (const alias of lane.aliases) laneByIdOrAlias.set(alias, lane)
}
const requirementByKey = new Map(requirementDefinitions.map((item) => [item.key, item]))

export const PREPARATION_LANE_REGISTRY_HASH = createHash('sha256')
  .update(
    stableJson({
      version: PREPARATION_LANE_REGISTRY_VERSION,
      laneDefinitions,
      requirementDefinitions,
      runtimeAdapters,
      outputProbes,
      operationalPolicies,
    })
  )
  .digest('hex')

export function getPreparationLaneDefinitions(): readonly PreparationLaneDefinition[] {
  return laneDefinitions
}

export function getPreparationRequirementDefinitions(): readonly PreparationRequirementDefinition[] {
  return requirementDefinitions
}

export function getPreparationRuntimeAdapter(
  laneId: PreparationLaneId,
  requirementKey?: PreparationRequirementKey,
  laneVariant?: string,
  runtimeEnvironment: RuntimeEnvironment = getCapturedRuntimeEnvironment()
): PreparationRuntimeAdapter | null {
  const baseAdapter = runtimeAdapters[laneId] ?? null
  const emailMaterialization =
    laneVariant !== undefined &&
    PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS.includes(
      laneVariant as (typeof PREPARED_ATOMIC_UNIT_EMAIL_MATERIALIZATION_VARIANTS)[number]
    )
  const adapter =
    baseAdapter && laneId === 'prepared.atomic_unit' && emailMaterialization
      ? {
          ...baseAdapter,
          discriminator: 'email_atomic_unit_materialization' as const,
          variants: [laneVariant] as const,
        }
      : baseAdapter &&
          laneId === 'prepared.atomic_unit' &&
          laneVariant === 'chat-explicit-materialization.v1'
        ? {
            ...baseAdapter,
            discriminator: 'atomic_unit_materialization' as const,
            requirementKeys: undefined,
          }
        : baseAdapter &&
            laneId === 'prepared.atomic_unit' &&
            laneVariant === 'chat_memory_pass'
          ? {
              ...baseAdapter,
              discriminator: 'chat_memory_pass' as const,
              requirementKeys: undefined,
              variants: ['chat_memory_pass'] as const,
            }
        : baseAdapter && laneId === 'prepared.atomic_unit' && laneVariant === 'chat_memory_apply.v1'
          ? { ...baseAdapter, discriminator: 'chat_memory_apply' as const,
              requirementKeys: undefined, variants: ['chat_memory_apply.v1'] as const }
        : baseAdapter &&
            laneId === 'prepared.atomic_unit' &&
            laneVariant === 'memory-write-rejudgment.v1'
          ? {
              ...baseAdapter,
              discriminator: 'memory_write_rejudgment' as const,
              requirementKeys: undefined,
              variants: ['memory-write-rejudgment.v1'] as const,
            }
        : baseAdapter &&
            laneId === 'prepared.refresh' &&
            laneVariant === 'semantic-source-policy.v1'
          ? {
              ...baseAdapter,
              discriminator: 'semantic_source_policy' as const,
              variants: ['semantic-source-policy.v1'] as const,
            }
          : baseAdapter && laneId === 'prepared.refresh' && laneVariant === 'contact-overview.v1'
            ? { ...baseAdapter, discriminator: 'contact_overview_refresh' as const,
                variants: ['contact-overview.v1'] as const }
            : baseAdapter && laneId === 'prepared.refresh' && laneVariant === 'atomic-units-relink-w2.v1'
              ? { ...baseAdapter, discriminator: 'atomic_unit_relink' as const, variants: ['atomic-units-relink-w2.v1'] as const }
              : baseAdapter
  if (!adapter) return null
  if (
    requirementKey &&
    adapter.requirementKeys &&
    !adapter.requirementKeys.includes(requirementKey)
  ) {
    return null
  }
  if (laneVariant && adapter.variants && !adapter.variants.includes(laneVariant)) return null
  const queueKindByHeartbeatLane: Record<
    PreparationRuntimeAdapter['heartbeatLaneId'],
    RuntimeHeartbeatQueueKind
  > = {
    'asset.extract': 'asset_extract',
    'object.enrich': 'object_enrich',
    'prepared.advance': 'prepared_advance',
  }
  return {
    ...adapter,
    queue: getRuntimeHeartbeatQueueName(
      queueKindByHeartbeatLane[adapter.heartbeatLaneId],
      runtimeEnvironment
    ),
  }
}

export function getPreparationOutputProbe(
  laneId: PreparationLaneId,
  requirementKey?: PreparationRequirementKey
): PreparationOutputProbe {
  if (laneId === 'prepared.signal' && requirementKey === 'document_signals') {
    return 'declared_only'
  }
  return outputProbes[laneId]
}

export const preparationConcurrencySettingKeys = [
  'PREPARED_WORK_METADATA_MAX_CONCURRENT_PER_TENANT',
  'PREPARED_WORK_METADATA_MAX_CONCURRENT_GLOBAL',
  'PREPARED_WORK_MODEL_MAX_CONCURRENT_PER_TENANT',
  'PREPARED_WORK_MODEL_MAX_CONCURRENT_GLOBAL',
] as const
export type PreparationConcurrencySettingKey = (typeof preparationConcurrencySettingKeys)[number]

/** One default owner for the editor and admission. Demo has three ordinary and one Wiki slot. */
export function getPreparationConcurrencyDefaults(
  runtimeEnvironment: string | undefined
): Record<PreparationConcurrencySettingKey, number> {
  const demo = runtimeEnvironment === 'demo'
  return {
    PREPARED_WORK_METADATA_MAX_CONCURRENT_PER_TENANT: demo ? 4 : 2,
    PREPARED_WORK_METADATA_MAX_CONCURRENT_GLOBAL: 4,
    PREPARED_WORK_MODEL_MAX_CONCURRENT_PER_TENANT: demo ? 4 : 1,
    PREPARED_WORK_MODEL_MAX_CONCURRENT_GLOBAL: demo ? 4 : 2,
  }
}

function concurrencySettingKeys(laneId: PreparationLaneId) {
  const heavy = ['provider', 'model', 'mixed'].includes(laneByIdOrAlias.get(laneId)!.costClass)
  return heavy
    ? { tenant: 'PREPARED_WORK_MODEL_MAX_CONCURRENT_PER_TENANT', global: 'PREPARED_WORK_MODEL_MAX_CONCURRENT_GLOBAL' } as const
    : { tenant: 'PREPARED_WORK_METADATA_MAX_CONCURRENT_PER_TENANT', global: 'PREPARED_WORK_METADATA_MAX_CONCURRENT_GLOBAL' } as const
}

function configuredConcurrency(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** Distinguishes an explicit operator cap from the pre-existing dedicated job defaults. */
export function getPreparationConcurrencyConfigured(laneId: PreparationLaneId) {
  const keys = concurrencySettingKeys(laneId)
  return {
    tenant: configuredConcurrency(process.env[keys.tenant]) !== undefined,
    global: configuredConcurrency(process.env[keys.global]) !== undefined,
  }
}

export function getPreparationLaneOperationalPolicy(
  laneId: PreparationLaneId
): PreparationLaneOperationalPolicy {
  const policy = operationalPolicies[laneId]
  const keys = concurrencySettingKeys(laneId)
  const defaults = getPreparationConcurrencyDefaults(getCapturedRuntimeEnvironmentIfPresent())
  return {
    ...policy,
    admission: {
      ...policy.admission,
      maxConcurrentPerTenant: configuredConcurrency(process.env[keys.tenant]) ?? defaults[keys.tenant],
      maxConcurrentGlobal: configuredConcurrency(process.env[keys.global]) ?? defaults[keys.global],
    },
  }
}

export function resolvePreparationLane(idOrAlias: string): PreparationLaneDefinition | null {
  return laneByIdOrAlias.get(idOrAlias) ?? null
}

export function getPreparationRequirementDefinition(
  key: PreparationRequirementKey
): PreparationRequirementDefinition {
  const definition = requirementByKey.get(key)
  if (!definition) throw new Error(`Unknown preparation requirement: ${key}`)
  return definition
}

export function inferPreparationRequirementForLane(
  idOrAlias: string
): PreparationRequirementKey | null {
  return resolvePreparationLane(idOrAlias)?.outputs[0] ?? null
}
