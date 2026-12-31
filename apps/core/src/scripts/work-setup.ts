/**
 * Creates the project "SARA entwickeln", its board and the employees Astra, Claude, DeepSeek and
 * Qwen in one tenant. Safe to run again: what exists stays as it is.
 *
 *   pnpm exec tsx src/scripts/work-setup.ts --tenant <uuid> [--owner-email <email>] [--prefix SARA] [--name "SARA entwickeln"]
 *
 * Needs the environment of the Core it is meant for (DATABASE_URL). Starts nothing, sends nothing.
 */
import { parseArgs } from 'node:util'

// First: BoardItemMoveService and TaskService import each other, and only this order works.
import '../services/BoardItemMoveService'
import { closeDatabase, suppressDatabaseQueryLog } from '../config/database'
import { setUpWorkProject } from '../services/work/WorkSetupService'

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    tenant: { type: 'string' }, 'owner-email': { type: 'string' },
    prefix: { type: 'string', default: 'SARA' }, name: { type: 'string', default: 'SARA entwickeln' },
  } })
  if (!values.tenant) throw new Error('--tenant <uuid> is missing')
  suppressDatabaseQueryLog()
  const report = await setUpWorkProject({
    tenantId: values.tenant, ownerEmail: values['owner-email'], prefix: values.prefix!, name: values.name!,
  })
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
}

main()
  .then(() => 0, (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  })
  .then(async (code) => {
    await closeDatabase().catch(() => undefined)
    process.exit(code)
  })
