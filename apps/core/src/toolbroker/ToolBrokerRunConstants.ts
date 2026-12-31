import type { Selectable } from 'kysely'
import type { Database } from '../config/database'
import type { CapabilityGraphSnapshotService } from './capabilities/CapabilityGraphSnapshotService'

export interface ToolBrokerRunConstantsScope {
  tenantId: string
  agentSessionRunId?: string | null
  capabilityGraphSnapshotId?: string | null
}

/** What a read stores about the run it belongs to. */
export type ToolBrokerAgentRunFacts = Pick<Selectable<Database['agent_session_run']>, 'id' | 'model_id' | 'policy_id' |
  'prompt_hash' | 'tool_scope_hash' | 'last_worker_environment' | 'last_worker_release_sha' | 'agent_loop_version' |
  'execution_mode' | 'ingress_environment' | 'ingress_release_sha'>

type PinnedGraph = Awaited<ReturnType<CapabilityGraphSnapshotService['getSnapshotById']>>

/** Owned by one loop invocation, never by the service or process. No permission decisions live here. */
export class ToolBrokerRunConstants {
  /** Set only by this run's accepted compact projection. Access is checked again on every page. */
  compactReader?: import('../ai-employees/canonical/runtime/compactedTurns').CompactReader

  private readonly graphs = new Map<string, Promise<PinnedGraph | undefined>>()

  /** `run` is the row the owner of the lease wrote. It keeps it current: nobody else changes it while the lease holds. */
  constructor(private readonly tenantId: string, private readonly agentSessionRunId: string,
    readonly run?: ToolBrokerAgentRunFacts) {}

  matches(scope: ToolBrokerRunConstantsScope): boolean {
    return scope.tenantId === this.tenantId && scope.agentSessionRunId === this.agentSessionRunId
  }

  factsOf(tenantId: string, agentSessionRunId: string): ToolBrokerAgentRunFacts | undefined {
    return this.run?.id === agentSessionRunId && this.matches({ tenantId, agentSessionRunId }) ? this.run : undefined
  }

  /** Only a graph named by its id is the same for the whole run. Without one every read checks the current graph. */
  pinnedGraph(
    scope: ToolBrokerRunConstantsScope,
    load: () => Promise<PinnedGraph | undefined>
  ): Promise<PinnedGraph | undefined> {
    const key = scope.capabilityGraphSnapshotId
    if (!key || !this.matches(scope)) return load()
    const existing = this.graphs.get(key)
    if (existing) return existing
    const pending = (async () => load())().then(value => {
      if (!value) this.graphs.delete(key)
      return value
    }, error => {
      this.graphs.delete(key)
      throw error
    })
    this.graphs.set(key, pending)
    return pending
  }
}
