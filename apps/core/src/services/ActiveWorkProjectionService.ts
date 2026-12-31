import * as agentSessionRepository from '../db/repositories/agentSession'
import { readBackgroundActions, backgroundCompletedSummary, type BackgroundAction } from './read-adapters/BackgroundWorkReadAdapter'
import { ordinaryChatThreadVisibility, proactiveSessionVisibility } from './ProactivePrivacy'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { isTestMarker } from './lagebild/semantics'

export const ACTIVE_WORK_SOURCES = [
  'chat_turn',
  'agent_session',
  'task',
  'evidence_research_run',
  'communication_rebuild_job',
  'asset_processing_jobs',
  'artifact_render_operation',
] as const

export type ActiveWorkSource = (typeof ACTIVE_WORK_SOURCES)[number]
export type ActiveWorkStatus = 'queued' | 'running' | 'waiting'

export interface ActiveWorkCursor {
  since_at: string
  source: ActiveWorkSource
  id: string
}

export interface ActiveWorkItem {
  id: string
  source: ActiveWorkSource
  status: ActiveWorkStatus
  who_label: string
  what_label: string
  href: string
  since_at: string
  cost: {
    status: 'available' | 'unknown'
    amounts: Array<{
      currency: string | null
      amount_micros: string
      quality: 'estimated' | 'provider_reported' | 'reconciled' | 'unknown'
    }>
  }
  stop: { method: 'POST'; path: string; label: string } | null
  reason: string | null
}

export interface ActiveWorkProjectionRow {
  id: string
  source: ActiveWorkSource
  status: ActiveWorkStatus
  who_label: string
  what_label: string
  href: string
  since_at: Date | string
  run_id: string | null
  stop_path: string | null
  reason: string | null
  member_label: string | null
  is_owner: boolean
}

const CURSOR_PREFIX = 'aw1.'

const FOREIGN_KIND_LABELS: Record<ActiveWorkSource, string> = {
  chat_turn: 'Chat turn',
  agent_session: 'Agent session',
  task: 'Task',
  evidence_research_run: 'Research run',
  communication_rebuild_job: 'Communication rebuild',
  asset_processing_jobs: 'Asset processing',
  artifact_render_operation: 'Artifact render',
}

const FOREIGN_HREFS: Record<ActiveWorkSource, string> = {
  chat_turn: '/chat',
  agent_session: '/tasks',
  task: '/tasks',
  evidence_research_run: '/research',
  communication_rebuild_job: '/settings/communication',
  asset_processing_jobs: '/assets',
  artifact_render_operation: '/artifacts',
}

export function encodeActiveWorkCursor(cursor: ActiveWorkCursor): string {
  return `${CURSOR_PREFIX}${Buffer.from(JSON.stringify(cursor)).toString('base64url')}`
}

export function decodeActiveWorkCursor(value?: string): ActiveWorkCursor | null {
  if (!value) return null
  try {
    if (!value.startsWith(CURSOR_PREFIX)) return null
    const parsed = JSON.parse(
      Buffer.from(value.slice(CURSOR_PREFIX.length), 'base64url').toString()
    )
    if (
      typeof parsed?.since_at !== 'string' ||
      !Number.isFinite(Date.parse(parsed.since_at)) ||
      typeof parsed?.id !== 'string' ||
      !ACTIVE_WORK_SOURCES.includes(parsed?.source)
    )
      return null
    return {
      since_at: new Date(parsed.since_at).toISOString(),
      source: parsed.source,
      id: parsed.id,
    }
  } catch {
    return null
  }
}

export interface ActiveWorkPageOptions {
  tenantId: string
  userId: string
  tenantRole: string | null
  isPlatformAdmin: boolean
  limit: number
  cursor: ActiveWorkCursor | null
}

export function resolveActiveWorkAccess(
  options: Pick<ActiveWorkPageOptions, 'tenantId' | 'userId' | 'tenantRole' | 'isPlatformAdmin'>
) {
  const tenantId = options.tenantId.trim()
  const userId = options.userId.trim()
  if (!tenantId || !userId)
    throw new Error('Active-work requires an authenticated tenant and actor')
  return {
    tenantId,
    userId,
    wideAccess: options.isPlatformAdmin || options.tenantRole === 'admin',
  }
}

type ActiveWorkCostRow = {
  run_id: string
  currency: string | null
  quality: 'estimated' | 'provider_reported' | 'reconciled' | 'unknown'
  amount_micros: string | null
}

export function aggregateActiveWorkCosts(rows: ActiveWorkCostRow[]) {
  const totals = new Map<string, bigint>()
  for (const row of rows) {
    if (!row.amount_micros || row.quality === 'unknown') continue
    const key = `${row.run_id}\0${row.currency ?? ''}\0${row.quality}`
    totals.set(key, (totals.get(key) ?? 0n) + BigInt(row.amount_micros))
  }
  const grouped = new Map<string, ActiveWorkItem['cost']['amounts']>()
  for (const [key, amount] of totals) {
    const [run_id, currency, quality] = key.split('\0')
    const list = grouped.get(run_id) ?? []
    list.push({
      currency: currency || null,
      amount_micros: amount.toString(),
      quality: quality as 'estimated' | 'provider_reported' | 'reconciled',
    })
    grouped.set(run_id, list)
  }
  return grouped
}

export function projectActiveWorkRow(
  row: ActiveWorkProjectionRow,
  amounts: ActiveWorkItem['cost']['amounts'] = []
): ActiveWorkItem {
  const foreign = !row.is_owner
  const stopLabel =
    row.source === 'task'
      ? 'Stop'
      : row.source === 'artifact_render_operation' ||
          row.source === 'evidence_research_run' ||
          row.source === 'chat_turn' ||
          row.source === 'agent_session' ||
          row.source === 'communication_rebuild_job' ||
          row.source === 'asset_processing_jobs'
        ? 'Cancel'
        : null
  return {
    id: row.id,
    source: row.source,
    status: row.status,
    who_label: foreign ? row.member_label?.trim() || 'Workspace member' : row.who_label,
    what_label: foreign ? FOREIGN_KIND_LABELS[row.source] : row.what_label,
    href: foreign ? FOREIGN_HREFS[row.source] : row.href,
    since_at: new Date(row.since_at).toISOString(),
    cost: { status: amounts.length ? 'available' : 'unknown', amounts },
    stop:
      row.stop_path && stopLabel ? { method: 'POST', path: row.stop_path, label: stopLabel } : null,
    reason: foreign ? null : row.reason,
  }
}

function cursorPredicate(cursor: ActiveWorkCursor | null) {
  if (!cursor) return sql`TRUE`
  return sql`(active.since_at < ${cursor.since_at}::timestamptz OR
    (active.since_at = ${cursor.since_at}::timestamptz AND
      (active.source > ${cursor.source} OR (active.source = ${cursor.source} AND active.id > ${cursor.id}))))`
}

export interface CompletedWorkCursor {
  since_at: string
  source: string
  id: string
}

export interface CompletedWorkItem {
  /** Present for background actions; other result sources and older responses may omit it. */
  source_detail_state?: BackgroundAction['source_detail_state']
  background_outcome?: 'executed' | 'executed_no_effect' | 'prepared'
  id: string
  source: string
  title: string
  is_test?: boolean
  result: string | null
  company_label: string | null
  kind: string
  who_label: string | null
  closed_at: string
  href: string | null
  notification_ids: string[]
  held: boolean
  partial: boolean
}

/** A receipt is shown as done only when execution/preparation is actually recorded. */
export function projectBackgroundCompletedAction(action: BackgroundAction): CompletedWorkItem | null {
  const summary = backgroundCompletedSummary(action)
  if (!summary || (action.outcome !== 'executed' && action.outcome !== 'prepared')) return null
  const id = action.ref.slice(action.ref.indexOf(':') + 1)
  const { title } = summary
  return { id, source: 'background_action', title, is_test: isTestMarker(action.object?.title), result: null,
    company_label: null, kind: action.tool === 'planner_report' ? 'planner_report' : 'result', who_label: 'SARA im Hintergrund', closed_at: action.at,
    href: summary.href, notification_ids: [], held: false, partial: false,
    background_outcome: action.outcome, source_detail_state: action.source_detail_state }
}
function completedInstant(value: string): bigint {
  const remainder = Number(value.match(/\.(\d+)(?:Z|[+-]\d\d:\d\d)$/)?.[1]?.padEnd(6,'0').slice(3,6) ?? 0)
  return BigInt(Date.parse(value)) * 1000n + BigInt(remainder)
}
export function compareCompletedWorkItems(a: CompletedWorkItem, b: CompletedWorkItem): number {
  const first = completedInstant(a.closed_at), second = completedInstant(b.closed_at)
  return first !== second ? first > second ? -1 : 1 : a.source !== b.source ? a.source < b.source ? -1 : 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export function decodeCompletedWorkCursor(value?: string): CompletedWorkCursor | null {
  if (!value?.startsWith('cw1.')) return null
  try {
    const parsed = JSON.parse(Buffer.from(value.slice(4), 'base64url').toString())
    if (
      typeof parsed.since_at !== 'string' ||
      !Number.isFinite(Date.parse(parsed.since_at)) ||
      typeof parsed.source !== 'string' ||
      !parsed.source ||
      typeof parsed.id !== 'string' ||
      !parsed.id
    )
      return null
    return {
      since_at: parsed.since_at,
      source: parsed.source,
      id: parsed.id,
    }
  } catch {
    return null
  }
}

export class ActiveWorkProjectionService {
  constructor(private readonly databaseProvider: typeof getDatabase = getDatabase) {}

  async getPage(options: ActiveWorkPageOptions) {
    const access = resolveActiveWorkAccess(options)
    const db = this.databaseProvider()
    return runWithDatabaseTenantContext(
      {
        tenantId: access.tenantId,
        userId: access.userId,
        tenantRole: options.tenantRole,
        isPlatformAdmin: options.isPlatformAdmin,
      },
      async () => {
        const rows = await agentSessionRepository.readActiveWorkDiscoveryPage(agentSessionRepository.agentSessionScope(access.tenantId, db), { userId: access.userId, wideAccess: access.wideAccess, after: cursorPredicate(options.cursor), limit: options.limit })

        const hasMore = rows.rows.length > options.limit
        const selected = rows.rows.slice(0, options.limit)
        const costs = await this.loadCosts(
          access.tenantId,
          selected.map((row) => row.run_id).filter((id): id is string => Boolean(id))
        )
        const items: ActiveWorkItem[] = selected.map((row) =>
          projectActiveWorkRow(row, costs.get(row.run_id ?? '') ?? [])
        )
        const last = items.at(-1)
        return {
          items,
          has_more: hasMore,
          next_cursor:
            hasMore && last
              ? encodeActiveWorkCursor({
                  since_at: last.since_at,
                  source: last.source,
                  id: last.id,
                })
              : null,
          generated_at: new Date().toISOString(),
        }
      }
    )
  }

  /** Completed results share active-work's authenticated scope and complete keyset paging. */
  async getCompletedPage(
    options: Omit<ActiveWorkPageOptions, 'cursor'> & { cursor: CompletedWorkCursor | null } &
      ({ source?: undefined } | { source: 'automation_run'; routineRunId?: string })
  ) {
    const access = resolveActiveWorkAccess(options)
    const db = this.databaseProvider()
    return runWithDatabaseTenantContext(
      {
        tenantId: access.tenantId,
        userId: access.userId,
        tenantRole: options.tenantRole,
        isPlatformAdmin: options.isPlatformAdmin,
      },
      async () => {
        const cursor = options.cursor
        const after = cursor
          ? sql`(completed.closed_at < ${cursor.since_at}::timestamptz OR
        (completed.closed_at = ${cursor.since_at}::timestamptz AND
          (completed.source > ${cursor.source} OR (completed.source = ${cursor.source} AND completed.id > ${cursor.id}))))`
          : sql`TRUE`
        const rows = await agentSessionRepository.readCompletedWorkDiscoveryPage(agentSessionRepository.agentSessionScope(access.tenantId, db), {
          userId: access.userId, wideAccess: access.wideAccess, after, limit: options.limit, source: options.source,
          routineRunId: options.source === 'automation_run' ? options.routineRunId : undefined,
        })
        // Both owners serve a lookahead under the SAME global order. Omitted candidates stay
        // reachable through cw1; a source's private cursor never replaces the public global one.
        const background: CompletedWorkItem[] = []
        let backgroundCursor: string | undefined, backgroundHasMore = false
        const source = 'background_action'
        const serverAfter = cursor ? { at: cursor.since_at,
          ...(cursor.source === source ? { id: cursor.id } : {}), includeTimestamp: source > cursor.source } : undefined
        // L+1 main candidates already precede every strictly older B result. Keep
        // timestamp ties inclusive and preserve the issued microseconds; cw1 remains global.
        const lookaheadAt = rows.rows[options.limit]?.closed_at_token
        const backgroundFrom = typeof lookaheadAt === 'string' && Number.isFinite(Date.parse(lookaheadAt))
          ? lookaheadAt : undefined
        // A routines-only consumer must not hydrate unrelated B action history.
        // Filter before pagination; the default Work projection keeps the same merge.
        if (!options.source) do {
          const page = await readBackgroundActions(db, { tenantId: access.tenantId, userId: access.userId,
            count: Math.min(100, options.limit + 1), cursor: backgroundCursor, completedWork: true,
            serverOrder: 'timestamp_desc_id_asc', serverAfter,
            ...(backgroundFrom ? { dateRange: { from: backgroundFrom } } : {}) })
          for (const action of page.records) {
            const item = projectBackgroundCompletedAction(action)
            if (item) background.push(item)
          }
          backgroundHasMore = page.has_more
          backgroundCursor = page.continuation.token ?? undefined
          if (backgroundHasMore && !backgroundCursor) throw new Error('BACKGROUND_COMPLETED_CONTINUATION_MISSING')
        } while (backgroundHasMore && background.length <= options.limit)
        const candidates: CompletedWorkItem[] = [...rows.rows.map(({closed_at_token, ...row}) => ({ ...row,
          is_test: row.is_test === true || isTestMarker(row.title),
          closed_at: closed_at_token ?? new Date(row.closed_at).toISOString(),
        })), ...background].sort(compareCompletedWorkItems)
        const hasMore = candidates.length > options.limit || backgroundHasMore
        const items = candidates.slice(0, options.limit)
        const last = items.at(-1)
        return {
          items,
          has_more: hasMore,
          next_cursor:
            hasMore && last
              ? 'cw1.' +
                Buffer.from(
                  JSON.stringify({ since_at: last.closed_at, source: last.source, id: last.id })
                ).toString('base64url')
              : null,
          generated_at: new Date().toISOString(),
        }
      }
    )
  }

  private async loadCosts(tenantId: string, runIds: string[]) {
    if (runIds.length === 0) return new Map<string, ActiveWorkItem['cost']['amounts']>()
    const db = this.databaseProvider()
    const result = await sql<{
      run_id: string
      currency: string | null
      quality: 'estimated' | 'provider_reported' | 'reconciled' | 'unknown'
      amount_micros: string | null
    }>`
      WITH attempt AS MATERIALIZED (
        SELECT id, run_id FROM ai_provider_attempt
        WHERE tenant_id=${tenantId} AND run_id = ANY(${runIds})
      ), projection AS (
        SELECT * FROM ai_usage_cost_projection_v1
        WHERE tenant_id=${tenantId} AND attempt_id = ANY(ARRAY(SELECT id FROM attempt))
      )
      SELECT attempt.run_id, projection.currency, projection.effective_quality AS quality,
        SUM(projection.effective_amount_micros::numeric)::text AS amount_micros
      FROM attempt
      JOIN projection ON projection.attempt_id=attempt.id
      WHERE projection.effective_amount_micros IS NOT NULL AND projection.effective_quality <> 'unknown'
      GROUP BY attempt.run_id, projection.currency, projection.effective_quality
    `.execute(db)
    return aggregateActiveWorkCosts(result.rows)
  }
}

export const activeWorkProjectionService = new ActiveWorkProjectionService()
