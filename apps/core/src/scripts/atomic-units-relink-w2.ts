import { parseArgs } from 'node:util'
import { getDatabase } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { AtomicUnitRelinkService } from '../services/atomic-units/AtomicUnitRelinkService'

const WINFRED_TENANT = 'c830922a-2cb2-41da-ab54-719f8d09bc07'
async function main() {
  const { values } = parseArgs({
    options: { tenant: { type: 'string' }, apply: { type: 'boolean', default: false } },
    strict: true,
  })
  const tenantId = values.tenant
  if (
    !tenantId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(tenantId)
  )
    throw new Error('--tenant UUID is required')
  if (tenantId === WINFRED_TENANT) throw new Error('WINFRED_TENANT_DENIED')
  const db = getDatabase()
  try {
    await runWithDatabaseTenantContext({ tenantId, isPlatformAdmin: true }, async () => {
      const report = await new AtomicUnitRelinkService(db).relinkParked(tenantId, {
        apply: values.apply,
      })
      for (const decision of report.decisions) console.log(JSON.stringify(decision))
      console.log(
        JSON.stringify({
          mode: values.apply ? 'apply' : 'dry-run',
          units: report.decisions.length,
          inserted: report.inserted,
          skipped: { retracted: report.skippedRetracted },
        })
      )
    })
  } finally {
    await db.destroy()
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
