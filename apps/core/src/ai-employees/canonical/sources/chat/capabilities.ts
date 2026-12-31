// Resolve current tool availability for one actor. The broker still authorizes each operation.
// Only deployment schema facts are process-cached by ChatCapabilityReadiness.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../../config/database'
import { env } from '../../../../config/env'
import { agentWorkspaceEnabled } from '../../runtime/agentWorkspaceRouting'
import { ToolBrokerRolloutService } from '../../../../toolbroker/rollout/ToolBrokerRolloutService'
import { listAtomicContextProfileContracts } from '../../../../services/atomic-units/AtomicContextProfileContract'
import { createAtomicUnitProductionRollout } from '../../../../services/atomic-units/AtomicUnitProductionRollout'
import {
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from '../../../../services/chat/ChatAtomicUnitMaterializationContract'
import {
  getCaseResearchReadiness, getMemoryFirewallReadiness, getOpportunityResearchReadiness,
  getToolBrokerBriefReadiness, getToolBrokerConnectorReadiness, getToolBrokerHarnessReadiness,
} from '../../../../toolbroker/runtime'
import { resolveAgentRuntimeSchemaReadiness } from '../../runtime/schemaReadiness'
import { loadCanonicalAgentAtomicContextReadGates } from '../../tools/surfaces/atomicContextReadGates'
import { createChatCapabilitySchemaDatabase, inspectChatCapabilityDurabilitySchema } from './ChatCapabilityReadiness'

type Db = Kysely<Database>

async function currentAccess(db: Db, tenantId: string) {
  const { rows } = await sql<{ chores: boolean; proposals: boolean }>`
    SELECT to_regclass('public.ai_chore') IS NOT NULL AS chores,
      to_regclass('public.tool_broker_write_proposal') IS NOT NULL
      AND to_regclass('public.tool_broker_write_command') IS NOT NULL
      AND to_regclass('public.tool_broker_write_audit') IS NOT NULL
      AND EXISTS (
        SELECT FROM public.uconnector_connection
        WHERE tenant_id = ${tenantId}::uuid AND writes_enabled
          AND status = 'connected' AND auth_state = 'verified'
      ) AS proposals
  `.execute(db)
  return rows[0]
}

export async function loadChatCapabilities(db: Db, tenantId: string) {
  const schema = createChatCapabilitySchemaDatabase(db)
  // The context profiles and the materialization each ask for one decision: one fresh read for all.
  const decided = new ToolBrokerRolloutService(db).getCurrentAppliedDecisions(tenantId, [
    ...listAtomicContextProfileContracts().map(profile =>
      ({ capabilityId: profile.rolloutCapabilityId, capabilityVersion: profile.rolloutCapabilityVersion })),
    { capabilityId: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
      capabilityVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION },
  ])
  // A failed read reaches every check that asks, as before; this one only keeps it from going unobserved.
  decided.catch(() => undefined)
  const rollout = createAtomicUnitProductionRollout(db, {
    getCurrentAppliedDecision: async (_tenantId, capabilityId, capabilityVersion) =>
      (await decided).get(`${capabilityId}@${capabilityVersion}`) ?? null,
  })
  const [access, connector, harness, brief, research, cases, memory, runtime, reads, materialize] =
    await Promise.all([
      currentAccess(db, tenantId),
      getToolBrokerConnectorReadiness(schema),
      getToolBrokerHarnessReadiness(schema),
      getToolBrokerBriefReadiness(schema),
      getOpportunityResearchReadiness(schema),
      getCaseResearchReadiness(schema),
      getMemoryFirewallReadiness(schema),
      resolveAgentRuntimeSchemaReadiness({ db, inspect: inspectChatCapabilityDurabilitySchema }),
      loadCanonicalAgentAtomicContextReadGates({ consumer: 'chat', tenantId, rollout }),
      rollout.isExecutionAllowed({
        tenant_id: tenantId,
        capability_version: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
        capability_id: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
      }, 'materializer').catch(() => false),
    ])
  return {
    chore_create_ready: access?.chores === true,
    agentWorkspaceV2: agentWorkspaceEnabled(),
    subprocessCreationReady: runtime.ready,
    toolBrokerConnectorReadsReady: connector.ready,
    toolBrokerHarnessReady: harness.ready,
    toolBrokerHarnessShadowEnabled: harness.shadow_enabled,
    toolBrokerBriefReady: brief.ready,
    toolBrokerControlledWritesReady: env.TOOL_BROKER_CONTROLLED_WRITES_API_ENABLED &&
      access?.proposals === true && connector.ready && harness.ready,
    opportunityResearchReady: research.ready,
    caseResearchReady: cases.ready,
    memoryFirewallReady: memory.ready,
    atomicContextReadGates: reads,
    atomicUnitChatMaterializationReady: materialize,
    atomicUnitChatShadowReady: false,
    capabilityProbeReports: Object.entries({ tool_broker_harness: harness, source_summary_create: brief,
      opportunity_research: research, evidence_dossier_create: cases, memory_firewall: memory })
      .map(([capability, probe]) => ({ capability, probe_status: probe.probe_status,
        decision: probe.ready ? 'available' : 'withheld' })),
  }
}
