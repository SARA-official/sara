import type { ChannelBackfillOptions } from '../services/contacts/channels/runner'

/**
 * Copies the legacy `person.contacts` JSON channels into the canonical Contacts channel rows
 * (`contact_point`, `contact_channel_link`, `contact_postal_address`) with one `legacy_import`
 * field observation per legacy field, tenant by tenant, in resumable batches.
 *
 *   --dry-run (default)   plan only, in read-only transactions: counts what --apply would write
 *   --apply               write, one transaction per batch; the checkpoint advances with it
 *   --tenant <uuid>[,..]  the tenants to process (repeatable), or --all-tenants
 *   --batch-size <n>      persons per batch, 1..500 (default 100)
 *   --max-batches <n>     stop after n batches per tenant; the next run resumes at the checkpoint
 *   --rescan              start the pass over from the first person (idempotent: writes only what
 *                         is missing, e.g. contacts created after an earlier pass)
 *
 * Every write is ON CONFLICT DO NOTHING, so running it again writes nothing new. A failed batch
 * rolls back whole and leaves the checkpoint at the last committed batch; rerun to resume.
 *
 * Usage (from apps/core):
 *   pnpm exec tsx src/scripts/contacts-channel-backfill.ts --tenant <uuid>
 *   pnpm exec tsx src/scripts/contacts-channel-backfill.ts --tenant <uuid> --apply
 */

function values(argv: string[], name: string): string[] {
  const found: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!
    if (token === `--${name}`) {
      const next = argv[index + 1]
      if (!next || next.startsWith('--')) throw new Error(`--${name} needs a value`)
      found.push(next)
      index += 1
    } else if (token.startsWith(`--${name}=`)) found.push(token.slice(name.length + 3))
  }
  return found
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean)
}

function integer(argv: string[], name: string, fallback: number | null): number | null {
  const [raw] = values(argv, name)
  if (raw === undefined) return fallback
  const parsed = Number(raw)
  if (!Number.isInteger(parsed)) throw new Error(`--${name} must be an integer`)
  return parsed
}

const KNOWN = new Set([
  '--dry-run',
  '--apply',
  '--tenant',
  '--all-tenants',
  '--batch-size',
  '--max-batches',
  '--rescan',
  '--help',
])

export function parseChannelBackfillArgs(argv: string[]): ChannelBackfillOptions {
  for (const token of argv)
    if (token.startsWith('--') && !KNOWN.has(token.split('=')[0]!))
      throw new Error(`Unknown option ${token}`)
  const apply = argv.includes('--apply')
  if (apply && argv.includes('--dry-run')) throw new Error('Choose either --dry-run or --apply')
  const tenants = values(argv, 'tenant')
  const all = argv.includes('--all-tenants')
  if (all && tenants.length) throw new Error('Choose either --tenant or --all-tenants')
  return {
    mode: apply ? 'apply' : 'dry_run',
    tenantIds: all ? 'all' : tenants,
    batchSize: integer(argv, 'batch-size', 100)!,
    maxBatches: integer(argv, 'max-batches', null),
    rescan: argv.includes('--rescan'),
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv.includes('--help')) {
    process.stdout.write(
      'Usage: pnpm exec tsx src/scripts/contacts-channel-backfill.ts (--tenant <uuid>[,..] | --all-tenants)\n' +
        '         [--dry-run | --apply] [--batch-size 100] [--max-batches <n>] [--rescan]\n' +
        '  Without --apply nothing is written: the plan runs in read-only transactions.\n'
    )
    return
  }
  const options = parseChannelBackfillArgs(argv)
  // Query logging goes to stdout outside production; this output is one JSON document.
  const { closeDatabase, getDatabase, suppressDatabaseQueryLog } =
    await import('../config/database')
  suppressDatabaseQueryLog()
  const { runChannelBackfill } = await import('../services/contacts/channels/runner')
  try {
    const result = await runChannelBackfill(options, {
      db: getDatabase(),
      log: (line) => process.stderr.write(`${JSON.stringify(line)}\n`),
    })
    process.stdout.write(
      `${JSON.stringify(
        {
          mode: options.mode,
          rescan: options.rescan,
          batch_size: options.batchSize,
          max_batches: options.maxBatches,
          ...result,
        },
        null,
        2
      )}\n`
    )
    if (result.failed.length) process.exitCode = 1
  } finally {
    await closeDatabase()
  }
}

if (process.argv[1] && /contacts-channel-backfill\.[cm]?[tj]s$/.test(process.argv[1])) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
