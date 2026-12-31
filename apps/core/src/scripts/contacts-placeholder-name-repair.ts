/**
 * Clears the placeholder names ("Contact", "Unknown", an e-mail address as first name) that an
 * earlier sent-mail import stored as real names. See `services/contacts/repair/placeholderNames.ts`.
 *
 *   --dry-run (default)   count what --apply would change, in a read-only transaction
 *   --apply               change it, one transaction per tenant; previous values are kept in
 *                         `metadata.name_repair`
 *   --tenant <uuid>[,..]  the tenants to process, or --all-tenants
 *
 * Output: one JSON document on stdout with contact ids and counts, never names or addresses.
 *
 * Usage (from apps/core):
 *   pnpm exec tsx src/scripts/contacts-placeholder-name-repair.ts --tenant <uuid>
 *   pnpm exec tsx src/scripts/contacts-placeholder-name-repair.ts --tenant <uuid> --apply
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KNOWN = new Set(['--dry-run', '--apply', '--tenant', '--all-tenants', '--help'])

export function parsePlaceholderRepairArgs(argv: string[]): {
  mode: 'dry_run' | 'apply'
  tenantIds: string[] | 'all'
} {
  const tenantIds: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!
    if (token.startsWith('--') && !KNOWN.has(token.split('=')[0]!))
      throw new Error(`Unknown option ${token}`)
    if (token === '--tenant') {
      const next = argv[index + 1]
      if (!next || next.startsWith('--')) throw new Error('--tenant needs a value')
      tenantIds.push(...next.split(','))
      index += 1
    } else if (token.startsWith('--tenant=')) tenantIds.push(...token.slice(9).split(','))
  }
  const apply = argv.includes('--apply')
  if (apply && argv.includes('--dry-run')) throw new Error('Choose either --dry-run or --apply')
  const ids = [...new Set(tenantIds.map((id) => id.trim().toLowerCase()).filter(Boolean))]
  if (argv.includes('--all-tenants')) {
    if (ids.length) throw new Error('Choose either --tenant or --all-tenants')
    return { mode: apply ? 'apply' : 'dry_run', tenantIds: 'all' }
  }
  if (!ids.length) throw new Error('Name at least one --tenant or --all-tenants')
  for (const id of ids) if (!UUID.test(id)) throw new Error(`Not a tenant UUID: ${id}`)
  return { mode: apply ? 'apply' : 'dry_run', tenantIds: ids }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  if (argv.includes('--help')) {
    process.stdout.write(
      'Usage: pnpm exec tsx src/scripts/contacts-placeholder-name-repair.ts (--tenant <uuid>[,..] | --all-tenants) [--dry-run | --apply]\n'
    )
    return
  }
  const options = parsePlaceholderRepairArgs(argv)
  const { closeDatabase, getDatabase, suppressDatabaseQueryLog } =
    await import('../config/database')
  suppressDatabaseQueryLog()
  const { allTenantIds, repairPlaceholderNames } =
    await import('../services/contacts/repair/placeholderNames')
  const reports = []
  try {
    const tenantIds =
      options.tenantIds === 'all' ? await allTenantIds(getDatabase()) : options.tenantIds
    for (const tenantId of tenantIds) {
      try {
        reports.push(await repairPlaceholderNames(getDatabase(), tenantId, options.mode))
      } catch (error) {
        reports.push({
          tenant_id: tenantId,
          mode: options.mode,
          error: error instanceof Error ? error.message : String(error),
        })
        process.exitCode = 1
      }
    }
    process.stdout.write(`${JSON.stringify({ mode: options.mode, tenants: reports }, null, 2)}\n`)
  } finally {
    await closeDatabase()
  }
}

if (process.argv[1] && /contacts-placeholder-name-repair\.[cm]?[tj]s$/.test(process.argv[1])) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
