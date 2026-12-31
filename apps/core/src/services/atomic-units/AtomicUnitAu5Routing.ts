import {
  AtomicUnitConsumerRoutingService,
  type AtomicUnitConsumerCohort,
  type AtomicUnitConsumerRouteCell,
  type AtomicUnitConsumerRouteDecision,
} from './AtomicUnitConsumerRoutingService'
import type { AtomicUnitRolloutService } from './AtomicUnitRolloutService'

export const ATOMIC_UNIT_AU5_CAPABILITIES = {
  retrieval: {
    id: 'atomic-units.retrieval-gateway',
    version: '1.0.0',
    cellId: 'au5.c9.retrieval-gateway.v1',
  },
  chatContext: {
    id: 'atomic-units.chat-context-tier3',
    version: '1.0.0',
    cellId: 'au5.c10.chat-context-tier3.v1',
  },
  canonicalAgentContext: {
    id: 'atomic-units.canonical-agent-context',
    version: '1.0.0',
    cellId: 'au5.c11.canonical-agent-context.v1',
  },
  chatCompaction: {
    id: 'atomic-units.chat-assertion-delta-compaction',
    version: '1.0.0',
    cellId: 'au5.c12.chat-compaction.v1',
  },
  representations: {
    id: 'atomic-units.representations',
    version: '1.0.0',
    cellId: 'au5.representations.v1',
  },
} as const

export type AtomicUnitAu5Consumer = keyof typeof ATOMIC_UNIT_AU5_CAPABILITIES

const cells: readonly AtomicUnitConsumerRouteCell[] = [
  {
    cell_id: ATOMIC_UNIT_AU5_CAPABILITIES.retrieval.cellId,
    consumer_key: 'retrieval-gateway.atomic-unit-branch',
    object_family: 'prepared-object',
    profile_key: 'retrieval-gateway.v2',
    label_key: 'atomic-unit.retrieval-candidate',
    source_class: 'current-policy-visible-lineage',
    capability_id: ATOMIC_UNIT_AU5_CAPABILITIES.retrieval.id,
    capability_version: ATOMIC_UNIT_AU5_CAPABILITIES.retrieval.version,
  },
  {
    cell_id: ATOMIC_UNIT_AU5_CAPABILITIES.chatContext.cellId,
    consumer_key: 'chat-context-resolver.tier-3',
    object_family: 'chat-context-subject',
    profile_key: 'chat-context.tier-3.v1',
    label_key: 'atomic-unit.chat-context',
    source_class: 'current-policy-visible-lineage',
    capability_id: ATOMIC_UNIT_AU5_CAPABILITIES.chatContext.id,
    capability_version: ATOMIC_UNIT_AU5_CAPABILITIES.chatContext.version,
  },
  {
    cell_id: ATOMIC_UNIT_AU5_CAPABILITIES.canonicalAgentContext.cellId,
    consumer_key: 'canonical-agent.context-builder',
    object_family: 'chat-context-subject',
    profile_key: 'canonical-agent.atomic-context.v1',
    label_key: 'atomic-unit.canonical-agent-context',
    source_class: 'current-policy-visible-lineage',
    capability_id: ATOMIC_UNIT_AU5_CAPABILITIES.canonicalAgentContext.id,
    capability_version: ATOMIC_UNIT_AU5_CAPABILITIES.canonicalAgentContext.version,
  },
  {
    cell_id: ATOMIC_UNIT_AU5_CAPABILITIES.chatCompaction.cellId,
    consumer_key: 'canonical-agent.chat-compactor',
    object_family: 'chat-thread',
    profile_key: 'canonical-agent.assertion-delta.v1',
    label_key: 'chat.compaction.delta',
    source_class: 'typed-runtime-and-user-state',
    capability_id: ATOMIC_UNIT_AU5_CAPABILITIES.chatCompaction.id,
    capability_version: ATOMIC_UNIT_AU5_CAPABILITIES.chatCompaction.version,
  },
  {
    cell_id: ATOMIC_UNIT_AU5_CAPABILITIES.representations.cellId,
    consumer_key: 'atomic-unit.representation-materializer',
    object_family: 'atomic-unit-owner',
    profile_key: 'atomic-unit-representation.canonical.v1',
    label_key: 'atomic-unit.representation',
    source_class: 'current-policy-visible-lineage',
    capability_id: ATOMIC_UNIT_AU5_CAPABILITIES.representations.id,
    capability_version: ATOMIC_UNIT_AU5_CAPABILITIES.representations.version,
  },
]

export interface AtomicUnitAu5RouteResolver {
  resolve(input: {
    tenant_id: string
    cohort: AtomicUnitConsumerCohort
    cell_id: string
  }): Promise<Readonly<AtomicUnitConsumerRouteDecision>>
}

export function createAtomicUnitAu5RoutingService(
  rollout: Pick<AtomicUnitRolloutService, 'getEffectiveRollout'>
): AtomicUnitConsumerRoutingService {
  return new AtomicUnitConsumerRoutingService(rollout, cells)
}

export function resolveAtomicUnitAu5Route(
  routing: AtomicUnitAu5RouteResolver,
  consumer: AtomicUnitAu5Consumer,
  input: { tenantId: string; cohort: AtomicUnitConsumerCohort }
): Promise<Readonly<AtomicUnitConsumerRouteDecision>> {
  return routing.resolve({
    tenant_id: input.tenantId,
    cohort: input.cohort,
    cell_id: ATOMIC_UNIT_AU5_CAPABILITIES[consumer].cellId,
  })
}
