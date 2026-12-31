import { getDatabase } from '../config/database'
import { agentLoopVersionCutoverService } from '../services/AgentLoopVersionCutoverService'

function readOption(name: string): string | null {
  const prefix = `--${name}=`
  const argument = process.argv.slice(2).find((value) => value.startsWith(prefix))
  return argument ? argument.slice(prefix.length).trim() || null : null
}

async function main() {
  const apply = process.argv.includes('--apply')
  const tenantId = readOption('tenant-id')
  const report = await agentLoopVersionCutoverService.reconcile({ apply, tenantId })
  console.log(JSON.stringify(report, null, 2))
  if (!apply) {
    console.log(
      'Dry run only. Re-run with --apply after active legacy sessions have completed or been cancelled.'
    )
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
  .finally(async () => {
    await getDatabase().destroy()
  })
