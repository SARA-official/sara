import { randomUUID } from 'node:crypto'
import { closeDatabase, getDatabase } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { ToolBrokerService } from '../toolbroker/ToolBrokerService'

async function main(): Promise<void> {
  const tenantId = process.env.TOOL_BROKER_SMOKE_TENANT_ID?.trim()
  const connectionId = process.env.TOOL_BROKER_SMOKE_CONNECTION_ID?.trim()
  if (!tenantId) {
    throw new Error('TOOL_BROKER_SMOKE_TENANT_ID is required.')
  }

  const output = await runWithDatabaseTenantContext(
    {
      tenantId,
      userId: null,
      tenantRole: 'admin',
      isPlatformAdmin: false,
    },
    () =>
      new ToolBrokerService(getDatabase() as any).read({
        tenantId,
        surface: 'api',
        idempotencyKey: `moco-smoke:${randomUUID()}`,
        intent: {
          operation: 'read',
          provider: 'moco',
          entity: 'invoice',
          mode: 'latest_n',
          count: 3,
          result_level: 'preview',
          ...(connectionId ? { connection_id: connectionId } : {}),
        },
      })
  )

  console.log(
    JSON.stringify(
      {
        broker_run_id: output.broker_run_id,
        trace_id: output.trace_id,
        status: output.result.status,
        record_count: output.result.records.length,
        dates: output.result.records.map((record: any) => record.date),
        refs: output.result.records.map((record: any) => record.ref),
        coverage: output.result.coverage,
        freshness: output.result.freshness,
        warning_codes: output.result.warnings.map((warning) => warning.code),
      },
      null,
      2
    )
  )
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
  .finally(async () => {
    await closeDatabase()
  })
