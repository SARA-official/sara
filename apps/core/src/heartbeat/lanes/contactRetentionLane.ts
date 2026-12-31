import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import {
  AVATAR_RESIDUE_SCHEMA_PENDING,
  executeContactPurge,
  type ContactPurgeClaim,
} from '../executors/contactRetentionExecutor'

const MAX_BATCH = 100
const LEASE_SECONDS = 600

export type ContactRetentionResult = {
  due_count: number
  oldest_overdue_seconds: number | null
  claimed: number
  purged: number
  failed: number
  skipped: number
}

export class ContactRetentionLane {
  constructor(private readonly db: Kysely<Database>) {}

  async runScheduled(
    workerId: string,
    batchSize = MAX_BATCH
  ): Promise<ContactRetentionResult | null> {
    const platform = {
      tenantId: null,
      userId: null,
      tenantRole: 'platform_worker',
      isPlatformAdmin: true,
    }
    const acquired = await runWithDatabaseTenantContext(platform, () =>
      sql<{ id: string }>`
      UPDATE public.contact_retention_schedule
      SET lease_owner = ${workerId}, lease_until = clock_timestamp() + interval '10 minutes'
      WHERE id = 'contacts.purge' AND next_due_at <= clock_timestamp()
        AND (lease_until IS NULL OR lease_until <= clock_timestamp())
      RETURNING id
    `.execute(this.db)
    )
    if (acquired.rows.length === 0) return null
    try {
      const result = await this.runOnce(workerId, batchSize)
      await runWithDatabaseTenantContext(platform, () =>
        sql`
        UPDATE public.contact_retention_schedule
        SET lease_owner = NULL, lease_until = NULL,
            next_due_at = clock_timestamp() + interval '1 hour',
            last_success_at = clock_timestamp()
        WHERE id = 'contacts.purge' AND lease_owner = ${workerId}
      `.execute(this.db)
      )
      return result
    } catch (error) {
      await runWithDatabaseTenantContext(platform, () =>
        sql`
        UPDATE public.contact_retention_schedule
        SET lease_owner = NULL, lease_until = NULL,
            next_due_at = clock_timestamp() + interval '5 minutes',
            last_failed_at = clock_timestamp()
        WHERE id = 'contacts.purge' AND lease_owner = ${workerId}
      `.execute(this.db)
      )
      throw error
    }
  }

  /** One bounded sweep; the existing worker scheduler owns the hourly call. */
  async runOnce(workerId: string, batchSize = MAX_BATCH): Promise<ContactRetentionResult> {
    const limit = Math.max(1, Math.min(MAX_BATCH, Math.trunc(batchSize)))
    const platform = {
      tenantId: null,
      userId: null,
      tenantRole: 'platform_worker',
      isPlatformAdmin: true,
    }
    const summary = await runWithDatabaseTenantContext(platform, () =>
      sql<{
        due_count: string
        oldest_overdue_seconds: string | null
      }>`
      SELECT count(*)::text AS due_count,
        extract(epoch FROM (clock_timestamp() - min(purge_at)))::text AS oldest_overdue_seconds
      FROM public.contact
      WHERE deleted_at IS NOT NULL AND purge_at <= clock_timestamp()
    `.execute(this.db)
    )
    const candidates = await runWithDatabaseTenantContext(platform, () =>
      sql<{ tenant_id: string }>`
      SELECT DISTINCT tenant_id FROM public.contact
      WHERE deleted_at IS NOT NULL AND purge_at <= clock_timestamp()
        AND (purge_retry_at IS NULL OR purge_retry_at <= clock_timestamp())
        AND (purge_claim_until IS NULL OR purge_claim_until <= clock_timestamp())
      ORDER BY tenant_id LIMIT ${limit}
    `.execute(this.db)
    )

    const result: ContactRetentionResult = {
      due_count: Number(summary.rows[0]!.due_count),
      oldest_overdue_seconds:
        summary.rows[0]!.oldest_overdue_seconds === null
          ? null
          : Math.max(0, Number(summary.rows[0]!.oldest_overdue_seconds)),
      claimed: 0,
      purged: 0,
      failed: 0,
      skipped: 0,
    }
    for (const { tenant_id: tenantId } of candidates.rows) {
      const tenant = { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false }
      const remaining = Math.min(25, limit - result.claimed)
      if (remaining <= 0) break
      const claims = await runWithDatabaseTenantContext(tenant, () =>
        sql<{
          tenant_id: string
          id: string
        }>`
        WITH due AS (
          SELECT tenant_id, id FROM public.contact
          WHERE tenant_id = ${tenantId}::uuid AND deleted_at IS NOT NULL
            AND purge_at <= clock_timestamp()
            AND (purge_retry_at IS NULL OR purge_retry_at <= clock_timestamp())
            AND (purge_claim_until IS NULL OR purge_claim_until <= clock_timestamp())
          ORDER BY purge_at, id FOR UPDATE SKIP LOCKED LIMIT ${remaining}
        )
        UPDATE public.contact p
        SET purge_claim_owner = ${workerId},
            purge_claim_until = clock_timestamp() + (${LEASE_SECONDS} * interval '1 second'),
            purge_attempts = p.purge_attempts + 1, purge_last_error = NULL
        FROM due WHERE p.tenant_id = due.tenant_id AND p.id = due.id
        RETURNING p.tenant_id, p.id
      `.execute(this.db)
      )
      result.claimed += claims.rows.length
      for (const row of claims.rows) {
        const claim: ContactPurgeClaim = { ...row, worker_id: workerId }
        try {
          const outcome = await runWithDatabaseTenantContext(tenant, () =>
            executeContactPurge(this.db, claim)
          )
          result[outcome]++
        } catch (error) {
          result.failed++
          // Retry state is durable and scoped to the claimed row. Keep only a
          // bounded error code; SQL details and contact data stay out of it.
          const code =
            error instanceof Error && error.message.startsWith('UNREVIEWED_PERSON_CASCADE:')
              ? 'UNREVIEWED_PERSON_CASCADE'
              : error instanceof Error && error.message === AVATAR_RESIDUE_SCHEMA_PENDING
                ? AVATAR_RESIDUE_SCHEMA_PENDING
                : 'PURGE_FAILED'
          await runWithDatabaseTenantContext(tenant, () =>
            sql`
            UPDATE public.contact
            SET purge_claim_owner = NULL, purge_claim_until = NULL,
                purge_last_error = ${code},
                purge_retry_at = clock_timestamp() +
                  (least(3600, power(2, least(purge_attempts, 12))::integer * 60) * interval '1 second')
            WHERE tenant_id = ${tenantId}::uuid AND id = ${row.id}::uuid
              AND purge_claim_owner = ${workerId}
          `.execute(this.db)
          )
        }
      }
    }
    return result
  }
}
