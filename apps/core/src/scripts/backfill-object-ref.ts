import { getDatabase } from '../config/database'
import { PreparedObjectBackfillService } from '../services/prepared-metadata'

interface Args {
  dryRun: boolean
  tenantId: string | null
  objectType: string | null
  limit: number | null
  deterministicOnly: boolean
}

function parseFlagMap(argv: string[]): Map<string, string> {
  const map = new Map<string, string>()

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) continue

    const raw = token.slice(2)
    const [key, inlineValue] = raw.split('=', 2)
    if (inlineValue !== undefined) {
      map.set(key, inlineValue)
      continue
    }

    const next = argv[index + 1]
    if (next && !next.startsWith('--')) {
      map.set(key, next)
      index += 1
    } else {
      map.set(key, 'true')
    }
  }

  return map
}

function readBoolean(map: Map<string, string>, names: string[], fallback: boolean): boolean {
  for (const name of names) {
    if (!map.has(name)) continue
    const value = String(map.get(name) || '')
      .trim()
      .toLowerCase()
    return value === 'true' || value === '1' || value === 'yes'
  }
  return fallback
}

function parseArgs(argv: string[]): Args {
  const map = parseFlagMap(argv)
  const limitRaw = map.get('limit')

  return {
    dryRun: readBoolean(map, ['dry-run', 'dryRun'], true),
    tenantId: map.get('tenant') || map.get('tenant-id') || map.get('tenantId') || null,
    objectType: map.get('object-type') || map.get('objectType') || null,
    limit: limitRaw && Number.isFinite(Number(limitRaw)) ? Number(limitRaw) : null,
    deterministicOnly: readBoolean(map, ['deterministic-only', 'deterministicOnly'], false),
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const db = getDatabase()
  const service = new PreparedObjectBackfillService(db)

  try {
    const result = await service.backfill({
      dryRun: args.dryRun,
      tenantId: args.tenantId,
      objectType: args.objectType,
      limit: args.limit,
      deterministicOnly: args.deterministicOnly,
      allowAllTenants: true,
    })

    console.log(JSON.stringify(result, null, 2))
  } finally {
    await db.destroy()
  }
}

main().catch((error) => {
  console.error(
    JSON.stringify(
      {
        status: 'error',
        message: error instanceof Error ? error.message : String(error),
      },
      null,
      2
    )
  )
  process.exitCode = 1
})
