import { createHash } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { getRequestActorContext } from '../../../middleware/request-context'
import { ContactSelectionService, type SelectionInput } from '../read/selection/snapshot'
import { restoreContactWithin, trashContactWithin } from '../lifecycle/service'
import { recordBulkActivity } from './job-activity'

export class ContactBulkError extends Error {
  constructor(
    readonly code:
      | 'unauthorized'
      | 'invalid_job'
      | 'request_conflict'
      | 'invalid_label'
      | 'invalid_cursor'
      | 'schema_pending'
  ) {
    super(code)
  }
}

export type BulkOperation =
  | { kind: 'label_add' | 'label_remove'; label_id: string }
  | { kind: 'favourite_set'; value: boolean }
  | { kind: 'trash' | 'restore' }

export type BulkOperationKind = BulkOperation['kind']
export type BulkOutcomeKind = 'applied' | 'unchanged' | 'forbidden' | 'missing' | 'failed'
export const BULK_OUTCOME_KINDS: readonly BulkOutcomeKind[] = [
  'applied',
  'unchanged',
  'forbidden',
  'missing',
  'failed',
]

/*
 * Migration M1 widens `contact_bulk_job.operation`. Until its objects exist the column accepts only
 * the label and favourite operations, so trash and restore jobs answer `schema_pending` instead of
 * failing on the database constraint. The objects are detected at runtime, never by file name.
 */

export interface ContactBulkSchema {
  /** The operation CHECK and the operation shape CHECK both admit `trash` and `restore`. */
  lifecycleOperations: boolean
}

const SCHEMA_CACHE_READY_MS = 60_000
const SCHEMA_CACHE_PENDING_MS = 15_000
let cachedSchema: { at: number; value: ContactBulkSchema } | null = null

export function resetContactBulkSchemaCache(): void {
  cachedSchema = null
}

/** Read-only catalog census of M1, cached briefly so applying it needs no restart. */
export async function getContactBulkSchema(
  db: Kysely<Database>,
  now: number = Date.now()
): Promise<ContactBulkSchema> {
  if (
    cachedSchema &&
    now - cachedSchema.at <
      (cachedSchema.value.lifecycleOperations ? SCHEMA_CACHE_READY_MS : SCHEMA_CACHE_PENDING_MS)
  )
    return cachedSchema.value
  const row = (
    await sql<{ lifecycle_operations: boolean }>`select
      exists (
        select 1 from pg_catalog.pg_constraint c
        join pg_catalog.pg_class t on t.oid = c.conrelid
        join pg_catalog.pg_namespace n on n.oid = t.relnamespace
        where n.nspname = 'public' and t.relname = 'contact_bulk_job' and c.contype = 'c'
          and c.conname = 'contact_bulk_job_operation_check'
          and pg_get_constraintdef(c.oid) like '%''trash''%'
          and pg_get_constraintdef(c.oid) like '%''restore''%'
      ) and exists (
        select 1 from pg_catalog.pg_constraint c
        join pg_catalog.pg_class t on t.oid = c.conrelid
        join pg_catalog.pg_namespace n on n.oid = t.relnamespace
        where n.nspname = 'public' and t.relname = 'contact_bulk_job' and c.contype = 'c'
          and c.conname = 'contact_bulk_job_operation_shape_check'
      ) as lifecycle_operations`.execute(db)
  ).rows[0]
  const value = { lifecycleOperations: row?.lifecycle_operations === true }
  cachedSchema = { at: now, value }
  return value
}

interface JobRow {
  id: string
  request_hash: string
  snapshot_id: string
  operation: BulkOperationKind
  label_id: string | null
  favourite_value: boolean | null
  status: 'pending' | 'running' | 'complete'
}

interface OutcomeRow {
  contact_id: string
  outcome: BulkOutcomeKind
  reason_code: string | null
  display_name: string | null
}

const WRITE_ROLES = ['admin', 'user']

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function principal(request: FastifyRequest) {
  const tenantId = request.tenantId
  const userId = request.user?.id
  if (!tenantId || !userId) throw new ContactBulkError('unauthorized')
  return { tenantId, userId }
}

function writable(request: FastifyRequest): boolean {
  return WRITE_ROLES.includes(request.tenantRole ?? request.user?.tenant_role ?? '')
}

const outcomeColumns = sql`outcome.contact_id, outcome.outcome, outcome.reason_code,
  nullif(concat_ws(' ', nullif(btrim(person.first_name), ''), nullif(btrim(person.last_name), '')), '')
    as display_name`

export class ContactBulkService {
  private readonly selection: ContactSelectionService
  constructor(private readonly db: Kysely<Database>) {
    this.selection = new ContactSelectionService(db)
  }

  createSelection(request: FastifyRequest, input: SelectionInput) {
    return this.selection.create(request, input)
  }

  /**
   * Which operations this principal can start now, and why not. Label and favourite writes need a
   * writing role; trash and restore additionally need migration M1.
   */
  async capabilities(request: FastifyRequest) {
    principal(request)
    const schema = await getContactBulkSchema(this.db)
    const canWrite = writable(request)
    const state = (lifecycle: boolean) =>
      !canWrite
        ? { available: false, reason_code: 'write_not_permitted' as const }
        : lifecycle && !schema.lifecycleOperations
          ? { available: false, reason_code: 'schema_pending' as const }
          : { available: true, reason_code: null }
    return {
      operations: {
        label_add: state(false),
        label_remove: state(false),
        favourite_set: state(false),
        trash: state(true),
        restore: state(true),
      },
      /** Whether the database objects trash and restore need exist (M1). */
      schema: schema.lifecycleOperations ? ('ready' as const) : ('pending' as const),
    }
  }

  async createJob(
    request: FastifyRequest,
    requestKey: string,
    token: string,
    operation: BulkOperation
  ) {
    if (
      (operation.kind === 'trash' || operation.kind === 'restore') &&
      !(await getContactBulkSchema(this.db)).lifecycleOperations
    )
      throw new ContactBulkError('schema_pending')
    const { scope, snapshot } = await this.selection.resolve(request, token)
    const requestHash = digest([snapshot.id, operation])
    let started = false
    const row = await this.db.transaction().execute(async (trx) => {
      const existing = (
        await sql<JobRow>`select id, request_hash, snapshot_id, operation,
        label_id, favourite_value, status from public.contact_bulk_job
        where tenant_id = ${scope.tenantId}::uuid and user_id = ${scope.principalId}::uuid
          and request_key = ${requestKey}`.execute(trx)
      ).rows[0]
      if (existing) {
        if (existing.request_hash !== requestHash) throw new ContactBulkError('request_conflict')
        return existing
      }
      if (operation.kind === 'label_add' || operation.kind === 'label_remove') {
        const label = (
          await sql<{ id: string }>`select id from public.contact_label
          where tenant_id = ${scope.tenantId}::uuid and id = ${operation.label_id}::uuid
            and archived_at is null`.execute(trx)
        ).rows[0]
        if (!label) throw new ContactBulkError('invalid_label')
      }
      const labelId =
        operation.kind === 'label_add' || operation.kind === 'label_remove'
          ? operation.label_id
          : null
      const value = operation.kind === 'favourite_set' ? operation.value : null
      const created = (
        await sql<JobRow>`insert into public.contact_bulk_job
        (tenant_id, user_id, request_key, request_hash, snapshot_id, operation, label_id, favourite_value)
        values (${scope.tenantId}::uuid, ${scope.principalId}::uuid, ${requestKey}, ${requestHash},
          ${snapshot.id}::uuid, ${operation.kind}, ${labelId}::uuid, ${value}::boolean)
        on conflict (tenant_id, user_id, request_key) do nothing
        returning id, request_hash, snapshot_id, operation, label_id, favourite_value, status`.execute(
          trx
        )
      ).rows[0]
      if (created) {
        started = true
        return created
      }
      const raced = (
        await sql<JobRow>`select id, request_hash, snapshot_id, operation,
        label_id, favourite_value, status from public.contact_bulk_job
        where tenant_id = ${scope.tenantId}::uuid and user_id = ${scope.principalId}::uuid
          and request_key = ${requestKey}`.execute(trx)
      ).rows[0]
      if (!raced || raced.request_hash !== requestHash)
        throw new ContactBulkError('request_conflict')
      return raced
    })
    const job = await this.readJob(request, row.id)
    // The bell knows a bulk change is under way; its end reports the recorded outcomes.
    if (started)
      await recordBulkActivity({
        tenantId: scope.tenantId,
        userId: scope.principalId,
        jobId: job.id,
        operation: job.operation,
        phase: 'running',
        targetCount: job.target_count,
      })
    return job
  }

  private async ownJob(tenantId: string, userId: string, id: string) {
    const job = (
      await sql<JobRow>`select id, request_hash, snapshot_id, operation,
      label_id, favourite_value, status from public.contact_bulk_job
      where tenant_id = ${tenantId}::uuid and user_id = ${userId}::uuid and id = ${id}::uuid`.execute(
        this.db
      )
    ).rows[0]
    if (!job) throw new ContactBulkError('invalid_job')
    return job
  }

  async readJob(request: FastifyRequest, id: string) {
    const { tenantId, userId } = principal(request)
    const job = await this.ownJob(tenantId, userId, id)
    const outcomes = (
      await sql<OutcomeRow>`select ${outcomeColumns}
      from public.contact_bulk_outcome outcome
      left join public.contact person on person.tenant_id = outcome.tenant_id
        and person.id = outcome.contact_id
      where outcome.tenant_id = ${tenantId}::uuid and outcome.job_id = ${id}::uuid
      order by outcome.contact_id limit 101`.execute(this.db)
    ).rows
    const summary = (
      await sql<{ total: string; done: string }>`select
      (select target_count from public.contact_selection_snapshot
        where tenant_id = ${tenantId}::uuid and id = ${job.snapshot_id}::uuid)::text as total,
      (select count(*) from public.contact_bulk_outcome
        where tenant_id = ${tenantId}::uuid and job_id = ${id}::uuid)::text as done`.execute(
        this.db
      )
    ).rows[0]!
    // Exact per-kind totals over every recorded outcome, not only the first page.
    const counted = (
      await sql<{ outcome: BulkOutcomeKind; outcome_count: string }>`select outcome,
      count(*)::text as outcome_count from public.contact_bulk_outcome
      where tenant_id = ${tenantId}::uuid and job_id = ${id}::uuid group by outcome`.execute(
        this.db
      )
    ).rows
    const outcomeCounts = Object.fromEntries(
      BULK_OUTCOME_KINDS.map((kind) => [
        kind,
        Number(counted.find((row) => row.outcome === kind)?.outcome_count ?? 0),
      ])
    ) as Record<BulkOutcomeKind, number>
    return {
      id: job.id,
      status: job.status,
      operation: job.operation,
      target_count: Number(summary.total),
      completed_count: Number(summary.done),
      outcome_counts: outcomeCounts,
      outcomes: outcomes.slice(0, 100),
      outcomes_has_more: outcomes.length > 100,
    }
  }

  /**
   * One page of a job's recorded outcomes, optionally only some kinds, in contact order. `total`
   * is the exact number of outcomes matching the filter, so a list of problems can say how many
   * there are before every page is loaded.
   */
  async listOutcomes(
    request: FastifyRequest,
    id: string,
    input: { outcomes?: readonly BulkOutcomeKind[]; after?: string; limit: number }
  ) {
    const { tenantId, userId } = principal(request)
    await this.ownJob(tenantId, userId, id)
    if (input.after !== undefined && !/^[0-9a-f-]{36}$/i.test(input.after))
      throw new ContactBulkError('invalid_cursor')
    const kinds = input.outcomes?.length ? [...new Set(input.outcomes)] : null
    const kindPredicate = kinds
      ? sql`and outcome.outcome in (${sql.join(kinds.map((kind) => sql`${kind}`))})`
      : sql``
    const afterPredicate = input.after ? sql`and outcome.contact_id > ${input.after}::uuid` : sql``
    const rows = (
      await sql<OutcomeRow>`select ${outcomeColumns}
      from public.contact_bulk_outcome outcome
      left join public.contact person on person.tenant_id = outcome.tenant_id
        and person.id = outcome.contact_id
      where outcome.tenant_id = ${tenantId}::uuid and outcome.job_id = ${id}::uuid
        ${kindPredicate} ${afterPredicate}
      order by outcome.contact_id limit ${input.limit + 1}`.execute(this.db)
    ).rows
    const total = (
      await sql<{ total: string }>`select count(*)::text as total
      from public.contact_bulk_outcome outcome
      where outcome.tenant_id = ${tenantId}::uuid and outcome.job_id = ${id}::uuid
        ${kindPredicate}`.execute(this.db)
    ).rows[0]!
    const items = rows.slice(0, input.limit)
    const hasMore = rows.length > input.limit
    return {
      items,
      total: Number(total.total),
      has_more: hasMore,
      next_cursor: hasMore ? (items.at(-1)?.contact_id ?? null) : null,
    }
  }

  /** One bounded, resumable batch. The job row lock serializes concurrent callers. */
  async advance(request: FastifyRequest, id: string) {
    const { tenantId, userId } = principal(request)
    // Only trash and restore audit through the lifecycle owner; the actor is read when needed.
    const actor = () => getRequestActorContext(request, 'api')
    let completedNow = false
    await this.db.transaction().execute(async (trx) => {
      const job = (
        await sql<JobRow>`select id, request_hash, snapshot_id, operation,
        label_id, favourite_value, status from public.contact_bulk_job
        where tenant_id = ${tenantId}::uuid and user_id = ${userId}::uuid and id = ${id}::uuid
        for update`.execute(trx)
      ).rows[0]
      if (!job) throw new ContactBulkError('invalid_job')
      if (job.status === 'complete') return
      const ids = (
        await sql<{ contact_id: string }>`select target.contact_id
        from public.contact_selection_target target
        where target.tenant_id = ${tenantId}::uuid and target.snapshot_id = ${job.snapshot_id}::uuid
          and not exists (select 1 from public.contact_bulk_outcome outcome
            where outcome.tenant_id = target.tenant_id and outcome.job_id = ${id}::uuid
              and outcome.contact_id = target.contact_id)
        order by target.contact_id limit 100`.execute(trx)
      ).rows
      for (const { contact_id: contactId } of ids) {
        // Recheck every target at execution time. Role loss or deletion never acts under an old token.
        const canWrite = writable(request)
        // A target frozen while active may have been trashed or merged away since; neither is
        // acted on, and the outcome says which.
        const present = (
          await sql<{ id: string; deleted_at: Date | null; merged: boolean }>`select p.id,
            p.deleted_at, exists (select 1 from public.contact_merge_redirect r
              where r.tenant_id = p.tenant_id and r.source_id = p.id) as merged
          from public.contact p
          where p.tenant_id = ${tenantId}::uuid and p.id = ${contactId}::uuid`.execute(trx)
        ).rows[0]
        const label = job.label_id
          ? (
              await sql<{ archived_at: Date | null }>`select archived_at from public.contact_label
              where tenant_id = ${tenantId}::uuid and id = ${job.label_id}::uuid`.execute(trx)
            ).rows[0]
          : null
        let outcome: BulkOutcomeKind = 'missing'
        let reasonCode: string | null = null
        if (!present) {
          outcome = 'missing'
          reasonCode = 'contact_not_found'
        } else if (present.merged) {
          outcome = 'missing'
          reasonCode = 'contact_merged'
        } else if (job.operation === 'restore') {
          if (!canWrite) {
            outcome = 'forbidden'
            reasonCode = 'write_not_permitted'
          } else {
            const restored = await restoreContactWithin(trx, tenantId, contactId, actor())
            if (restored.kind === 'applied') outcome = 'applied'
            else if (restored.kind === 'unchanged') {
              outcome = 'unchanged'
              reasonCode = 'not_in_trash'
            } else if (restored.kind === 'expired') {
              outcome = 'forbidden'
              reasonCode = 'restore_expired'
            } else {
              outcome = 'missing'
              reasonCode = 'contact_not_found'
            }
          }
        } else if (present.deleted_at) {
          // Every other operation acts only on the active domain; trashing again changes nothing.
          outcome = job.operation === 'trash' ? 'unchanged' : 'missing'
          reasonCode = job.operation === 'trash' ? 'already_in_trash' : 'contact_in_trash'
        } else if (!canWrite) {
          outcome = 'forbidden'
          reasonCode = 'write_not_permitted'
        } else if (job.operation === 'trash') {
          const trashed = await trashContactWithin(trx, tenantId, contactId, actor())
          if (trashed.kind === 'applied') outcome = 'applied'
          else if (trashed.kind === 'unchanged') {
            outcome = 'unchanged'
            reasonCode = 'already_in_trash'
          } else {
            outcome = 'missing'
            reasonCode = 'contact_not_found'
          }
        } else if (job.label_id && (!label || label.archived_at)) {
          outcome = 'forbidden'
          reasonCode = 'label_unavailable'
        } else if (job.operation === 'label_add') {
          const changed = await sql`insert into public.contact_label_membership
            (tenant_id, contact_id, label_id, source, actor_id)
            values (${tenantId}::uuid, ${contactId}::uuid, ${job.label_id}::uuid, 'bulk', ${userId}::uuid)
            on conflict do nothing`.execute(trx)
          outcome = changed.numAffectedRows ? 'applied' : 'unchanged'
        } else if (job.operation === 'label_remove') {
          const changed = await sql`delete from public.contact_label_membership
            where tenant_id = ${tenantId}::uuid and contact_id = ${contactId}::uuid
              and label_id = ${job.label_id}::uuid`.execute(trx)
          outcome = changed.numAffectedRows ? 'applied' : 'unchanged'
        } else {
          const changed = (
            await sql<{ is_favourite: boolean }>`insert into public.contact_favourite
            (tenant_id, user_id, contact_id, is_favourite)
            values (${tenantId}::uuid, ${userId}::uuid, ${contactId}::uuid, ${job.favourite_value}::boolean)
            on conflict (tenant_id, user_id, contact_id) do update
              set is_favourite = excluded.is_favourite,
                record_version = contact_favourite.record_version + 1, updated_at = now()
              where contact_favourite.is_favourite is distinct from excluded.is_favourite
            returning is_favourite`.execute(trx)
          ).rows[0]
          outcome = changed ? 'applied' : 'unchanged'
        }
        await sql`insert into public.contact_bulk_outcome
          (tenant_id, job_id, contact_id, outcome, reason_code)
          values (${tenantId}::uuid, ${id}::uuid, ${contactId}::uuid, ${outcome}, ${reasonCode})
          on conflict do nothing`.execute(trx)
      }
      const remaining = (
        await sql<{ exists: boolean }>`select exists (
        select 1 from public.contact_selection_target target
        where target.tenant_id = ${tenantId}::uuid and target.snapshot_id = ${job.snapshot_id}::uuid
          and not exists (select 1 from public.contact_bulk_outcome outcome
            where outcome.tenant_id = target.tenant_id and outcome.job_id = ${id}::uuid
              and outcome.contact_id = target.contact_id)) as exists`.execute(trx)
      ).rows[0]!
      await sql`update public.contact_bulk_job set status = ${remaining.exists ? 'running' : 'complete'},
        updated_at = now() where tenant_id = ${tenantId}::uuid and id = ${id}::uuid`.execute(trx)
      completedNow = !remaining.exists
    })
    const job = await this.readJob(request, id)
    // Only the batch that finished the job reports it, with the exact outcome counts.
    if (completedNow)
      await recordBulkActivity({
        tenantId,
        userId,
        jobId: job.id,
        operation: job.operation,
        phase: 'finished',
        targetCount: job.target_count,
        counts: job.outcome_counts,
      })
    return job
  }
}
