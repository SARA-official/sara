import { resolve } from 'node:path'

import dotenv from 'dotenv'

import {
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from '../services/chat/ChatAtomicUnitMaterializationContract'
import { listAtomicContextProfileContracts } from '../services/atomic-units/AtomicContextProfileContract'
import { ATOMIC_CONTEXT_READ_CAPABILITY_ID } from '../services/atomic-units/AtomicContextReadCapability'
import { ATOMIC_UNIT_AU5_CAPABILITIES } from '../services/atomic-units/AtomicUnitAu5Routing'

dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })

function option(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1]?.trim() || null : null
}

function requiredOption(name: string): string {
  const value = option(name)
  if (!value) throw new Error(`${name} is required.`)
  return value
}

function printHelp(): void {
  process.stdout.write(
    'Usage: pnpm atomic-units:activate-live --tenant-id UUID --decided-by UUID [--idempotency-prefix KEY] [--reason TEXT]\n'
  )
}

async function main(): Promise<void> {
  if (process.argv.includes('--help')) {
    printHelp()
    return
  }

  const tenantId = requiredOption('--tenant-id')
  const decidedBy = requiredOption('--decided-by')
  const idempotencyPrefix = option('--idempotency-prefix') ?? `atomic-units-live:${tenantId}:v1`
  const reason =
    option('--reason') ??
    'The platform operator explicitly enabled live Atomic Unit materialization and context reads for this tenant.'

  const [{ closeDatabase, getDatabase }, { runWithDatabaseTenantContext }] = await Promise.all([
    import('../config/database'),
    import('../services/DatabaseTenantContext'),
  ])
  const { ToolBrokerRolloutService } = await import('../toolbroker/rollout/ToolBrokerRolloutService')
  const { createAtomicUnitProductionRollout } =
    await import('../services/atomic-units/AtomicUnitProductionRollout')

  try {
    const result = await runWithDatabaseTenantContext(
      { tenantId, userId: decidedBy, tenantRole: 'admin', isPlatformAdmin: true },
      async () => {
        const db = getDatabase()
        const rollouts = new ToolBrokerRolloutService(db)

        const shadowDecision = await rollouts.requestDecision({
          tenantId,
          capabilityId: 'atomic-units.chat-explicit-shadow',
          capabilityVersion: '1.0.0',
          idempotencyKey: `${idempotencyPrefix}:disable-shadow`,
          toStage: 'disabled',
          reason:
            'The historical explicit-chat shadow producer is disabled because live materialization is authoritative.',
          decidedBy,
        })

        const liveCapabilities = [
          {
            capabilityId: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
            capabilityVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
          },
          {
            capabilityId: ATOMIC_UNIT_AU5_CAPABILITIES.canonicalAgentContext.id,
            capabilityVersion: ATOMIC_UNIT_AU5_CAPABILITIES.canonicalAgentContext.version,
          },
          {
            capabilityId: ATOMIC_CONTEXT_READ_CAPABILITY_ID,
            capabilityVersion: '1.0.0',
          },
          ...listAtomicContextProfileContracts().map((profile) => ({
            capabilityId: profile.rolloutCapabilityId,
            capabilityVersion: profile.rolloutCapabilityVersion,
          })),
        ]

        const decisions = []
        for (const capability of liveCapabilities) {
          decisions.push(
            await rollouts.requestDecision({
              tenantId,
              ...capability,
              idempotencyKey: `${idempotencyPrefix}:${capability.capabilityId}:${capability.capabilityVersion}`,
              toStage: 'default',
              reason,
              operatorActivationOptIn: true,
              decidedBy,
            })
          )
        }

        const atomicRollout = createAtomicUnitProductionRollout(db)
        const [materializationAllowed, canonicalAgentContextAllowed, shadowAllowed] =
          await Promise.all([
            atomicRollout.isExecutionAllowed(
              {
                tenant_id: tenantId,
                capability_id: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
                capability_version: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
              },
              'materializer'
            ),
            atomicRollout.isExecutionAllowed(
              {
                tenant_id: tenantId,
                capability_id: ATOMIC_UNIT_AU5_CAPABILITIES.canonicalAgentContext.id,
                capability_version: ATOMIC_UNIT_AU5_CAPABILITIES.canonicalAgentContext.version,
              },
              'consumer'
            ),
            atomicRollout.isExecutionAllowed(
              {
                tenant_id: tenantId,
                capability_id: 'atomic-units.chat-explicit-shadow',
                capability_version: '1.0.0',
              },
              'shadow'
            ),
          ])

        return {
          schema: 'sara.atomic-units-live-activation.v1',
          tenant_id: tenantId,
          shadow: {
            decision_id: shadowDecision.decision.id,
            stage: shadowDecision.effective.stage,
            execution_allowed: shadowAllowed,
          },
          live: decisions.map((decision) => ({
            capability_id: decision.decision.capability_id,
            capability_version: decision.decision.capability_version,
            decision_id: decision.decision.id,
            decision_sequence: decision.decision.decision_sequence,
            stage: decision.effective.stage,
            execution_allowed: decision.effective.execution_allowed,
            scorecard_id: decision.decision.scorecard_id,
          })),
          verified: {
            materialization_allowed: materializationAllowed,
            canonical_agent_context_allowed: canonicalAgentContextAllowed,
            shadow_disabled: !shadowAllowed,
          },
        }
      }
    )

    if (
      !result.verified.materialization_allowed ||
      !result.verified.canonical_agent_context_allowed ||
      !result.verified.shadow_disabled ||
      result.live.some(
        (capability) => capability.stage !== 'default' || !capability.execution_allowed
      )
    ) {
      throw new Error('Live Atomic Unit activation did not produce the required effective state.')
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } finally {
    await closeDatabase()
  }
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
