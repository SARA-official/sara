/**
 * Connector live result probe — opt-in, read-only against the provider.
 *
 * Dry run (default; no database, no provider): prints the plan and runs the pass/fail logic on the
 * recorded provider shapes in `toolbroker/conformance/providerFixtures.ts`.
 *
 *   pnpm -C apps/core exec tsx src/scripts/connector-conformance-live-probe.ts [--capability <id>]
 *
 * Live (the maintainer triggers it; owner tenant on Demo):
 *
 *   CONNECTOR_PROBE_CONFIRM_TENANT=<tenant> pnpm -C apps/core exec tsx \
 *     src/scripts/connector-conformance-live-probe.ts --live --tenant <tenant> \
 *     [--connection <id>] [--capability <id>] [--out <file.json>]
 *
 * Live mode issues only Broker reads (provider GETs). Like every Broker read it records
 * tool_broker_run rows in the database DATABASE_URL points at — which is why it refuses to run
 * unless CONNECTOR_PROBE_CONFIRM_TENANT repeats --tenant. Never prints credentials or raw payloads;
 * the report carries refs, the chosen filter value and verdicts.
 */
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { defaultToolBrokerCapabilityAdapters } from '../toolbroker/adapters/MocoInvoiceAdapter'
import { CONNECTOR_PROVIDER_FIXTURES } from '../toolbroker/conformance/providerFixtures'
import {
  evaluateFilteredRead,
  pickFilterValue,
  planForCapability,
  withFilterValue,
  type ProbePreview,
  type ProbeVerdict,
} from '../toolbroker/conformance/liveResultProbe'
import type { ToolBrokerIntent, ToolBrokerReadResult } from '../toolbroker/types'

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : undefined
}

type Reader = (intent: ToolBrokerIntent) => Promise<ToolBrokerReadResult<unknown>>

async function liveReader(
  tenantId: string,
  connectionId: string | undefined
): Promise<{
  read: Reader
  close: () => Promise<void>
}> {
  const { closeDatabase, getDatabase } = await import('../config/database')
  const { runWithDatabaseTenantContext } = await import('../services/DatabaseTenantContext')
  const { ToolBrokerService } = await import('../toolbroker/ToolBrokerService')
  const read: Reader = async (intent) => {
    const output = await runWithDatabaseTenantContext(
      { tenantId, userId: null, tenantRole: 'admin', isPlatformAdmin: false },
      () =>
        new ToolBrokerService(getDatabase() as any).read({
          tenantId,
          surface: 'api',
          idempotencyKey: `connector-conformance-probe:${randomUUID()}`,
          intent: { ...intent, ...(connectionId ? { connection_id: connectionId } : {}) },
        })
    )
    return output.result as ToolBrokerReadResult<unknown>
  }
  return { read, close: closeDatabase }
}

async function main(): Promise<void> {
  const live = process.argv.includes('--live')
  const tenantId = argument('--tenant')
  const only = argument('--capability')
  const out = argument('--out')
  if (live) {
    if (!tenantId) throw new Error('--live requires --tenant <tenant id>.')
    if (process.env.CONNECTOR_PROBE_CONFIRM_TENANT !== tenantId) {
      throw new Error('--live requires CONNECTOR_PROBE_CONFIRM_TENANT to repeat --tenant.')
    }
  }
  const adapters = defaultToolBrokerCapabilityAdapters().filter(
    (adapter) => !only || adapter.adapter_id === only
  )
  const reader = live ? await liveReader(tenantId!, argument('--connection')) : null
  const verdicts: ProbeVerdict[] = []
  const plan: Array<Record<string, unknown>> = []
  try {
    for (const adapter of adapters) {
      for (const step of planForCapability(adapter.capability_card)) {
        const fixture = CONNECTOR_PROVIDER_FIXTURES[adapter.adapter_id]?.[step.entity]
        const read: Reader = reader
          ? reader.read
          : async (intent) =>
              adapter.normalize(fixture?.records ?? [], adapter.validateIntent(intent), {
                connection_ref: 'dry-run',
                source_mode: 'live',
                fetched_at: new Date().toISOString(),
              })
        let seed: ToolBrokerReadResult<unknown> | null = null
        try {
          seed = await read(step.seed_intent)
        } catch (error) {
          verdicts.push(evaluateFilteredRead(step, step.seed_intent.mode, null, null))
          plan.push({ ...step, seed_error: error instanceof Error ? error.message : String(error) })
          continue
        }
        const value = pickFilterValue(seed.records as ProbePreview[])
        plan.push({ ...step, seed_hits: seed.records.length, filter_value: value })
        for (const mode of step.filtered_modes) {
          if (!value) {
            verdicts.push(evaluateFilteredRead(step, mode, null, null))
            continue
          }
          let filtered: ToolBrokerReadResult<unknown> | null = null
          try {
            filtered = await read(withFilterValue(step, mode, value))
          } catch {
            filtered = null
          }
          verdicts.push(evaluateFilteredRead(step, mode, value, filtered))
        }
      }
    }
  } finally {
    await reader?.close()
  }
  const report = {
    schema: 'sara.connector-conformance.live-probe.v1',
    mode: live ? 'live' : 'dry_run',
    note: live
      ? 'Broker reads against the tenant connections.'
      : 'Dry run on recorded fixtures: the provider does not filter here, so mismatches show the evaluation mechanics, not provider behaviour.',
    plan,
    verdicts,
  }
  if (out) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
  if (live && verdicts.some((verdict) => verdict.status === 'fail')) process.exitCode = 1
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
