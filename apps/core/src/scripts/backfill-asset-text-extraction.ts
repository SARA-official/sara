import { getDatabase } from '../config/database'
import { runAssetTextBackfill } from '../services/AssetTextBackfillService'

interface BackfillArgs {
  tenantId: string | null
  limit: number
  execute: boolean
}

export function parseArgs(argv: string[]): BackfillArgs {
  const args: BackfillArgs = {
    tenantId: null,
    limit: 500,
    execute: false,
  }

  for (const arg of argv) {
    if (arg === '--execute') args.execute = true
    if (arg.startsWith('--tenant=')) args.tenantId = arg.slice('--tenant='.length)
    if (arg.startsWith('--limit=')) {
      const value = Number(arg.slice('--limit='.length))
      if (Number.isFinite(value) && value > 0) args.limit = Math.min(Math.trunc(value), 10_000)
    }
  }

  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const db = getDatabase()
  const result = await runAssetTextBackfill(
    {
      tenantId: args.tenantId,
      limit: args.limit,
      execute: args.execute,
    },
    db
  )

  console.log(JSON.stringify(result, null, 2))
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error)
      process.exit(1)
    })
}
