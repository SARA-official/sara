import {
  resolveToolBrokerFallbackAccess,
  toolBrokerCapabilityFallbacks,
  type ToolBrokerCohortStage,
  type ToolBrokerFallbackRestoreMode,
} from '../toolbroker/governance/CapabilityFallbackRegistry'

function argument(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? (process.argv[index + 1] ?? null) : null
}

const stage = (argument('--stage') ?? 'default') as ToolBrokerCohortStage
const restoreMode = (argument('--restore-mode') ?? 'normal') as ToolBrokerFallbackRestoreMode
if (!['disabled', 'shadow', 'canary', 'preferred', 'default'].includes(stage)) {
  throw new Error('Invalid --stage.')
}
if (!['normal', 'emergency_restore', 'admin_debug'].includes(restoreMode)) {
  throw new Error('Invalid --restore-mode.')
}

process.stdout.write(
  `${JSON.stringify(
    {
      schema: 'sara.toolbroker.fallback-inventory.v1',
      stage,
      restore_mode: restoreMode,
      fallbacks: toolBrokerCapabilityFallbacks.map((fallback) => ({
        ...fallback,
        access: resolveToolBrokerFallbackAccess({ fallback, stage, restoreMode }),
      })),
    },
    null,
    2
  )}\n`
)
