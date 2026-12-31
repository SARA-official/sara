import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../../../config/database'
import { runWithDatabaseTenantContext } from '../../../DatabaseTenantContext'
import { ContactWaitingService } from '../../attention/ContactWaitingService'
import { ContactCommunicationMetricsService } from '../metrics/communicationMetrics'
import { normalizeCommunicationQuery, scopedMessagePredicate } from '../query/communicationQuery'
import {
  ContactScopeError,
  resolveAuthorizedContactScope,
  type AuthorizedContactScope,
} from '../scope/AuthorizedContactScope'
import { PreparedWorkLedgerService } from '../../../prepared-work/PreparedWorkLedgerService'
import { CONTACT_OVERVIEW_REFRESH_VERSION } from '../../../prepared-work/PreparedContactOverviewRefresh'
import {
  DueContactTaskSource,
  W02ContactAttentionReader,
  type ContactAttentionItem,
} from './attention-reader'
import type { ContactOverviewPhaseTimings, OverviewSource } from './types'

export type ContactOverviewProjectionState = 'pending' | 'ready' | 'rebuilding' | 'failed'
type TrafficRead = Awaited<ReturnType<ContactCommunicationMetricsService['read']>>
export type OverviewTrafficSource = OverviewSource<TrafficRead['metrics']> & {
  mailCoverage?: AuthorizedContactScope['mailCoverage']
}

interface ProjectionRow {
  id: string
  tenant_id: string
  principal_id: string
  contact_id: string
  revision: string | number
  scheduled_revision: string | number
  requested_at: Date
  generated_at: Date | null
  next_refresh_at: Date | null
  state: ContactOverviewProjectionState
  scope_json: AuthorizedContactScope | null
  attention_json: OverviewSource<readonly ContactAttentionItem[]> | null
  traffic_json: OverviewTrafficSource | null
}

export interface ContactOverviewProjectionSnapshot {
  state: ContactOverviewProjectionState
  asOf: string | null
  scope: AuthorizedContactScope | null
  attention: OverviewSource<readonly ContactAttentionItem[]> | null
  traffic: OverviewTrafficSource | null
}

/** One principal-scoped stored result; reads never assess mail, freshness or source revisions. */
export class ContactOverviewProjectionService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async read(
    input: {
      tenantId: string
      principalId: string
      contactId: string
    },
    timings?: ContactOverviewPhaseTimings
  ): Promise<ContactOverviewProjectionSnapshot> {
    // Anchor the lookup on the authorized contact: no contact row remains not_found, while
    // a missing or RLS-hidden projection remains a cold miss. Projection predicates belong in
    // ON so they cannot discard the contact. This read still precedes supplementary/wiki reads.
    const lookupStartedAt = performance.now()
    const row = (
      await sql<
        Pick<
          ProjectionRow,
          'state' | 'generated_at' | 'scope_json' | 'attention_json' | 'traffic_json'
        > & {
          authorized_contact_id: string
          projection_id: string | null
        }
      >`SELECT c.id AS authorized_contact_id, p.id AS projection_id,
          p.state, p.generated_at, p.scope_json, p.attention_json, p.traffic_json
        FROM public.contact c
        LEFT JOIN public.contact_overview_projection p
          ON p.tenant_id = c.tenant_id AND p.contact_id = c.id
          AND p.principal_id = ${input.principalId}::uuid
        WHERE c.tenant_id = ${input.tenantId}::uuid AND c.id = ${input.contactId}::uuid
          AND c.deleted_at IS NULL`
        .execute(this.db)
        .finally(() => {
          if (timings) timings.contact_projection_ms = performance.now() - lookupStartedAt
        })
    ).rows[0]
    if (!row) throw new ContactScopeError('not_found')
    if (!row.projection_id) {
      // A payload-free durable request is the cold-miss outbox. The existing prepared heartbeat
      // consumes it; nothing is computed, revalidated, or awaited on this request path.
      const enqueueStartedAt = performance.now()
      await sql`INSERT INTO public.contact_overview_projection(tenant_id,principal_id,contact_id)
        VALUES(${input.tenantId}::uuid,${input.principalId}::uuid,${input.contactId}::uuid)
        ON CONFLICT(tenant_id,principal_id,contact_id) DO NOTHING`
        .execute(this.db)
        .finally(() => {
          if (timings) timings.cold_enqueue_ms = performance.now() - enqueueStartedAt
        })
      return { state: 'pending', asOf: null, scope: null, attention: null, traffic: null }
    }
    return {
      state: row.state,
      asOf: row.generated_at?.toISOString() ?? null,
      scope: row.scope_json,
      attention: row.attention_json,
      traffic: row.traffic_json,
    }
  }

  /** Called by prepared.advance discovery, under its existing tenant and arrival fences. */
  async schedulePending(input: {
    tenantIds?: readonly string[]
    limit: number
    sourceCutoffAt?: Date
  }): Promise<number> {
    if (input.tenantIds?.length === 0) return 0
    const tenantFilter = input.tenantIds
      ? sql`AND tenant_id IN (${sql.join(input.tenantIds.map((id) => sql`${id}::uuid`))})`
      : sql``
    const cutoff = input.sourceCutoffAt ? sql`AND requested_at > ${input.sourceCutoffAt}` : sql``
    const rows = (
      await sql<ProjectionRow>`SELECT * FROM public.contact_overview_projection
      WHERE ((state IN ('pending','rebuilding') AND scheduled_revision < revision)
        OR (state='ready' AND next_refresh_at <= now())) ${tenantFilter} ${cutoff}
      ORDER BY requested_at,id LIMIT ${Math.max(1, input.limit)}`.execute(this.db)
    ).rows
    let scheduled = 0
    for (const original of rows) {
      const row =
        original.state === 'ready'
          ? (
              await sql<ProjectionRow>`UPDATE public.contact_overview_projection
            SET state='rebuilding',revision=revision+1,requested_at=now(),updated_at=now()
            WHERE tenant_id=${original.tenant_id}::uuid AND id=${original.id}::uuid
              AND state='ready' AND revision=${original.revision}::bigint RETURNING *`.execute(
                this.db
              )
            ).rows[0]
          : original
      if (!row) continue
      const revision = String(row.revision)
      const sourceHash = createHash('sha256').update(`${row.id}:${revision}`).digest('hex')
      await new PreparedWorkLedgerService(this.db).ensure({
        tenantId: row.tenant_id,
        lane: 'prepared.refresh',
        requirementKey: null,
        sourceJobTable: 'contact_overview_projection',
        sourceJobId: row.id,
        sourceHash,
        jobVersion: CONTACT_OVERVIEW_REFRESH_VERSION,
        idempotencyKey: `contact-overview:${row.id}:${revision}`,
        priorityClass: 'p2',
        maxAttempts: 3,
        metrics: { projection_id: row.id, revision },
      })
      await sql`UPDATE public.contact_overview_projection SET scheduled_revision=${revision}::bigint
        WHERE tenant_id=${row.tenant_id}::uuid AND id=${row.id}::uuid
          AND revision=${revision}::bigint`.execute(this.db)
      scheduled++
    }
    return scheduled
  }

  async executeClaimed(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
  }) {
    const ledger = new PreparedWorkLedgerService(this.db)
    const job = await this.db
      .selectFrom('prepared_job')
      .select(['lane', 'job_version', 'source_job_table', 'source_job_id', 'metrics_json'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.preparedJobId)
      .where('status', '=', 'running')
      .where('lease_owner', '=', input.workerId)
      .where('lease_generation', '=', String(input.leaseGeneration))
      .executeTakeFirstOrThrow()
    if (
      job.lane !== 'prepared.refresh' ||
      job.job_version !== CONTACT_OVERVIEW_REFRESH_VERSION ||
      job.source_job_table !== 'contact_overview_projection' ||
      job.source_job_id !== job.metrics_json.projection_id
    )
      throw new Error('CONTACT_OVERVIEW_JOB_INVALID')
    const revision = String(job.metrics_json.revision ?? '')
    if (!/^\d+$/.test(revision)) throw new Error('CONTACT_OVERVIEW_REVISION_INVALID')
    try {
      const row = (
        await sql<ProjectionRow>`SELECT * FROM public.contact_overview_projection
        WHERE tenant_id=${input.tenantId}::uuid AND id=${job.source_job_id}::uuid`.execute(this.db)
      ).rows[0]
      let metrics: Record<string, unknown> = {
        projection_id: job.source_job_id,
        revision,
        superseded: true,
      }
      if (row && String(row.revision) === revision) {
        metrics = await runWithDatabaseTenantContext(
          {
            tenantId: input.tenantId,
            userId: row.principal_id,
            tenantRole: 'worker',
            isPlatformAdmin: false,
          },
          async () => {
            const request = {
              tenantId: input.tenantId,
              user: { id: row.principal_id },
            } as FastifyRequest
            const scope = await resolveAuthorizedContactScope(this.db, request, row.contact_id)
            const now = new Date()
            const [attention, traffic] = await Promise.all([
              new W02ContactAttentionReader(
                new ContactWaitingService(this.db),
                new DueContactTaskSource(this.db)
              ).read(request, row.contact_id, scope),
              new ContactCommunicationMetricsService(this.db).read(
                request,
                row.contact_id,
                now,
                {},
                scope
              ),
            ])
            const asOf = now.toISOString()
            const trafficSource: OverviewTrafficSource = {
              source: 'communication_metrics',
              quality: traffic.coverage.quality,
              reasonCodes: traffic.coverage.reasonCodes,
              generatedAt: asOf,
              sourceWatermark: scope.sourceWatermark,
              projectionVersion: traffic.metrics?.inputVersion ?? null,
              mailCoverage: scope.mailCoverage,
              data: traffic.metrics,
            }
            const nextRefreshAt = await this.nextClockChange(scope, traffic, now)
            return this.db.transaction().execute(async (trx) => {
              const updated = await sql`UPDATE public.contact_overview_projection SET
                scope_json=${JSON.stringify(scope)}::jsonb,
                account_ids=ARRAY[${sql.join(scope.accountIds.map((id) => sql`${id}::uuid`))}]::uuid[],
                addresses=ARRAY[${sql.join(scope.addresses.map((value) => sql`${value}::text`))}]::text[],
                attention_json=${JSON.stringify({ ...attention, generatedAt: asOf })}::jsonb,
                traffic_json=${JSON.stringify(trafficSource)}::jsonb,
                state='ready',generated_at=${now},next_refresh_at=${nextRefreshAt},error_code=NULL,updated_at=now()
              WHERE tenant_id=${input.tenantId}::uuid AND id=${row.id}::uuid
                AND revision=${revision}::bigint`.execute(trx)
              const result: Record<string, unknown> = {
                projection_id: row.id,
                revision,
                superseded: Number(updated.numAffectedRows ?? 0) === 0,
                generated_at: asOf,
              }
              const completed = await new PreparedWorkLedgerService(trx).complete({
                ...input,
                metrics: result,
              })
              if (!completed) throw new Error('CONTACT_OVERVIEW_COMPLETION_FENCE_REJECTED')
              return { ...result, committed: true }
            })
          }
        )
      }
      if (metrics.committed !== true && !(await ledger.complete({ ...input, metrics }))) {
        throw new Error('CONTACT_OVERVIEW_COMPLETION_FENCE_REJECTED')
      }
      return {
        preparedJobId: input.preparedJobId,
        lane: 'prepared.refresh' as const,
        completed: true,
        nextPreparedJobId: null,
        metrics,
      }
    } catch (error) {
      const failure = await ledger.fail({
        ...input,
        cause: error,
        error: {
          code: 'CONTACT_OVERVIEW_REFRESH_FAILED',
          message: 'Contact overview background refresh failed.',
        },
      })
      if (failure)
        await sql`UPDATE public.contact_overview_projection SET state='failed',
          error_code='CONTACT_OVERVIEW_REFRESH_FAILED',updated_at=now()
        WHERE tenant_id=${input.tenantId}::uuid AND id=${job.source_job_id}::uuid
          AND revision=${revision}::bigint AND state <> 'ready'`.execute(this.db)
      throw error
    }
  }

  /** Clock-driven transitions are scheduled here, never inferred by a later page read. */
  private async nextClockChange(
    scope: AuthorizedContactScope,
    traffic: TrafficRead,
    now: Date
  ): Promise<Date | null> {
    const future = (value: string | null | undefined, addMs = 0) => {
      if (!value) return null
      const at = Date.parse(value) + addMs
      return Number.isFinite(at) && at > now.getTime() ? new Date(at) : null
    }
    const candidates: Array<Date | null> = scope.mailCoverage.accounts.map((account) =>
      future(account.lastSyncAt, 86_400_000)
    )
    const latestMail = [traffic.metrics?.lastInboundAt, traffic.metrics?.lastOutboundAt]
      .filter((value): value is string => Boolean(value))
      .sort()
      .at(-1)
    candidates.push(future(latestMail, 30 * 86_400_000))
    const task = (
      await sql<{ at: Date | null }>`SELECT min(t.due_date) AS "at" FROM task t
      JOIN user_profiles up ON up.id=t.assignee_user_profile_id AND up.tenant_id=t.tenant_id
      WHERE t.tenant_id=${scope.tenantId}::uuid AND t.person_id=${scope.contactId}::uuid
        AND up.user_id=${scope.principalId}::uuid AND t.deleted_at IS NULL
        AND t.status NOT IN ('done','completed','cancelled','archived') AND t.due_date>${now}`.execute(
        this.db
      )
    ).rows[0]
    candidates.push(task?.at ?? null)
    const waiting = (
      await sql<{ at: Date | null }>`SELECT min(boundary) AS "at"
      FROM contact_waiting_assessment a CROSS JOIN LATERAL
        unnest(ARRAY[a.valid_from,a.valid_until,a.next_due_at]) boundary
      WHERE a.tenant_id=${scope.tenantId}::uuid AND a.principal_id=${scope.principalId}::uuid
        AND a.contact_id=${scope.contactId}::uuid AND boundary>${now}`.execute(this.db)
    ).rows[0]
    candidates.push(waiting?.at ?? null)
    if (scope.accountIds.length && scope.addresses.length) {
      const predicate = scopedMessagePredicate(
        scope,
        normalizeCommunicationQuery({ section: 'messages', limit: 25 })
      )
      const mail = (
        await sql<{ at: Date | null }>`SELECT min(boundary) AS "at" FROM email_message em
        CROSS JOIN LATERAL unnest(ARRAY[coalesce(em.sent_at,em.received_at),
          coalesce(em.sent_at,em.received_at)+interval '90 days']) boundary
        WHERE ${predicate} AND boundary>${now}`.execute(this.db)
      ).rows[0]
      candidates.push(mail?.at ?? null)
    }
    return (
      candidates
        .filter((value): value is Date => value instanceof Date && value > now)
        .sort((a, b) => a.getTime() - b.getTime())[0] ?? null
    )
  }
}
