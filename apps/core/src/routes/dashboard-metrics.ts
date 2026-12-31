import { emailMessageContainerTenantPredicate } from '../db/repositories/emailMessage'
import { sql, type RawBuilder } from 'kysely'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { ordinaryChatThreadVisibility } from '../services/ProactivePrivacy'
import { requireAuth } from '../middleware/auth'

export const DashboardMetricsQuerySchema = z.object({
  include_global: z
    .preprocess(
      (value) => String(value ?? 'true').toLowerCase(),
      z.enum(['true', 'false']).transform((parsed) => parsed === 'true')
    )
    .optional()
    .default(true),
  include_table_metrics: z
    .preprocess(
      (value) => String(value ?? 'false').toLowerCase(),
      z.enum(['true', 'false']).transform((parsed) => parsed === 'true')
    )
    .optional()
    .default(false),
  window_days: z.coerce.number().int().min(1).max(365).optional().default(30),
})

type TableMetadataRow = {
  table_name: string
  has_tenant_id: boolean
  has_created_at: boolean
  has_updated_at: boolean
  has_select_privilege: boolean
}

type TableAggregateRow = {
  row_count: string | number | bigint | null
  latest_created_at: Date | string | null
  latest_updated_at: Date | string | null
}

type TenantPredicateBuilder = (tenantId: string) => RawBuilder<unknown>

const tenantDerivedTablePredicates: Record<string, TenantPredicateBuilder> = {
  agent_events: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.agent_runs ar
      WHERE ar.id = t.run_id AND ar.tenant_id::text = ${tenantId}
    )
  `,
  agent_model_config: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.agent a
      WHERE a.id = t.agent_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  agent_steps: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.agent_runs ar
      WHERE ar.id = t.run_id AND ar.tenant_id::text = ${tenantId}
    )
    OR EXISTS (
      SELECT 1 FROM public.agent a
      WHERE a.id = t.agent_id AND a.tenant_id::text = ${tenantId}
    )
    OR EXISTS (
      SELECT 1 FROM public.action_log al
      WHERE al.id = t.action_log_id AND al.tenant_id::text = ${tenantId}
    )
    OR EXISTS (
      SELECT 1 FROM public.hats h
      WHERE h.id = t.hat_id AND h.tenant_id::text = ${tenantId}
    )
  `,
  agent_team_membership: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.agent a
      WHERE a.id = t.agent_id AND a.tenant_id::text = ${tenantId}
    )
    OR EXISTS (
      SELECT 1 FROM public.team_config tc
      WHERE tc.id = t.team_config_id AND tc.tenant_id::text = ${tenantId}
    )
  `,
  agent_todos: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.agent a
      WHERE a.id = t.assigned_agent_id AND a.tenant_id::text = ${tenantId}
    )
    OR EXISTS (
      SELECT 1 FROM public.agent_runs ar
      WHERE ar.id = t.run_id AND ar.tenant_id::text = ${tenantId}
    )
  `,
  ai_knowledge_embedding_batch_segment: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.ai_knowledge_embedding_batch b
      WHERE b.id = t.embedding_batch_id AND b.tenant_id::text = ${tenantId}
    )
  `,
  asset_derivatives: (tenantId) => sql`
    EXISTS (
      SELECT 1
      FROM public.asset_versions av
      JOIN public.assets a ON a.id = av.asset_id
      WHERE av.id = t.asset_version_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  asset_entity_links: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.assets a
      WHERE a.id = t.asset_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  asset_folder_map: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.assets a
      WHERE a.id = t.asset_id AND a.tenant_id::text = ${tenantId}
    )
    OR EXISTS (
      SELECT 1 FROM public.asset_folders af
      WHERE af.id = t.folder_id AND af.tenant_id::text = ${tenantId}
    )
  `,
  asset_sources: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.assets a
      WHERE a.id = t.asset_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  asset_tag_map: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.assets a
      WHERE a.id = t.asset_id AND a.tenant_id::text = ${tenantId}
    )
    OR EXISTS (
      SELECT 1 FROM public.asset_tags at
      WHERE at.id = t.tag_id AND at.tenant_id::text = ${tenantId}
    )
  `,
  asset_text: (tenantId) => sql`
    EXISTS (
      SELECT 1
      FROM public.asset_versions av
      JOIN public.assets a ON a.id = av.asset_id
      WHERE av.id = t.asset_version_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  asset_versions: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.assets a
      WHERE a.id = t.asset_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  automation_action: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.automation a
      WHERE a.id = t.automation_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  automation_aggregation: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.automation a
      WHERE a.id = t.automation_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  automation_compiled: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.automation a
      WHERE a.id = t.automation_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  automation_dedup: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.automation a
      WHERE a.id = t.automation_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  automation_destination: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.automation a
      WHERE a.id = t.automation_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  automation_filter: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.automation a
      WHERE a.id = t.automation_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  automation_graph: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.automation a
      WHERE a.id = t.automation_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  automation_guard: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.automation a
      WHERE a.id = t.automation_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  automation_run_item: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.automation_run ar
      WHERE ar.id = t.automation_run_id AND ar.tenant_id::text = ${tenantId}
    )
  `,
  automation_trigger: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.automation a
      WHERE a.id = t.automation_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  calendar_attendee: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.calendar_event ce
      WHERE ce.id = t.calendar_event_id AND ce.tenant_id::text = ${tenantId}
    )
  `,
  chat_messages: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.chat_threads ct
      WHERE ct.id = t.thread_id AND ct.tenant_id::text = ${tenantId}
        AND ${ordinaryChatThreadVisibility('ct')}
    )
  `,
  company_hats: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.company c
      WHERE c.id = t.company_id AND c.tenant_id::text = ${tenantId}
    )
    OR EXISTS (
      SELECT 1 FROM public.hats h
      WHERE h.id = t.hat_id AND h.tenant_id::text = ${tenantId}
    )
  `,
  email_message_container: emailMessageContainerTenantPredicate,
  external_contact_point_link: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.external_contact ec
      WHERE ec.id = t.external_contact_id AND ec.tenant_id::text = ${tenantId}
    )
    OR EXISTS (
      SELECT 1 FROM public.contact_point cp
      WHERE cp.id = t.contact_point_id AND cp.tenant_id::text = ${tenantId}
    )
  `,
  external_container_state: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.external_container ec
      WHERE ec.id = t.external_container_id AND ec.tenant_id::text = ${tenantId}
    )
  `,
  initiative_goal_current: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.initiative_goal ig
      WHERE ig.id = t.goal_id AND ig.tenant_id::text = ${tenantId}
    )
  `,
  initiative_stakeholder: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.initiative i
      WHERE i.id = t.initiative_id AND i.tenant_id::text = ${tenantId}
    )
    OR EXISTS (
      SELECT 1 FROM public.contact p
      WHERE p.id = t.person_id AND p.tenant_id::text = ${tenantId}
    )
    OR EXISTS (
      SELECT 1 FROM public.agent a
      WHERE a.id = t.agent_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  initiative_tag: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.initiative i
      WHERE i.id = t.initiative_id AND i.tenant_id::text = ${tenantId}
    )
    OR EXISTS (
      SELECT 1 FROM public.tag tag
      WHERE tag.id = t.tag_id AND tag.tenant_id::text = ${tenantId}
    )
  `,
  integration_secret: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.integration_account ia
      WHERE ia.id = t.integration_account_id AND ia.tenant_id::text = ${tenantId}
    )
  `,
  interaction_participant: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.interaction i
      WHERE i.id = t.interaction_id AND i.tenant_id::text = ${tenantId}
    )
    OR EXISTS (
      SELECT 1 FROM public.contact p
      WHERE p.id = t.person_id AND p.tenant_id::text = ${tenantId}
    )
  `,
  sync_item: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.sync_run sr
      WHERE sr.id = t.sync_run_id AND sr.tenant_id::text = ${tenantId}
    )
  `,
  team_routing: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.team_config tc
      WHERE tc.id = t.team_config_id AND tc.tenant_id::text = ${tenantId}
    )
    OR EXISTS (
      SELECT 1 FROM public.agent a
      WHERE a.id = t.agent_id AND a.tenant_id::text = ${tenantId}
    )
  `,
  thread_participant: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.email_thread et
      WHERE et.id = t.thread_id AND et.tenant_id::text = ${tenantId}
    )
  `,
  user_preferences: (tenantId) => sql`
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.user_id = t.user_id AND up.tenant_id::text = ${tenantId}
    )
  `,
}

function getTenantPredicate(table: TableMetadataRow, tenantId: string): RawBuilder<unknown> | null {
  if (table.has_tenant_id) {
    return sql`t.tenant_id::text = ${tenantId}`
  }

  return tenantDerivedTablePredicates[table.table_name]?.(tenantId) ?? null
}

type CountBucketRow = {
  key: string
  count: string | number | bigint | null
}

type TelemetryDailyRow = {
  day: string
  metric_key: string
  metric_value: string | number | bigint | null
}

type TelemetryKeyRow = {
  metric_key: string
  metric_value: string | number | bigint | null
}

type MetricError = {
  scope: 'discovery' | 'table' | 'log' | 'database'
  target: string
  message: string
}

type AuditSummaryRow = {
  total: string | number | bigint | null
  last_24h: string | number | bigint | null
  latest_created_at: Date | string | null
}

type InteractionSessionSummaryRow = {
  total: string | number | bigint | null
  open_sessions: string | number | bigint | null
}

type InteractionEventSummaryRow = {
  total: string | number | bigint | null
  last_24h: string | number | bigint | null
  distinct_trace_count: string | number | bigint | null
  distinct_session_count: string | number | bigint | null
  latest_created_at: Date | string | null
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0
  }

  if (typeof value === 'bigint') {
    return Number(value)
  }

  if (typeof value === 'string') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }

  return 0
}

function toIsoTimestamp(value: unknown): string | null {
  if (!value) {
    return null
  }

  if (value instanceof Date) {
    return value.toISOString()
  }

  const parsed = new Date(String(value))
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0

  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex
      nextIndex += 1
      results[index] = await mapper(items[index], index)
    }
  }

  const workerCount = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results
}

function toCountMap(rows: CountBucketRow[]): Array<{ key: string; count: number }> {
  return rows.map((row) => ({
    key: row.key,
    count: toNumber(row.count),
  }))
}

export async function dashboardMetricsRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/dashboard/metrics',
    {
      preHandler: [requireAuth],
    },
    async (request, reply) => {
      const tenantId = request.tenantId
      if (!tenantId) {
        return reply.status(401).send({
          error: 'Unauthorized - missing tenant context',
        })
      }

      const query = DashboardMetricsQuerySchema.parse(request.query)
      const db = getDatabase()
      const metricErrors: MetricError[] = []

      const runSafe = async <T>(
        scope: MetricError['scope'],
        target: string,
        fallback: T,
        task: () => Promise<T>
      ): Promise<T> => {
        try {
          return await task()
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          metricErrors.push({ scope, target, message })
          request.log.error({ error, scope, target }, 'Dashboard metric query failed')
          return fallback
        }
      }

      const tableMetadata = await runSafe<TableMetadataRow[]>(
        'discovery',
        'table_metadata',
        [],
        async () => {
          const result = await sql<TableMetadataRow>`
            SELECT
              c.relname AS table_name,
              EXISTS (
                SELECT 1
                FROM pg_attribute a
                WHERE a.attrelid = c.oid
                  AND a.attname = 'tenant_id'
                  AND a.attnum > 0
                  AND NOT a.attisdropped
              ) AS has_tenant_id,
              EXISTS (
                SELECT 1
                FROM pg_attribute a
                WHERE a.attrelid = c.oid
                  AND a.attname = 'created_at'
                  AND a.attnum > 0
                  AND NOT a.attisdropped
              ) AS has_created_at,
              EXISTS (
                SELECT 1
                FROM pg_attribute a
                WHERE a.attrelid = c.oid
                  AND a.attname = 'updated_at'
                  AND a.attnum > 0
                  AND NOT a.attisdropped
              ) AS has_updated_at,
              has_table_privilege(c.oid, 'SELECT') AS has_select_privilege
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public'
              AND c.relkind IN ('r', 'p')
              AND c.relispartition = false
            ORDER BY c.relname ASC
          `.execute(db)

          return result.rows
        }
      )

      const tableMetrics = query.include_table_metrics
        ? await mapWithConcurrency(tableMetadata, 4, async (table) => {
            if (!table.has_select_privilege) {
              return null
            }

            const tenantPredicate = getTenantPredicate(table, tenantId)

            if (!query.include_global && !tenantPredicate) {
              return null
            }

            return runSafe<{
              table_name: string
              scope: 'tenant' | 'global'
              row_count: number
              latest_created_at: string | null
              latest_updated_at: string | null
            } | null>('table', table.table_name, null, async () => {
              const aggregateResult = await sql<TableAggregateRow>`
              SELECT
                COUNT(*)::bigint AS row_count,
                ${table.has_created_at ? sql`MAX(t.created_at)` : sql`NULL::timestamptz`} AS latest_created_at,
                ${table.has_updated_at ? sql`MAX(t.updated_at)` : sql`NULL::timestamptz`} AS latest_updated_at
              FROM ${sql.id('public', table.table_name)} AS t
              ${tenantPredicate ? sql`WHERE ${tenantPredicate}` : sql``}
            `.execute(db)

              const aggregate = aggregateResult.rows[0]
              return {
                table_name: table.table_name,
                scope: tenantPredicate ? 'tenant' : 'global',
                row_count: toNumber(aggregate?.row_count ?? 0),
                latest_created_at: toIsoTimestamp(aggregate?.latest_created_at ?? null),
                latest_updated_at: toIsoTimestamp(aggregate?.latest_updated_at ?? null),
              }
            })
          })
        : []

      const filteredTableMetrics = tableMetrics
        .filter((row): row is NonNullable<typeof row> => row !== null)
        .sort((a, b) => b.row_count - a.row_count || a.table_name.localeCompare(b.table_name))

      const tableNameSet = new Set(tableMetadata.map((table) => table.table_name))
      const hasAuditActivity = tableNameSet.has('audit_activity')
      const hasAuditRevisions = tableNameSet.has('audit_revisions')
      const hasInteractionSession = tableNameSet.has('interaction_session')
      const hasInteractionEvent = tableNameSet.has('interaction_event')
      const hasInteractionDebug = tableNameSet.has('interaction_debug')
      const hasTelemetryDaily = tableNameSet.has('telemetry_daily')

      const auditActivitySummary = hasAuditActivity
        ? await runSafe<AuditSummaryRow | null>('log', 'audit_activity_summary', null, async () => {
            const result = await sql<AuditSummaryRow>`
              SELECT
                COUNT(*)::bigint AS total,
                COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours')::bigint AS last_24h,
                MAX(created_at) AS latest_created_at
              FROM audit_activity
              WHERE tenant_id::text = ${tenantId}
            `.execute(db)
            return result.rows[0] ?? null
          })
        : null

      const auditActivityByAction = hasAuditActivity
        ? await runSafe<CountBucketRow[]>('log', 'audit_activity_by_action', [], async () => {
            const result = await sql<CountBucketRow>`
              SELECT action AS key, COUNT(*)::bigint AS count
              FROM audit_activity
              WHERE tenant_id::text = ${tenantId}
              GROUP BY action
              ORDER BY COUNT(*) DESC
            `.execute(db)
            return result.rows
          })
        : []

      const auditActivityByStatus = hasAuditActivity
        ? await runSafe<CountBucketRow[]>('log', 'audit_activity_by_status', [], async () => {
            const result = await sql<CountBucketRow>`
              SELECT status AS key, COUNT(*)::bigint AS count
              FROM audit_activity
              WHERE tenant_id::text = ${tenantId}
              GROUP BY status
              ORDER BY COUNT(*) DESC
            `.execute(db)
            return result.rows
          })
        : []

      const auditRevisionSummary = hasAuditRevisions
        ? await runSafe<AuditSummaryRow | null>(
            'log',
            'audit_revisions_summary',
            null,
            async () => {
              const result = await sql<AuditSummaryRow>`
              SELECT
                COUNT(*)::bigint AS total,
                COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours')::bigint AS last_24h,
                MAX(created_at) AS latest_created_at
              FROM audit_revisions
              WHERE tenant_id::text = ${tenantId}
            `.execute(db)
              return result.rows[0] ?? null
            }
          )
        : null

      const auditRevisionByOp = hasAuditRevisions
        ? await runSafe<CountBucketRow[]>('log', 'audit_revisions_by_op', [], async () => {
            const result = await sql<CountBucketRow>`
              SELECT op AS key, COUNT(*)::bigint AS count
              FROM audit_revisions
              WHERE tenant_id::text = ${tenantId}
              GROUP BY op
              ORDER BY COUNT(*) DESC
            `.execute(db)
            return result.rows
          })
        : []

      const interactionSessionSummary = hasInteractionSession
        ? await runSafe<InteractionSessionSummaryRow | null>(
            'log',
            'interaction_session_summary',
            null,
            async () => {
              const result = await sql<InteractionSessionSummaryRow>`
                SELECT
                  COUNT(*)::bigint AS total,
                  COUNT(*) FILTER (WHERE ended_at IS NULL)::bigint AS open_sessions
                FROM interaction_session
                WHERE tenant_id::text = ${tenantId}
              `.execute(db)
              return result.rows[0] ?? null
            }
          )
        : null

      const interactionEventSummary = hasInteractionEvent
        ? await runSafe<InteractionEventSummaryRow | null>(
            'log',
            'interaction_event_summary',
            null,
            async () => {
              const result = await sql<InteractionEventSummaryRow>`
                SELECT
                  COUNT(*)::bigint AS total,
                  COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours')::bigint AS last_24h,
                  COUNT(DISTINCT trace_id)::bigint AS distinct_trace_count,
                  COUNT(DISTINCT session_id)::bigint AS distinct_session_count,
                  MAX(created_at) AS latest_created_at
                FROM interaction_event
                WHERE tenant_id::text = ${tenantId}
              `.execute(db)
              return result.rows[0] ?? null
            }
          )
        : null

      const interactionEventByType = hasInteractionEvent
        ? await runSafe<CountBucketRow[]>('log', 'interaction_event_by_type', [], async () => {
            const result = await sql<CountBucketRow>`
              SELECT event_type AS key, COUNT(*)::bigint AS count
              FROM interaction_event
              WHERE tenant_id::text = ${tenantId}
              GROUP BY event_type
              ORDER BY COUNT(*) DESC
            `.execute(db)
            return result.rows
          })
        : []

      const interactionEventByActor = hasInteractionEvent
        ? await runSafe<CountBucketRow[]>('log', 'interaction_event_by_actor', [], async () => {
            const result = await sql<CountBucketRow>`
              SELECT actor_type AS key, COUNT(*)::bigint AS count
              FROM interaction_event
              WHERE tenant_id::text = ${tenantId}
              GROUP BY actor_type
              ORDER BY COUNT(*) DESC
            `.execute(db)
            return result.rows
          })
        : []

      const interactionDebugSummary = hasInteractionDebug
        ? await runSafe<AuditSummaryRow | null>(
            'log',
            'interaction_debug_summary',
            null,
            async () => {
              const result = await sql<AuditSummaryRow>`
              SELECT
                COUNT(*)::bigint AS total,
                COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours')::bigint AS last_24h,
                MAX(created_at) AS latest_created_at
              FROM interaction_debug
              WHERE tenant_id::text = ${tenantId}
            `.execute(db)
              return result.rows[0] ?? null
            }
          )
        : null

      const interactionDebugByType = hasInteractionDebug
        ? await runSafe<CountBucketRow[]>('log', 'interaction_debug_by_type', [], async () => {
            const result = await sql<CountBucketRow>`
              SELECT debug_type AS key, COUNT(*)::bigint AS count
              FROM interaction_debug
              WHERE tenant_id::text = ${tenantId}
              GROUP BY debug_type
              ORDER BY COUNT(*) DESC
            `.execute(db)
            return result.rows
          })
        : []

      const telemetryDailyRows = hasTelemetryDaily
        ? await runSafe<TelemetryDailyRow[]>('log', 'telemetry_daily_rows', [], async () => {
            const result = await sql<TelemetryDailyRow>`
              SELECT
                day::text AS day,
                metric_key,
                SUM(metric_value)::numeric AS metric_value
              FROM telemetry_daily
              WHERE tenant_id::text = ${tenantId}
                AND day >= (CURRENT_DATE - ${query.window_days}::integer)
              GROUP BY day, metric_key
              ORDER BY day DESC, metric_key ASC
            `.execute(db)
            return result.rows
          })
        : []

      const telemetryByKeyRows = hasTelemetryDaily
        ? await runSafe<TelemetryKeyRow[]>('log', 'telemetry_daily_by_key', [], async () => {
            const result = await sql<TelemetryKeyRow>`
              SELECT
                metric_key,
                SUM(metric_value)::numeric AS metric_value
              FROM telemetry_daily
              WHERE tenant_id::text = ${tenantId}
                AND day >= (CURRENT_DATE - ${query.window_days}::integer)
              GROUP BY metric_key
              ORDER BY metric_key ASC
            `.execute(db)
            return result.rows
          })
        : []

      const databaseSizeRow = await runSafe<{ size_bytes: string | number | bigint | null }>(
        'database',
        'pg_database_size',
        { size_bytes: 0 },
        async () => {
          const result = await sql<{ size_bytes: string | number | bigint | null }>`
            SELECT pg_database_size(current_database())::bigint AS size_bytes
          `.execute(db)
          return result.rows[0] ?? { size_bytes: 0 }
        }
      )

      const tenantScopedTables = filteredTableMetrics.filter(
        (table) => table.scope === 'tenant'
      ).length
      const globalTables = filteredTableMetrics.filter((table) => table.scope === 'global').length
      const totalRows = filteredTableMetrics.reduce((sum, table) => sum + table.row_count, 0)

      return reply.send({
        generated_at: new Date().toISOString(),
        tenant_id: tenantId,
        query: {
          include_global: query.include_global,
          include_table_metrics: query.include_table_metrics,
          window_days: query.window_days,
        },
        database: {
          table_metrics_collected: query.include_table_metrics,
          size_bytes: toNumber(databaseSizeRow.size_bytes ?? 0),
          discovered_tables: tableMetadata.length,
          included_tables: filteredTableMetrics.length,
          tenant_scoped_tables: tenantScopedTables,
          global_tables: globalTables,
          total_rows: totalRows,
        },
        table_metrics: filteredTableMetrics,
        logs: {
          audit_activity: {
            available: hasAuditActivity,
            total: toNumber(auditActivitySummary?.total ?? 0),
            last_24h: toNumber(auditActivitySummary?.last_24h ?? 0),
            latest_created_at: toIsoTimestamp(auditActivitySummary?.latest_created_at ?? null),
            by_action: toCountMap(auditActivityByAction),
            by_status: toCountMap(auditActivityByStatus),
          },
          audit_revisions: {
            available: hasAuditRevisions,
            total: toNumber(auditRevisionSummary?.total ?? 0),
            last_24h: toNumber(auditRevisionSummary?.last_24h ?? 0),
            latest_created_at: toIsoTimestamp(auditRevisionSummary?.latest_created_at ?? null),
            by_op: toCountMap(auditRevisionByOp),
          },
          interaction_session: {
            available: hasInteractionSession,
            total: toNumber(interactionSessionSummary?.total ?? 0),
            open_sessions: toNumber(interactionSessionSummary?.open_sessions ?? 0),
          },
          interaction_event: {
            available: hasInteractionEvent,
            total: toNumber(interactionEventSummary?.total ?? 0),
            last_24h: toNumber(interactionEventSummary?.last_24h ?? 0),
            distinct_trace_count: toNumber(interactionEventSummary?.distinct_trace_count ?? 0),
            distinct_session_count: toNumber(interactionEventSummary?.distinct_session_count ?? 0),
            latest_created_at: toIsoTimestamp(interactionEventSummary?.latest_created_at ?? null),
            by_event_type: toCountMap(interactionEventByType),
            by_actor_type: toCountMap(interactionEventByActor),
          },
          interaction_debug: {
            available: hasInteractionDebug,
            total: toNumber(interactionDebugSummary?.total ?? 0),
            last_24h: toNumber(interactionDebugSummary?.last_24h ?? 0),
            latest_created_at: toIsoTimestamp(interactionDebugSummary?.latest_created_at ?? null),
            by_debug_type: toCountMap(interactionDebugByType),
          },
          telemetry_daily: {
            available: hasTelemetryDaily,
            window_days: query.window_days,
            rows: telemetryDailyRows.map((row) => ({
              day: row.day,
              metric_key: row.metric_key,
              metric_value: toNumber(row.metric_value),
            })),
            totals_by_metric_key: telemetryByKeyRows.map((row) => ({
              metric_key: row.metric_key,
              metric_value: toNumber(row.metric_value),
            })),
          },
        },
        errors: metricErrors,
      })
    }
  )
}
