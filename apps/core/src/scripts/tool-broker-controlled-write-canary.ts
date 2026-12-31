import { z } from 'zod'
import {
  CONTROLLED_WRITE_CANARY_RESOURCE,
  ControlledWriteCanaryDriver,
  createControlledWriteCanaryRunId,
  type ControlledWriteCanaryInput,
} from '../toolbroker/writes/ControlledWriteCanaryDriver'

const help = `Usage:
  pnpm -C apps/core exec tsx src/scripts/tool-broker-controlled-write-canary.ts [options]

Required options:
  --tenant-id <uuid>
  --actor-id <uuid>
  --active-hat-id <uuid>
  --connection-id <uuid>
  --capability-id <id>
  --capability-version <version>
  --expected-decision-id <uuid>
  --provider-key <key>
  --resource-key agendaevents
  --run-id <SARA-CANARY-...>
  --starts-at <ISO timestamp>
  --ends-at <ISO timestamp, at most 30 minutes after starts-at>

Execution options:
  --execute
  --confirm-live-provider-mutation

Without --execute, this command emits a plan and performs no database or provider work.
`

const valueSchema = z.string().trim().min(1).max(200)
const cliSchema = z.object({
  tenantId: z.string().uuid(),
  actorId: z.string().uuid(),
  activeHatId: z.string().uuid(),
  connectionId: z.string().uuid(),
  capabilityId: valueSchema,
  capabilityVersion: valueSchema,
  expectedDecisionId: z.string().uuid(),
  providerKey: valueSchema,
  resourceKey: z.literal(CONTROLLED_WRITE_CANARY_RESOURCE),
  runId: z.string().trim().min(1).max(160),
  startsAt: valueSchema,
  endsAt: valueSchema,
  execute: z.boolean(),
  confirmLiveProviderMutation: z.boolean(),
})

const valueFlags = new Map([
  ['--tenant-id', 'tenantId'],
  ['--actor-id', 'actorId'],
  ['--active-hat-id', 'activeHatId'],
  ['--connection-id', 'connectionId'],
  ['--capability-id', 'capabilityId'],
  ['--capability-version', 'capabilityVersion'],
  ['--expected-decision-id', 'expectedDecisionId'],
  ['--provider-key', 'providerKey'],
  ['--resource-key', 'resourceKey'],
  ['--run-id', 'runId'],
  ['--starts-at', 'startsAt'],
  ['--ends-at', 'endsAt'],
])

export function parseControlledWriteCanaryCliArgs(argv: string[]): ControlledWriteCanaryInput {
  const parsed: Record<string, string | boolean> = {
    execute: false,
    confirmLiveProviderMutation: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--execute') {
      parsed.execute = true
      continue
    }
    if (argument === '--confirm-live-provider-mutation') {
      parsed.confirmLiveProviderMutation = true
      continue
    }
    const key = argument ? valueFlags.get(argument) : undefined
    const value = argv[index + 1]
    if (!key || !value || value.startsWith('--')) {
      throw new Error(`Unknown or incomplete argument: ${argument ?? ''}`)
    }
    parsed[key] = value
    index += 1
  }
  const result = cliSchema.parse(parsed)
  if (result.execute && !result.confirmLiveProviderMutation) {
    throw new Error('--execute requires --confirm-live-provider-mutation.')
  }
  return {
    tenantId: result.tenantId,
    actorId: result.actorId,
    activeHatId: result.activeHatId,
    connectionId: result.connectionId,
    capabilityId: result.capabilityId,
    capabilityVersion: result.capabilityVersion,
    expectedDecisionId: result.expectedDecisionId,
    providerKey: result.providerKey,
    resourceKey: result.resourceKey,
    runId: result.runId,
    startsAt: result.startsAt,
    endsAt: result.endsAt,
    execute: result.execute,
  }
}

async function main(): Promise<void> {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(help)
    return
  }
  if (process.argv.includes('--generate-run-id')) {
    process.stdout.write(`${createControlledWriteCanaryRunId()}\n`)
    return
  }
  const input = parseControlledWriteCanaryCliArgs(process.argv.slice(2))
  if (!input.execute) {
    process.stdout.write(
      `${JSON.stringify(new ControlledWriteCanaryDriver().plan(input), null, 2)}\n`
    )
    return
  }
  const { runProductionControlledWriteCanary } =
    await import('../toolbroker/writes/ProductionControlledWriteCanaryDependencies')
  const result = await runProductionControlledWriteCanary(input)
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`Controlled-write canary failed: ${message}\n`)
  process.exitCode = 1
})
