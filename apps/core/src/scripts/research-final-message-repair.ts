/**
 * One scoped product repair, executed by the Demo operator after publishing the canonical fix.
 * Default: read-only inspection. --apply updates only the proven missing Research back-links.
 *
 * pnpm -C apps/core exec tsx src/scripts/research-final-message-repair.ts \
 *   --tenant <uuid> --created-before <UTC ISO timestamp> [--apply]
 *
 * Repeating the same cohort is safe; existing links, Chat messages and research work are untouched.
 */
export interface ResearchLinkRepairOptions {
  tenantId: string
  createdBefore: Date
  apply: boolean
}

export function parseResearchLinkRepairArgs(args: string[], now = Date.now()): ResearchLinkRepairOptions {
  const values = new Map<string, string>()
  let apply = false
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!
    if (key === '--apply' && !apply) { apply = true; continue }
    if (!['--tenant', '--created-before'].includes(key) || values.has(key) || !args[i + 1] || args[i + 1]!.startsWith('--')) {
      throw new Error('Use --tenant <uuid> --created-before <UTC timestamp> [--apply], without duplicate or unknown arguments.')
    }
    values.set(key, args[++i]!)
  }
  const tenantId = values.get('--tenant') ?? ''
  const timestamp = values.get('--created-before') ?? ''
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId)) {
    throw new Error('An explicit tenant UUID is required.')
  }
  const createdBefore = new Date(timestamp)
  const canonicalTimestamp = timestamp.includes('.') ? timestamp : timestamp.replace('Z', '.000Z')
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(timestamp) ||
      !Number.isFinite(createdBefore.getTime()) || createdBefore.getTime() > now ||
      createdBefore.toISOString() !== canonicalTimestamp) {
    throw new Error('An explicit, valid UTC cohort timestamp at or before now is required.')
  }
  return { tenantId: tenantId.toLowerCase(), createdBefore, apply }
}

export function assertResearchLinkRepairDemoTarget(runtime: string, databaseUrl: string): void {
  let url: URL
  try { url = new URL(databaseUrl) } catch { throw new Error('Demo database identity is required.') }
  if (runtime !== 'demo' || !['postgres:', 'postgresql:'].includes(url.protocol) ||
      url.hostname !== '127.0.0.1' || url.port !== '55322' || url.pathname !== '/postgres') {
    throw new Error('Research link repair is restricted to the governed Demo database.')
  }
}

async function main(): Promise<void> {
  const options = parseResearchLinkRepairArgs(process.argv.slice(2))
  // Capture deployment identity before dotenv; a local env file is never runtime authority.
  const { getCapturedRuntimeEnvironment } = await import('../config/runtimeEnvironment')
  const runtime = getCapturedRuntimeEnvironment()
  const { env } = await import('../config/env')
  assertResearchLinkRepairDemoTarget(runtime, env.DATABASE_URL)
  const { getDatabase, closeDatabase } = await import('../config/database')
  const { runWithDatabaseTenantContext } = await import('../services/DatabaseTenantContext')
  const { WorkPlannerChatHandoffService } = await import('../workplanner/WorkPlannerChatHandoffService')
  try {
    const result = await runWithDatabaseTenantContext({
      tenantId: options.tenantId, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true,
    }, async () => {
      if (options.apply) {
        const service = new WorkPlannerChatHandoffService(getDatabase())
        const repaired = await service.repairMissingFinalMessageLinks(options)
        const observedAfter = await service.repairMissingFinalMessageLinks({ ...options, apply: false })
        return { ...repaired, after: observedAfter.before,
          eligible_before: repaired.before - repaired.ambiguous,
          eligible_remaining: observedAfter.before - observedAfter.ambiguous }
      }
      return getDatabase().transaction().setAccessMode('read only').execute(transaction =>
        new WorkPlannerChatHandoffService(transaction).repairMissingFinalMessageLinks(options))
    })
    process.stdout.write(`${JSON.stringify({
      event: 'research_final_message_link_repair', mode: options.apply ? 'apply' : 'read_only',
      tenant_id: options.tenantId, created_before: options.createdBefore.toISOString(), ...result,
    })}\n`)
  } finally {
    await closeDatabase()
  }
}

if (process.argv[1] && /research-final-message-repair\.[cm]?[tj]s$/.test(process.argv[1])) {
  main().catch((error: unknown) => {
    // Driver errors may contain SQL/credentials. Operator receives the counts only on success.
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
    process.stderr.write(`${JSON.stringify({ event: 'research_final_message_link_repair_failed',
      error_type: error instanceof Error ? error.name : 'unknown',
      code: /^[A-Z0-9_]{3,80}$/.test(code) ? code : null,
      locations: error instanceof Error
        ? (error.stack?.match(/\/[A-Za-z0-9_./-]+\.[cm]?[jt]s:\d+:\d+/g) ?? []).slice(0, 3)
        : [],
    })}\n`)
    process.exitCode = 1
  })
}
