import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import type { PreparedWorkLedgerService } from '../services/prepared-work/PreparedWorkLedgerService'

/** Metadata housekeeping in the existing dispatcher; never claims or executes source work. */
export async function retireObsoletePreparedWork(input: {
  ledger: Partial<Pick<PreparedWorkLedgerService, 'retireObsolete' | 'listRetirementTenantIds' | 'repairMissingSkipReasons' | 'retireObsoleteSources'>>
  tenantIds: readonly string[] | null
  limit: number
  maxAgeDays: number
  sourceCutoffAt?: Date
  scanCursors?: Map<string, string>
}): Promise<{ retired: number; hasMore: boolean }> {
  if (!input.ledger.retireObsolete) return { retired: 0, hasMore: false }
  const metadataScope = input.ledger.listRetirementTenantIds
  if (metadataScope) {
    const actor = getDatabaseTenantContext()
    if (!actor?.isPlatformAdmin || actor.tenantRole !== 'platform_worker' || actor.userId)
      throw new Error('PREPARED_HOUSEKEEPING_PLATFORM_CONTEXT_REQUIRED')
  }
  // Production enumerates housekeeping metadata, independently of source execution rollout.
  // Partial injected ledgers without enumeration retain their explicitly supplied narrow scope.
  const scopes = metadataScope
    ? await runWithDatabaseTenantContext({ tenantId: null, userId: null,
        tenantRole: 'platform_worker', isPlatformAdmin: true }, () => metadataScope.call(input.ledger))
    : input.tenantIds === null ? [undefined] : [...new Set(input.tenantIds)]
  // Every metadata tenant gets a bounded share, including tenants with no source-worker slot.
  const shareLimit = Math.max(1, Math.floor(input.limit / Math.max(1, scopes.length)))
  // Source dispatch defaults to five jobs; importing 9,616 missing reasons at that
  // rate would take days. Metadata-only repair has a separate 100-row tick budget,
  // divided across tenants; hasMore keeps unfinished pages visible to the dispatcher.
  const scanCursors = input.scanCursors ?? new Map<string, string>()
  const dueReasonTenants = scopes.filter(tenantId => {
    if (!tenantId) return false
    const nextCheckAt = Number(scanCursors.get(`reason-check-after:${tenantId}`) ?? 0)
    return !Number.isFinite(nextCheckAt) || Date.now() >= nextCheckAt
  })
  const reasonLimit = Math.max(1, Math.floor(100 / Math.max(1, dueReasonTenants.length)))
  let retired = 0
  let repairedReasons = 0
  let hasMore = false
  // Separate bounded metadata page: the existing minute tick must drain the historical
  // source backlog, without claiming a source job or widening the execution allowlist.
  let sourceBudget = 1000
  const counts: Record<string, number> = {}
  const afterSourceTenant = scanCursors.get('source-retirement-after') ?? ''
  const sourceStart = Math.max(0, scopes.findIndex(tenantId => tenantId && tenantId > afterSourceTenant))
  const maintenanceScopes = [...scopes.slice(sourceStart), ...scopes.slice(0, sourceStart)]
  for (const tenantId of maintenanceScopes) {
    // A tenant whose last page reported scanHasMore holds a cursor: it has a backlog and gets the
    // full tick budget; every other tenant keeps the equal share.
    const limit = scanCursors.has(tenantId ?? '*') ? input.limit : shareLimit
    const maintain = async () => {
      if (tenantId && sourceBudget > 0 && input.ledger.retireObsoleteSources) {
        const sources = await input.ledger.retireObsoleteSources({ tenantId,
          limit: sourceBudget, maxAgeDays: input.maxAgeDays })
        sourceBudget = Math.max(0, sourceBudget - sources.retired)
        if (sources.retired) scanCursors.set('source-retirement-after', tenantId)
        retired += sources.retired
        hasMore ||= sources.hasMore || sourceBudget === 0
        for (const [table, count] of Object.entries(sources.counts))
          counts[table] = (counts[table] ?? 0) + count
      }
      const result = await input.ledger.retireObsolete!({
        tenantId, limit, maxAgeDays: input.maxAgeDays,
        sourceCutoffAt: input.sourceCutoffAt, apply: true,
        scanCursor: scanCursors.get(tenantId ?? '*'),
      })
      if (tenantId && input.ledger.repairMissingSkipReasons) {
        const reasonCheckKey = `reason-check-after:${tenantId}`
        const nextCheckAt = Number(scanCursors.get(reasonCheckKey) ?? 0)
        if (!Number.isFinite(nextCheckAt) || Date.now() >= nextCheckAt) {
          const repaired = await input.ledger.repairMissingSkipReasons({ tenantId, limit: reasonLimit })
          repairedReasons += repaired
          hasMore ||= repaired === reasonLimit
          // Historical import repair is not source execution. Once its page drains,
          // the existing heartbeat checks again in an hour; open-job retirement still
          // runs every tick. Full pages continue on the next tick without this pause.
          if (repaired < reasonLimit) scanCursors.set(reasonCheckKey, String(Date.now() + 60 * 60 * 1000))
          else scanCursors.delete(reasonCheckKey)
        }
      }
      return result
    }
    const result = metadataScope && tenantId
      ? await runWithDatabaseTenantContext({ tenantId, userId: null,
          tenantRole: 'tenant_worker', isPlatformAdmin: false }, maintain)
      : await maintain()
    if (result.nextScanCursor) scanCursors.set(tenantId ?? '*', result.nextScanCursor)
    else scanCursors.delete(tenantId ?? '*')
    retired += result.retired.length
    hasMore ||= result.scanHasMore
    for (const [reason, count] of Object.entries(result.counts))
      counts[reason] = (counts[reason] ?? 0) + count
  }
  if (retired || repairedReasons) console.info('[prepared.advance] obsolete_work_retired', {
    retired, repairedReasons, counts, countsScope: 'page', maxAgeDays: input.maxAgeDays, hasMore,
  })
  return { retired, hasMore }
}
