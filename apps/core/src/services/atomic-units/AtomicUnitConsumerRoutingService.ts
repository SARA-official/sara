import type {
  AtomicUnitEffectiveRollout,
  AtomicUnitRolloutService,
} from './AtomicUnitRolloutService'

export const ATOMIC_UNIT_CONSUMER_ROUTE_SCHEMA = 'sara.atomic-unit-consumer-route.v1' as const

export type AtomicUnitConsumerCohort = 'control' | 'canary'
export type AtomicUnitConsumerReadPath = 'legacy' | 'atomic'

export interface AtomicUnitConsumerRouteCell {
  cell_id: string
  consumer_key: string
  object_family: string
  profile_key: string
  label_key: string
  source_class: string
  capability_id: string
  capability_version: string
}

export interface AtomicUnitConsumerRouteRequest {
  tenant_id: string
  cohort: AtomicUnitConsumerCohort
  cell_id: string
}

export interface AtomicUnitConsumerRouteDecision {
  schema: typeof ATOMIC_UNIT_CONSUMER_ROUTE_SCHEMA
  tenant_id: string
  cell: AtomicUnitConsumerRouteCell
  cohort: AtomicUnitConsumerCohort
  primary_read: AtomicUnitConsumerReadPath
  shadow_read_enabled: boolean
  fallback_allowed: boolean
  rollout: AtomicUnitEffectiveRollout
}

export function atomicUnitConsumerRouteFenceMatches(
  expected: Readonly<AtomicUnitConsumerRouteDecision>,
  current: Readonly<AtomicUnitConsumerRouteDecision>
): boolean {
  return (
    expected.tenant_id === current.tenant_id &&
    expected.cohort === current.cohort &&
    Object.keys(expected.cell).every(
      (key) =>
        expected.cell[key as keyof AtomicUnitConsumerRouteCell] ===
        current.cell[key as keyof AtomicUnitConsumerRouteCell]
    ) &&
    expected.primary_read === current.primary_read &&
    expected.shadow_read_enabled === current.shadow_read_enabled &&
    expected.fallback_allowed === current.fallback_allowed &&
    expected.rollout.stage === current.rollout.stage &&
    expected.rollout.state === current.rollout.state &&
    expected.rollout.decision_id === current.rollout.decision_id &&
    expected.rollout.decision_revision === current.rollout.decision_revision &&
    expected.rollout.consumer_read_enabled === current.rollout.consumer_read_enabled &&
    expected.rollout.emergency_disabled === current.rollout.emergency_disabled
  )
}

function required(value: string, field: string): string {
  const normalized = value.trim()
  if (!normalized) throw new Error(`${field} is required.`)
  return normalized
}

function normalizeCell(cell: Readonly<AtomicUnitConsumerRouteCell>): AtomicUnitConsumerRouteCell {
  const normalized = {
    cell_id: required(cell.cell_id, 'Cell id'),
    consumer_key: required(cell.consumer_key, 'Consumer key'),
    object_family: required(cell.object_family, 'Object family'),
    profile_key: required(cell.profile_key, 'Profile key'),
    label_key: required(cell.label_key, 'Label key'),
    source_class: required(cell.source_class, 'Source class'),
    capability_id: required(cell.capability_id, 'Capability id'),
    capability_version: required(cell.capability_version, 'Capability version'),
  }
  const wildcardField = Object.entries(normalized).find(([, value]) => value.includes('*'))
  if (wildcardField) {
    throw new Error(`Atomic Unit consumer route cells must be exact: ${wildcardField[0]}`)
  }
  return normalized
}

function freeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object') {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) freeze(child)
  }
  return value
}

/**
 * Resolves one immutable, server-owned consumer cell. The model never chooses
 * rollout keys or stages; callers bind a reviewed cell from their own manifest.
 */
export class AtomicUnitConsumerRoutingService {
  private readonly cells: ReadonlyMap<string, Readonly<AtomicUnitConsumerRouteCell>>

  constructor(
    private readonly rollout: Pick<AtomicUnitRolloutService, 'getEffectiveRollout'>,
    cells: readonly Readonly<AtomicUnitConsumerRouteCell>[]
  ) {
    const normalized = cells.map(normalizeCell)
    if (new Set(normalized.map((cell) => cell.cell_id)).size !== normalized.length) {
      throw new Error('Atomic Unit consumer route cell ids must be unique.')
    }
    this.cells = new Map(normalized.map((cell) => [cell.cell_id, freeze(cell)]))
  }

  async resolve(
    input: Readonly<AtomicUnitConsumerRouteRequest>
  ): Promise<Readonly<AtomicUnitConsumerRouteDecision>> {
    const tenantId = required(input.tenant_id, 'Tenant id')
    const cellId = required(input.cell_id, 'Cell id')
    const cell = this.cells.get(cellId)
    if (!cell) throw new Error(`Atomic Unit consumer route cell is not registered: ${cellId}`)
    const rollout = await this.rollout.getEffectiveRollout({
      tenant_id: tenantId,
      capability_id: cell.capability_id,
      capability_version: cell.capability_version,
    })
    if (
      rollout.tenant_id !== tenantId ||
      rollout.capability_id !== cell.capability_id ||
      rollout.capability_version !== cell.capability_version
    ) {
      throw new Error('Atomic Unit rollout identity does not match the exact consumer cell.')
    }

    const canarySelected = rollout.stage === 'canary_read' && input.cohort === 'canary'
    const atomicPreferred = ['preferred_with_fallback', 'default'].includes(rollout.stage)
    const atomicPrimary = rollout.consumer_read_enabled && (canarySelected || atomicPreferred)

    return freeze({
      schema: ATOMIC_UNIT_CONSUMER_ROUTE_SCHEMA,
      tenant_id: tenantId,
      cell,
      cohort: input.cohort,
      primary_read: atomicPrimary ? 'atomic' : 'legacy',
      shadow_read_enabled: rollout.shadow_evaluation_enabled && !atomicPrimary,
      fallback_allowed: atomicPrimary && rollout.fallback_allowed,
      rollout,
    })
  }
}
