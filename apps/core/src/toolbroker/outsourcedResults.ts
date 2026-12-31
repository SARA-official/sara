// A result too large for its run lies in a private file, and the run only keeps the way there. This opens several of
// them at once, through the one reader of these files: it checks tenant, owner, run, checksum and expiry.
import type { Kysely } from 'kysely'
import type { Database } from '../config/database'

/** `backing` is the way as the run stored it, `requester` the user the run belonged to. */
export type OutsourcedResult = { run: string; requester: string | null; backing: { asset_version_id?: unknown; sha256?: unknown } }

/** By run the whole result. One whose file is gone, expired or changed is missing. */
export async function readOutsourcedResults(db: Kysely<Database>, tenantId: string, outsourced: readonly OutsourcedResult[]): Promise<Map<string, { result?: unknown }>> {
  if (!outsourced.length) return new Map()
  const { AssetService } = await import('../services/AssetService')
  // In the transaction of the caller: under its rights, and without a second connection.
  const files = new AssetService(db)
  const opened = await Promise.all(outsourced.map(async ({ run, requester, backing }) => {
    if (typeof backing.asset_version_id !== 'string' || typeof backing.sha256 !== 'string') return []
    const file = await files.readInternalToolBrokerResult({ tenantId, assetVersionId: backing.asset_version_id, expectedBrokerRunId: run,
      expectedSha256: backing.sha256, expectedPrincipal: requester === null ? { kind: 'run', brokerRunId: run } : { kind: 'user', userId: requester } })
      .catch((error: unknown) => { console.warn('[outsourced result] not read', { run, error: error instanceof Error ? error.message : 'unknown' }); return null })
    return file ? [[run, JSON.parse(file.bytes.toString('utf8')) as { result?: unknown }] as const] : []
  }))
  return new Map(opened.flat())
}
