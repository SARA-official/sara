import {
  parseToolBrokerBriefSourceScopeFactsList,
  type ToolBrokerBriefSourceScopeFacts,
} from '../workplanner/ToolBrokerBriefNodeExecutors'
import {
  buildToolBrokerSourceSetAuthorization,
  type ToolBrokerConnectorSourceTarget,
  type ToolBrokerEmailSourceScope,
  type ToolBrokerSourceSetAuthorization,
} from './ToolBrokerStoredSourceAuthorization'
import type { toolBrokerRereadNotice } from './ToolBrokerFreshReplay'

type ToolBrokerRereadNotice = ReturnType<typeof toolBrokerRereadNotice>

export type ToolBrokerBriefConnectorSourceEvidence =
  | {
      kind: 'exact'
      nested_run_id: string
      source_authorization: ToolBrokerConnectorSourceTarget
    }
  | {
      kind: 'fresh_only'
      nested_run_id: string
      fresh_reexecution?: ToolBrokerRereadNotice
      limitation: string
    }
  | {
      kind: 'unavailable'
      reason: string
    }

export type ToolBrokerBriefSourceResolution =
  | {
      kind: 'exact'
      source_authorization: ToolBrokerSourceSetAuthorization
    }
  | {
      kind: 'fresh_only'
      current_source_authorization: ToolBrokerSourceSetAuthorization | null
      nested_runs: Array<Extract<ToolBrokerBriefConnectorSourceEvidence, { kind: 'fresh_only' }>>
      limitations: string[]
    }
  | {
      kind: 'unavailable'
      reason: string
    }

export interface ToolBrokerBriefSourceAuthorityPorts {
  email: {
    authorizeMailboxSourceAuthorization(input: {
      tenantId: string
      sourceAuthorization: ToolBrokerEmailSourceScope
    }): Promise<boolean>
  }
  connector: {
    authorizeSourceAuthorization(input: {
      tenantId: string
      sourceAuthorization: ToolBrokerConnectorSourceTarget
    }): Promise<boolean>
    getBriefSourceEvidenceForRun(input: {
      tenantId: string
      requestedBy: string | null
      brokerRunId: string
      workPlannerRunId: string
      nodeKey: string
      attempt: number
    }): Promise<ToolBrokerBriefConnectorSourceEvidence>
  }
}

/**
 * The single terminal/replay authority for Tool Broker Brief sources. WorkPlanner may retain an
 * exact email scope, but a connector credential epoch never crosses into its output: the nested
 * Broker run is rebound to the exact planner/node attempt here and yields the immutable target.
 */
export class ToolBrokerBriefSourceAuthority {
  constructor(private readonly ports: ToolBrokerBriefSourceAuthorityPorts) {}

  async resolve(input: {
    tenantId: string
    requestedBy: string | null
    workPlannerRunId: string
    sourceScopeFacts: unknown
  }): Promise<ToolBrokerBriefSourceResolution> {
    const facts = parseToolBrokerBriefSourceScopeFactsList(input.sourceScopeFacts)
    if (!facts) return { kind: 'unavailable', reason: 'source_scope_facts_invalid' }
    try {
      const emailScopes: ToolBrokerEmailSourceScope[] = []
      const connectorTargets: ToolBrokerConnectorSourceTarget[] = []
      const freshOnlyRuns: Array<
        Extract<ToolBrokerBriefConnectorSourceEvidence, { kind: 'fresh_only' }>
      > = []
      for (const fact of facts) {
        if (fact.kind === 'email_scope') {
          emailScopes.push(fact.email_scope)
          continue
        }
        const evidence = await this.ports.connector.getBriefSourceEvidenceForRun({
          tenantId: input.tenantId,
          requestedBy: input.requestedBy,
          brokerRunId: fact.broker_run_id,
          workPlannerRunId: input.workPlannerRunId,
          nodeKey: fact.node_key,
          attempt: fact.attempt,
        })
        if (evidence.kind === 'unavailable') return evidence
        if (evidence.kind === 'fresh_only') {
          freshOnlyRuns.push(evidence)
          continue
        }
        connectorTargets.push(evidence.source_authorization)
      }
      if (freshOnlyRuns.length === 0) {
        return {
          kind: 'exact',
          source_authorization: buildToolBrokerSourceSetAuthorization({
            emailScopes,
            connectorTargets,
          }),
        }
      }
      const currentSourceAuthorization =
        emailScopes.length + connectorTargets.length > 0
          ? buildToolBrokerSourceSetAuthorization({ emailScopes, connectorTargets })
          : null
      return {
        kind: 'fresh_only',
        current_source_authorization: currentSourceAuthorization,
        nested_runs: freshOnlyRuns,
        limitations: [...new Set(freshOnlyRuns.map((entry) => entry.limitation))],
      }
    } catch {
      return { kind: 'unavailable', reason: 'source_resolution_failed' }
    }
  }

  async authorizeResolution(
    tenantId: string,
    resolution: ToolBrokerBriefSourceResolution
  ): Promise<boolean> {
    if (resolution.kind === 'unavailable') return false
    if (resolution.kind === 'exact') {
      return this.authorize(tenantId, resolution.source_authorization)
    }
    return resolution.current_source_authorization
      ? this.authorize(tenantId, resolution.current_source_authorization)
      : true
  }

  async authorize(
    tenantId: string,
    sourceAuthorization: ToolBrokerSourceSetAuthorization
  ): Promise<boolean> {
    try {
      const results = await Promise.all([
        ...sourceAuthorization.email_scopes.map((scope) =>
          this.ports.email.authorizeMailboxSourceAuthorization({
            tenantId,
            sourceAuthorization: scope,
          })
        ),
        ...sourceAuthorization.connector_targets.map((target) =>
          this.ports.connector.authorizeSourceAuthorization({
            tenantId,
            sourceAuthorization: target,
          })
        ),
      ])
      return results.length > 0 && results.every((allowed) => allowed === true)
    } catch {
      return false
    }
  }
}

export type { ToolBrokerBriefSourceScopeFacts }
