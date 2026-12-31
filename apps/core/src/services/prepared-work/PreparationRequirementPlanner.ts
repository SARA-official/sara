import { createHash } from 'crypto'
import type {
  PreparationCostClass,
  PreparationLaneId,
  PreparationRequirementKey,
} from './PreparationLaneRegistry'
import {
  PREPARATION_LANE_REGISTRY_HASH,
  PREPARATION_LANE_REGISTRY_VERSION,
  getPreparationRequirementDefinition,
  getPreparationRuntimeAdapter,
  resolvePreparationLane,
} from './PreparationLaneRegistry'

export type PreparationRequirementState =
  | 'waiting_dependency'
  | 'pending'
  | 'running'
  | 'retry_scheduled'
  | 'satisfied'
  | 'stale'
  | 'blocked_policy'
  | 'blocked_unavailable'
  | 'permanent_error'
  | 'cancelled'
  | 'tombstoned'

export type PreparationFreshnessStatus = 'unknown' | 'current' | 'stale' | 'expired'
export type PreparationDependencyStatus = 'ready' | 'waiting' | 'blocked'
export type PreparationPolicyStatus =
  | 'allowed'
  | 'blocked_no_ai_usage'
  | 'blocked_deleted'
  | 'blocked_policy'
export type PreparationRetryStatus = 'not_applicable' | 'eligible' | 'scheduled' | 'exhausted'
export type PreparationReadinessStatus =
  | 'unprepared'
  | 'preparing'
  | 'ready'
  | 'stale'
  | 'blocked'
  | 'error'
  | 'tombstoned'

export interface ExistingPreparationRequirementState {
  id: string
  profileKey: string
  requirementKey: PreparationRequirementKey
  laneId: string
  laneVariant: string
  laneVersion: string
  registryVersion: string
  registryHash: string
  sourceHash: string
  sourceVersion: number | null
  processingRevision: string | null
  admissionPolicyRevision: string | null
  admissionPolicyHash: string | null
  inputFingerprint: string
  outputFingerprint: string | null
  isCurrent: boolean
  state: PreparationRequirementState
  freshnessStatus: PreparationFreshnessStatus
  dependencyStatus: PreparationDependencyStatus
  policyStatus: PreparationPolicyStatus
  retryStatus: PreparationRetryStatus
  readinessStatus: PreparationReadinessStatus
}

export interface PlannedPreparationRequirement {
  profileKey: string
  requirementKey: PreparationRequirementKey
  laneId: string
  laneVariant: string
  laneVersion: string
  registryVersion: typeof PREPARATION_LANE_REGISTRY_VERSION
  registryHash: string
  sourceHash: string
  sourceVersion: number | null
  processingRevision: string | null
  admissionPolicyRevision: string | null
  admissionPolicyHash: string | null
  dependencyFingerprint: string
  policyFingerprint: string
  configFingerprint: string
  modelFingerprint: string
  inputFingerprint: string
  state: PreparationRequirementState
  freshnessStatus: PreparationFreshnessStatus
  dependencyStatus: PreparationDependencyStatus
  policyStatus: PreparationPolicyStatus
  retryStatus: PreparationRetryStatus
  readinessStatus: PreparationReadinessStatus
  costClass: PreparationCostClass
  dependencyKeys: PreparationRequirementKey[]
  blockerCode: string | null
  matchingCurrentId: string | null
  supersedesCurrentId: string | null
}

export interface BuildPreparationRequirementPlanInput {
  profileKey?: string
  sourceHash: string
  sourceVersion?: number | null
  processingRevision?: string | null
  admissionPolicyRevision?: string | null
  admissionPolicyHash?: string | null
  noAiUsage: boolean
  deleted: boolean
  requested: PreparationRequirementKey[]
  variants?: Partial<Record<PreparationRequirementKey, string>>
  laneOverrides?: Partial<Record<PreparationRequirementKey, PreparationLaneId>>
  configVersions?: Partial<Record<PreparationRequirementKey, string>>
  modelVersions?: Partial<Record<PreparationRequirementKey, string>>
  dependencyOverrides?: Partial<
    Record<PreparationRequirementKey, readonly PreparationRequirementKey[]>
  >
  existing?: ExistingPreparationRequirementState[]
}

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

export function preparationFingerprint(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex')
}

function requirementClosure(
  requested: PreparationRequirementKey[],
  dependencyOverrides: BuildPreparationRequirementPlanInput['dependencyOverrides']
): PreparationRequirementKey[] {
  const ordered: PreparationRequirementKey[] = []
  const visited = new Set<PreparationRequirementKey>()
  const visit = (key: PreparationRequirementKey) => {
    if (visited.has(key)) return
    for (const dependency of dependencyOverrides?.[key] ??
      getPreparationRequirementDefinition(key).dependencies) {
      visit(dependency)
    }
    visited.add(key)
    ordered.push(key)
  }
  for (const key of requested) visit(key)
  return ordered
}

function defaultVariant(key: PreparationRequirementKey): string {
  if (key === 'text' || key === 'pages') return 'native'
  return 'default'
}

function stateFromExisting(
  existing: ExistingPreparationRequirementState
): Pick<
  PlannedPreparationRequirement,
  | 'state'
  | 'freshnessStatus'
  | 'dependencyStatus'
  | 'policyStatus'
  | 'retryStatus'
  | 'readinessStatus'
  | 'blockerCode'
> {
  return {
    state: existing.state,
    freshnessStatus: existing.freshnessStatus,
    dependencyStatus: existing.dependencyStatus,
    policyStatus: existing.policyStatus,
    retryStatus: existing.retryStatus,
    readinessStatus: existing.readinessStatus,
    blockerCode:
      existing.state === 'permanent_error'
        ? 'RETRY_EXHAUSTED'
        : existing.state === 'blocked_policy'
          ? 'POLICY_BLOCKED'
          : existing.state === 'blocked_unavailable'
            ? 'OUTPUT_UNAVAILABLE'
            : null,
  }
}

export function buildPreparationRequirementPlan(
  input: BuildPreparationRequirementPlanInput
): PlannedPreparationRequirement[] {
  if (!input.sourceHash.trim()) throw new Error('Preparation source hash is required')
  const hasSourceVersion = input.sourceVersion != null
  const hasProcessingRevision = Boolean(input.processingRevision?.trim())
  if (hasSourceVersion !== hasProcessingRevision) {
    throw new Error('Preparation source version and processing revision must be provided together')
  }
  if (
    input.sourceVersion != null &&
    (!Number.isSafeInteger(input.sourceVersion) || input.sourceVersion < 1)
  ) {
    throw new Error('Preparation source version must be a positive safe integer')
  }
  const sourceVersion = input.sourceVersion ?? null
  const processingRevision = input.processingRevision?.trim() || null
  const admissionPolicyRevision = input.admissionPolicyRevision?.trim() || null
  const admissionPolicyHash = input.admissionPolicyHash?.trim().toLowerCase() || null
  if (Boolean(admissionPolicyRevision) !== Boolean(admissionPolicyHash)) {
    throw new Error('Preparation admission policy revision and hash must be provided together')
  }
  if (admissionPolicyHash && !/^[a-f0-9]{64}$/.test(admissionPolicyHash)) {
    throw new Error('Preparation admission policy hash must be a SHA-256 hex digest')
  }
  if (input.requested.length === 0) return []

  const profileKey = input.profileKey?.trim() || 'base'
  const currentByIdentity = new Map<string, ExistingPreparationRequirementState>()
  for (const row of input.existing ?? []) {
    if (!row.isCurrent || row.profileKey !== profileKey) continue
    currentByIdentity.set(`${row.requirementKey}:${row.laneVariant}`, row)
  }
  const plannedByKey = new Map<PreparationRequirementKey, PlannedPreparationRequirement>()
  const policyFingerprint = preparationFingerprint({
    no_ai_usage: input.noAiUsage,
    deleted: input.deleted,
    admission_policy_revision: admissionPolicyRevision,
    admission_policy_hash: admissionPolicyHash,
  })

  for (const key of requirementClosure(input.requested, input.dependencyOverrides)) {
    const requirement = getPreparationRequirementDefinition(key)
    const dependencyKeys = input.dependencyOverrides?.[key] ?? requirement.dependencies
    const lane = resolvePreparationLane(input.laneOverrides?.[key] ?? requirement.laneId)
    if (!lane) throw new Error(`Preparation lane is not registered: ${requirement.laneId}`)
    if (!lane.outputs.includes(key)) {
      throw new Error(`Preparation lane ${lane.id} does not produce ${key}`)
    }

    const laneVariant = input.variants?.[key]?.trim() || defaultVariant(key)
    const runtimeAdapter = getPreparationRuntimeAdapter(lane.id, key, laneVariant)
    const laneVersion = `${lane.id}@${lane.version}`
    const dependencies = dependencyKeys.map((dependency) => plannedByKey.get(dependency)!)
    const dependencyBlocked = dependencies.some(
      (dependency) =>
        dependency.readinessStatus === 'blocked' || dependency.readinessStatus === 'error'
    )
    const dependenciesReady = dependencies.every(
      (dependency) => dependency.readinessStatus === 'ready'
    )
    const dependencyStatus: PreparationDependencyStatus = dependencyBlocked
      ? 'blocked'
      : dependenciesReady
        ? 'ready'
        : 'waiting'
    const dependencyFingerprint = preparationFingerprint(
      dependencies.map((dependency) => ({
        key: dependency.requirementKey,
        input: dependency.inputFingerprint,
        output:
          currentByIdentity.get(`${dependency.requirementKey}:${dependency.laneVariant}`)
            ?.outputFingerprint ?? null,
      }))
    )
    const configFingerprint = preparationFingerprint({
      version: input.configVersions?.[key] ?? 'default',
    })
    const modelFingerprint = preparationFingerprint({
      version: input.modelVersions?.[key] ?? 'none',
    })
    const fingerprintInput: Record<string, unknown> = {
      registry_hash: PREPARATION_LANE_REGISTRY_HASH,
      registry_version: PREPARATION_LANE_REGISTRY_VERSION,
      lane_id: lane.id,
      lane_variant: laneVariant,
      lane_version: laneVersion,
      source_hash: input.sourceHash,
      dependency_fingerprint: dependencyFingerprint,
      policy_fingerprint: policyFingerprint,
      config_fingerprint: configFingerprint,
      model_fingerprint: modelFingerprint,
    }
    if (sourceVersion !== null && processingRevision !== null) {
      fingerprintInput.source_version = sourceVersion
      fingerprintInput.processing_revision = processingRevision
    }
    const inputFingerprint = preparationFingerprint(fingerprintInput)
    const current = currentByIdentity.get(`${key}:${laneVariant}`) ?? null
    const matchingCurrent = current?.inputFingerprint === inputFingerprint ? current : null

    let state: PreparationRequirementState
    let freshnessStatus: PreparationFreshnessStatus
    let retryStatus: PreparationRetryStatus
    let readinessStatus: PreparationReadinessStatus
    let policyStatus: PreparationPolicyStatus = 'allowed'
    let blockerCode: string | null = null

    if (input.deleted) {
      state = 'tombstoned'
      freshnessStatus = 'stale'
      retryStatus = 'not_applicable'
      readinessStatus = 'tombstoned'
      policyStatus = 'blocked_deleted'
      blockerCode = 'SOURCE_DELETED'
    } else if (
      input.noAiUsage &&
      (lane.policy.preparesContent || lane.policy.requiresAi || lane.policy.exposesToRetrieval)
    ) {
      state = 'blocked_policy'
      freshnessStatus = 'unknown'
      retryStatus = 'not_applicable'
      readinessStatus = 'blocked'
      policyStatus = 'blocked_no_ai_usage'
      blockerCode = 'NO_AI_USAGE'
    } else if (dependencyBlocked) {
      state = 'blocked_unavailable'
      freshnessStatus = 'unknown'
      retryStatus = 'not_applicable'
      readinessStatus = 'blocked'
      blockerCode = 'DEPENDENCY_BLOCKED'
    } else if (lane.status !== 'active' || !runtimeAdapter) {
      state = 'blocked_unavailable'
      freshnessStatus = 'unknown'
      retryStatus = 'not_applicable'
      readinessStatus = 'blocked'
      blockerCode = lane.status !== 'active' ? 'LANE_NOT_ACTIVE' : 'LANE_VARIANT_NOT_ACTIVE'
    } else if (!dependenciesReady) {
      state = 'waiting_dependency'
      freshnessStatus = 'unknown'
      retryStatus = 'not_applicable'
      readinessStatus = 'unprepared'
      blockerCode = 'DEPENDENCIES_NOT_READY'
    } else if (matchingCurrent) {
      ;({ state, freshnessStatus, policyStatus, retryStatus, readinessStatus, blockerCode } =
        stateFromExisting(matchingCurrent))
    } else {
      state = 'pending'
      freshnessStatus = 'unknown'
      retryStatus = 'eligible'
      readinessStatus = 'unprepared'
    }

    const planned: PlannedPreparationRequirement = {
      profileKey,
      requirementKey: key,
      laneId: lane.id,
      laneVariant,
      laneVersion,
      registryVersion: PREPARATION_LANE_REGISTRY_VERSION,
      registryHash: PREPARATION_LANE_REGISTRY_HASH,
      sourceHash: input.sourceHash,
      sourceVersion,
      processingRevision,
      admissionPolicyRevision,
      admissionPolicyHash,
      dependencyFingerprint,
      policyFingerprint,
      configFingerprint,
      modelFingerprint,
      inputFingerprint,
      state,
      freshnessStatus,
      dependencyStatus,
      policyStatus,
      retryStatus,
      readinessStatus,
      costClass: requirement.costClass,
      dependencyKeys: [...dependencyKeys],
      blockerCode,
      matchingCurrentId: matchingCurrent?.id ?? null,
      supersedesCurrentId: current && !matchingCurrent ? current.id : null,
    }
    plannedByKey.set(key, planned)
  }

  return [...plannedByKey.values()]
}
