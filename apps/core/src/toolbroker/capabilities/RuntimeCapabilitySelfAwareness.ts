import type { Kysely } from 'kysely'

import { getRuntimeBuildMetadata } from '../../services/RuntimeInstanceHeartbeatService'
import { ToolBrokerRolloutService } from '../rollout/ToolBrokerRolloutService'
import type { ToolBrokerEffectiveRollout } from '../rollout/types'
import {
  listToolBrokerCapabilityOwners,
  type ToolBrokerCapabilityOwner,
} from '../governance/CapabilityOwnershipRegistry'
import type { ToolBrokerCapabilitySnapshotReference } from './CapabilityGraphContracts'

const MAX_SHADOW_FEATURES = 8
const MEMORY_FIREWALL_SHADOW_CAPABILITY = {
  capability_id: 'atomic-units.memory-firewall-shadow',
  capability_version: '1.0.0',
} as const

type RuntimeBuildMetadata = ReturnType<typeof getRuntimeBuildMetadata>

interface RolloutReader {
  getEffectiveRollouts(
    tenantId: string,
    capabilities: Array<{ capabilityId: string; capabilityVersion: string }>
  ): Promise<ToolBrokerEffectiveRollout[]>
}

interface RuntimeCapabilitySelfAwarenessDependencies {
  buildMetadata?: () => RuntimeBuildMetadata
  rollout?: RolloutReader
  capabilityOwners?: () => readonly ToolBrokerCapabilityOwner[]
}

export interface RuntimeCapabilitySelfAwarenessInput {
  tenantId: string
  envelopeGeneratedAt: string
  graphRequested: boolean
  graphReference: ToolBrokerCapabilitySnapshotReference | null
}

function buildState(dirty: boolean | null): 'clean' | 'dirty' | 'unknown' {
  return dirty === false ? 'clean' : dirty === true ? 'dirty' : 'unknown'
}

function rolloutKey(capabilityId: string, capabilityVersion: string): string {
  return `${capabilityId}\u0000${capabilityVersion}`
}

function shadowStatus(
  rollout: ToolBrokerEffectiveRollout | undefined,
  rolloutReadFailed: boolean
): 'active_shadow' | 'disabled' | 'emergency_disabled' | 'registered_non_callable' | 'unknown' {
  if (rolloutReadFailed || !rollout) return 'unknown'
  if (rollout.emergency_disabled) return 'emergency_disabled'
  if (rollout.stage === 'shadow') return 'active_shadow'
  if (!rollout.stage || rollout.stage === 'disabled') return 'disabled'
  return 'registered_non_callable'
}

/**
 * Model-facing self-awareness for non-tool runtime surfaces. This projection is
 * deliberately bounded and omits provider operations, persistence details,
 * secrets, and operator-only rollout evidence.
 */
export class RuntimeCapabilitySelfAwarenessService {
  private readonly buildMetadata: () => RuntimeBuildMetadata
  private readonly rollout: RolloutReader
  private readonly capabilityOwners: () => readonly ToolBrokerCapabilityOwner[]

  constructor(db: Kysely<any>, dependencies: RuntimeCapabilitySelfAwarenessDependencies = {}) {
    this.buildMetadata = dependencies.buildMetadata ?? getRuntimeBuildMetadata
    this.rollout = dependencies.rollout ?? new ToolBrokerRolloutService(db)
    this.capabilityOwners =
      dependencies.capabilityOwners ?? (() => listToolBrokerCapabilityOwners())
  }

  async getSnapshot(input: RuntimeCapabilitySelfAwarenessInput) {
    const build = this.buildMetadata()
    const allShadowOwners = this.capabilityOwners().filter(
      (owner) =>
        owner.capability_id.startsWith('atomic-units.') &&
        (owner.exposure === 'fixture_only' ||
          (owner.capability_id === MEMORY_FIREWALL_SHADOW_CAPABILITY.capability_id &&
            owner.capability_version === MEMORY_FIREWALL_SHADOW_CAPABILITY.capability_version)) &&
        owner.execution_entrypoints.length > 0
    )
    const shadowOwners = allShadowOwners.slice(0, MAX_SHADOW_FEATURES)

    let rollouts: ToolBrokerEffectiveRollout[] = []
    let rolloutReadFailed = false
    try {
      rollouts = await this.rollout.getEffectiveRollouts(
        input.tenantId,
        shadowOwners.map((owner) => ({
          capabilityId: owner.capability_id,
          capabilityVersion: owner.capability_version,
        }))
      )
    } catch {
      rolloutReadFailed = true
    }
    const rolloutByCapability = new Map(
      rollouts.map((rollout) => [
        rolloutKey(rollout.capability_id, rollout.capability_version),
        rollout,
      ])
    )

    const graphStatus = !input.graphRequested
      ? 'not_requested'
      : input.graphReference
        ? 'reused_immutable_snapshot'
        : 'unavailable'

    return {
      runtime_build: {
        service_version: build.service_version,
        build_commit: build.build_commit,
        build_time: build.build_time,
        build_state: buildState(build.build_dirty),
        metadata_source: build.metadata_source,
        capability_registry_digest: build.capability_registry_digest,
      },
      snapshot_timing: {
        envelope_generated_at: input.envelopeGeneratedAt,
        capability_graph: {
          status: graphStatus,
          snapshot_id: input.graphReference?.id ?? null,
          snapshot_generated_at: input.graphReference?.generated_at ?? null,
          note:
            graphStatus === 'reused_immutable_snapshot'
              ? 'This response is a fresh runtime envelope over a previously generated immutable capability graph snapshot.'
              : graphStatus === 'not_requested'
                ? 'Connector capability graph details were not requested for this response.'
                : 'No immutable capability graph snapshot was available for this response.',
        },
      },
      diagnostic_only: [
        {
          id: 'runtime.build-identity',
          status: buildState(build.build_dirty),
          callable: false,
          purpose: 'Identify the running Core build without exposing runtime secrets.',
        },
        {
          id: 'toolbroker.capability-graph-provenance',
          status: graphStatus,
          callable: false,
          purpose:
            'Distinguish this fresh capability envelope from the immutable graph snapshot it references.',
        },
      ],
      shadow_only: shadowOwners.map((owner) => {
        const rollout = rolloutByCapability.get(
          rolloutKey(owner.capability_id, owner.capability_version)
        )
        return {
          id: owner.capability_id,
          version: owner.capability_version,
          status: shadowStatus(rollout, rolloutReadFailed),
          rollout_stage: rollout?.stage ?? null,
          emergency_disabled: rollout?.emergency_disabled ?? false,
          callable: false,
          consumer_reads: false,
          mutation_authority: 'none' as const,
          canonical_business_writes: false,
          purpose:
            owner.baseline_exception ??
            'Diagnostic-only shadow producer with no model-facing execution entrypoint.',
        }
      }),
      limits: {
        shadow_feature_count: shadowOwners.length,
        shadow_feature_omitted_count: Math.max(0, allShadowOwners.length - shadowOwners.length),
        shadow_feature_limit: MAX_SHADOW_FEATURES,
      },
    }
  }
}
