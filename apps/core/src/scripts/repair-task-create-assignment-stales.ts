import { taskMutationRepairService } from '../services/TaskMutationRepairService'

function argValue(name: string): string | null {
  const index = process.argv.indexOf(name)
  if (index === -1) return null
  return process.argv[index + 1] ?? null
}

function hasArg(name: string): boolean {
  return process.argv.includes(name)
}

async function main() {
  const apply = hasArg('--apply')
  const dryRun = hasArg('--dry-run') || !apply
  const tenantId = argValue('--tenant-id')
  const parentTaskId = argValue('--parent-task-id')
  const limitValue = argValue('--limit')
  const limit = limitValue ? Number.parseInt(limitValue, 10) : 100
  const includeBlocked = hasArg('--include-blocked')

  if (apply && hasArg('--dry-run')) {
    throw new Error('Use either --dry-run or --apply, not both.')
  }

  const result = await taskMutationRepairService.processPendingTaskMutationRepairs({
    tenantId,
    parentTaskId,
    limit: Number.isFinite(limit) ? limit : 100,
    dryRun,
    includeBlocked,
  })

  console.log(
    JSON.stringify(
      {
        mode: dryRun ? 'dry-run' : 'apply',
        include_blocked: includeBlocked,
        ...result,
      },
      null,
      2
    )
  )
  process.exit(0)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
