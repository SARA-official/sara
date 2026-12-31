import { resolve } from 'node:path'

import type {
  ChatAtomicUnitSourceDiscoveryAdapter,
  ChatDiscoveryCandidate,
} from '../services/atomic-units/ChatAtomicUnitSourceDiscoveryAdapter'

const DEFAULT_LIMIT = 500
const MAX_LIMIT = 5_000
const PAGE_SIZE = 100

type BacklogAdapter = Pick<
  ChatAtomicUnitSourceDiscoveryAdapter,
  'historyBoundary' | 'readCandidates' | 'dispatch'
>

/**
 * The existing operator entry point uses the same selector and admission owner as automatic Chat
 * discovery. No Atomic Unit or derivation must exist before its source can be re-admitted.
 * Manual selection retains its existing absence of an age predicate. Automatic discovery uses
 * processing state under the active rollout and deployment cutoff. Neither report certifies complete source ingestion.
 * Report mode does not dispatch. Live invocation still requires action-time operator authorization.
 */
export async function reenqueueChatSources(input: {
  tenantId: string
  live: boolean
  limit: number
  adapter: BacklogAdapter
  now?: Date
}) {
  const limit = boundedLimit(String(input.limit))
  const now = input.now ?? new Date()
  // Explicit server-owned caller scope: the historical operator entry has never imposed an age
  // predicate. Removing its unit prerequisite is an authorized repair, not an automatic rollout.
  const scanFloorAt = null
  const counts = { candidates: 0, queued: 0, already_queued: 0, skipped: 0, failed: 0 }
  const reasons: Record<string, number> = {}
  const threadIds = new Set<string>()
  let cursor: ChatDiscoveryCandidate | null = null
  let hasMore: boolean | null = null
  let firstUnprocessedSourceId: string | null = null
  let pagesRead = 0
  let stoppedBecause:
    | 'selection_drained'
    | 'invocation_limit'
    | 'admission_failed'
    | 'selection_failed' = 'selection_drained'

  while (counts.candidates < limit) {
    const capacity = Math.min(PAGE_SIZE, limit - counts.candidates)
    let page: readonly ChatDiscoveryCandidate[]
    try {
      page = await input.adapter.readCandidates({
        tenantId: input.tenantId,
        scanFloorAt,
        cursorAt: cursor?.cursorAt ?? null,
        cursorSourceId: cursor?.sourceId ?? null,
        limit: capacity + 1,
      })
      pagesRead += 1
    } catch {
      // No raw database errors/source text in the report. An unanswered read is not an empty page.
      reasons.SOURCE_SELECTION_FAILED = 1
      stoppedBecause = 'selection_failed'
      hasMore = null
      break
    }
    const selected = page.slice(0, capacity)
    hasMore = page.length > capacity
    firstUnprocessedSourceId = page[capacity]?.sourceId ?? null
    for (const candidate of selected) {
      counts.candidates += 1
      threadIds.add(candidate.row.thread_id)
      if (input.live) {
        let result: Awaited<ReturnType<BacklogAdapter['dispatch']>>
        try {
          result = await input.adapter.dispatch(candidate)
        } catch {
          result = { status: 'failed', idempotent: false, reason: 'SOURCE_ADMISSION_FAILED' }
        }
        if (result.status === 'queued') {
          if (result.idempotent) counts.already_queued += 1
          else counts.queued += 1
        } else {
          const reason = result.reason ?? 'SOURCE_ADMISSION_UNRESOLVED'
          reasons[reason] = (reasons[reason] ?? 0) + 1
          if (result.status === 'failed') {
            counts.failed += 1
            stoppedBecause = 'admission_failed'
            hasMore = true
            firstUnprocessedSourceId = candidate.sourceId
            break
          }
          counts.skipped += 1
        }
      }
      // Local ordering only: this is not an externally resumable source-population snapshot.
      cursor = candidate
    }
    if (stoppedBecause === 'admission_failed' || !hasMore) break
    if (counts.candidates === limit) stoppedBecause = 'invocation_limit'
  }

  return {
    counts,
    reasons,
    threads: threadIds.size,
    selection_boundary: {
      kind: 'no_age_predicate' as const,
      source: 'atomic-units-reenqueue-chat-sources.existing_no_age_filter',
      basis_status: 'existing_behavior' as const,
    },
    automatic_backfill_boundary: input.adapter.historyBoundary,
    selection: {
      scan_floor_at: scanFloorAt,
      started_at: now.toISOString(),
      pages_read: pagesRead,
      has_more: hasMore,
      first_unprocessed_source_id: firstUnprocessedSourceId,
      remaining_source_count: hasMore === false ? 0 : null,
      stopped_because: stoppedBecause,
      snapshot_consistency: 'not_certified' as const,
      // Even a drained eligible selection is neither all history nor completed source ingestion.
      full_history_complete: false,
      ingestion_complete: false,
      continuation:
        hasMore === false
          ? null
          : 'Re-enumerate through this canonical entry point; current-generation jobs are idempotent. This is a fresh selection, not a snapshot resume.',
      limitation:
        'This manual entry retains its existing no-age selection; automatic discovery uses processing state under the active rollout and deployment cutoff. Concurrent source changes are checked by canonical admission but multi-page population consistency is not certified; snapshot metadata is pending.',
    },
  }
}

function option(args: readonly string[], name: string): string | null {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1]?.trim() || null : null
}

function isUuid(value: string | null): value is string {
  return (
    value !== null && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)
  )
}

function boundedLimit(value: string | null): number {
  const parsed = Number.parseInt(value ?? '', 10)
  if (!Number.isFinite(parsed)) return DEFAULT_LIMIT
  return Math.min(Math.max(parsed, 1), MAX_LIMIT)
}

export async function main(args: readonly string[] = process.argv.slice(2)): Promise<void> {
  if (args.includes('--help')) {
    process.stdout.write(
      'Usage: pnpm exec tsx src/scripts/atomic-units-reenqueue-chat-sources.ts --tenant UUID [--live] [--limit N]\n' +
        'Without --live this only reports the eligible selection. This manual entry retains its existing no-age selection. Automatic discovery uses processing state under the active rollout and deployment cutoff; neither report certifies complete ingestion.\n'
    )
    return
  }
  const tenantId = option(args, '--tenant')
  const live = args.includes('--live')
  const limit = boundedLimit(option(args, '--limit'))
  if (!isUuid(tenantId)) throw new Error('--tenant must be a tenant UUID.')

  // Importing this module is inert: credentials/database setup belongs only to explicit CLI use.
  const { default: dotenv } = await import('dotenv')
  dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
  dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })
  const [
    { closeDatabase, getDatabase },
    { runWithDatabaseTenantContext },
    { ChatAtomicUnitSourceDiscoveryAdapter },
    contract,
  ] = await Promise.all([
    import('../config/database'),
    import('../services/DatabaseTenantContext'),
    import('../services/atomic-units/ChatAtomicUnitSourceDiscoveryAdapter'),
    import('../services/chat/ChatAtomicUnitMaterializationContract'),
  ])
  try {
    const report = await runWithDatabaseTenantContext(
      { tenantId, userId: null, tenantRole: 'admin', isPlatformAdmin: true },
      () =>
        reenqueueChatSources({
          tenantId,
          live,
          limit,
          adapter: new ChatAtomicUnitSourceDiscoveryAdapter(getDatabase()),
        })
    )
    process.stdout.write(
      `${JSON.stringify(
        {
          schema: 'sara.chat-atomic-unit-reenqueue.v2',
          tenant_id: tenantId,
          live,
          limit,
          processing_revision: contract.CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
          profile_id: contract.CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
          ...report,
        },
        null,
        2
      )}\n`
    )
    if (report.counts.failed > 0 || report.selection.stopped_because === 'selection_failed') {
      process.exitCode = 1
    }
  } finally {
    await closeDatabase()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : 'Chat source re-enqueue failed.'}\n`
    )
    process.exitCode = 1
  })
}
