import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { TickDispatchResult } from '../../../heartbeat/types'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { MAIL_SOURCE_PROVIDERS } from '../read/scope/AuthorizedContactScope'
import {
  readWaitingAssessorSchema,
  WaitingAssessorService,
  type ContactPlan,
} from './WaitingAssessorService'

/**
 * The heartbeat lane `contacts.waiting_assessor`: it derives who is waiting on whom from the
 * rules of decision D3 and stores the result as `source='rule_v1'`.
 *
 * It is OFF unless the worker environment sets `HEARTBEAT_CONTACTS_WAITING_ASSESSOR_ENABLED=true`
 * AND the lane passes the heartbeat lane gate. Nothing in the repository sets that variable; the
 * orchestrator activates it after checking the read-only dry run
 * (`apps/core/src/scripts/contacts-waiting-assessor.ts`).
 *
 * It writes derived rows into a shared database, so it is bounded on both axes — mailbox owners
 * per tick and contacts per owner — and it is idempotent: a contact whose conversations have not
 * changed costs one plan read and no write.
 */
export const WAITING_ASSESSOR_ACTIVATION_ENV =
  'HEARTBEAT_CONTACTS_WAITING_ASSESSOR_ENABLED' as const
export const WAITING_ASSESSOR_LANE = 'contacts.waiting_assessor' as const

type HeartbeatLaneResult = TickDispatchResult['lanes'][number]

/** Bounded work per tick: mailbox owners visited, and contacts assessed per owner. */
export const WAITING_ASSESSOR_MAX_ACTORS = 5
export const WAITING_ASSESSOR_MAX_CONTACTS_PER_ACTOR = 25

export function isWaitingAssessorActivated(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[WAITING_ASSESSOR_ACTIVATION_ENV] === 'true'
}

export interface WaitingAssessorRunResult {
  readonly actors: number
  readonly contacts: number
  readonly inserted: number
  readonly closed: number
  readonly unchanged: number
  readonly unknownThreads: number
  readonly errors: number
  /** Set when the migration is not applied yet; the lane then did nothing at all. */
  readonly schemaPending: readonly string[] | null
}

const PLATFORM_WORKER = {
  tenantId: null,
  userId: null,
  tenantRole: 'platform_worker',
  isPlatformAdmin: true,
} as const

interface Actor {
  tenant_id: string
  user_id: string
}

/** Mailbox owners, least recently assessed first, so no tenant starves behind a busy one. */
export async function discoverWaitingAssessorActors(
  db: Kysely<Database>,
  limit: number
): Promise<Actor[]> {
  const runTable = (
    await sql<{ present: boolean }>`select to_regclass('public.contact_waiting_assessment_run')
      is not null as present`.execute(db)
  ).rows[0]?.present
  const oldest = runTable
    ? sql`(select min(run.assessed_at) from public.contact_waiting_assessment_run run
        where run.tenant_id = account.tenant_id and run.principal_id = account.user_id)`
    : sql`null::timestamptz`
  return (
    await sql<Actor>`select account.tenant_id, account.user_id
      from public.integration_account account
      where account.status = 'active'
        and account.provider in (${sql.join(MAIL_SOURCE_PROVIDERS.map((name) => sql`${name}`))})
      group by account.tenant_id, account.user_id
      order by ${oldest} asc nulls first, account.tenant_id, account.user_id
      limit ${Math.max(1, Math.min(limit, 50))}`.execute(db)
  ).rows
}

/**
 * One pass: plan every discovered contact and write only what changed. A contact that throws does
 * not stop the run — the error is counted and the next contact is assessed.
 */
export async function runWaitingAssessor(input: {
  db: Kysely<Database>
  maxActors?: number
  maxContactsPerActor?: number
  now?: Date
  onPlan?: (plan: ContactPlan) => void
}): Promise<WaitingAssessorRunResult> {
  const schema = await runWithDatabaseTenantContext(PLATFORM_WORKER, () =>
    readWaitingAssessorSchema(input.db)
  )
  if (!schema.ready)
    return {
      actors: 0,
      contacts: 0,
      inserted: 0,
      closed: 0,
      unchanged: 0,
      unknownThreads: 0,
      errors: 0,
      schemaPending: schema.missing,
    }
  const maxActors = Math.max(1, Math.min(input.maxActors ?? WAITING_ASSESSOR_MAX_ACTORS, 50))
  const perActor = Math.max(
    1,
    Math.min(input.maxContactsPerActor ?? WAITING_ASSESSOR_MAX_CONTACTS_PER_ACTOR, 200)
  )
  const actors = await runWithDatabaseTenantContext(PLATFORM_WORKER, () =>
    discoverWaitingAssessorActors(input.db, maxActors)
  )
  const result = {
    actors: actors.length,
    contacts: 0,
    inserted: 0,
    closed: 0,
    unchanged: 0,
    unknownThreads: 0,
    errors: 0,
  }
  const service = new WaitingAssessorService(input.db)
  for (const actor of actors) {
    // Every read and write runs as that mailbox's owner, so row security applies exactly as it
    // would for their own request.
    const context = {
      tenantId: actor.tenant_id,
      userId: actor.user_id,
      tenantRole: 'worker',
      isPlatformAdmin: false,
    }
    let contacts: string[] = []
    try {
      contacts = await runWithDatabaseTenantContext(context, () =>
        service.discoverContacts(actor.tenant_id, actor.user_id, perActor)
      )
    } catch {
      result.errors += 1
      continue
    }
    for (const contactId of contacts) {
      try {
        const plan = await runWithDatabaseTenantContext(context, () =>
          service.planContact(actor.tenant_id, actor.user_id, contactId, { now: input.now })
        )
        input.onPlan?.(plan)
        result.contacts += 1
        result.unknownThreads += plan.counts.unknown
        if (plan.unchanged) {
          result.unchanged += 1
          // The run record still moves forward, so the round-robin does not revisit this contact
          // on the next tick and "last looked at" stays true.
          await runWithDatabaseTenantContext(context, () => service.applyPlan(plan))
          continue
        }
        const written = await runWithDatabaseTenantContext(context, () => service.applyPlan(plan))
        result.inserted += written.inserted
        result.closed += written.closed
      } catch {
        result.errors += 1
      }
    }
  }
  return { ...result, schemaPending: null }
}

/** Heartbeat step for `contacts.waiting_assessor`; mirrors the other scheduled control lanes. */
export async function runWaitingAssessorHeartbeatStep(input: {
  job: { log: (message: string) => unknown }
  tickNumber: number
  enabled: boolean
  runAssessor: () => Promise<WaitingAssessorRunResult>
}): Promise<HeartbeatLaneResult> {
  const lane = WAITING_ASSESSOR_LANE
  if (!input.enabled) {
    input.job.log(`[Heartbeat Tick ${input.tickNumber}] ${lane}: Skipped by heartbeat lane gate`)
    return {
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    }
  }
  try {
    const result = await input.runAssessor()
    if (result.schemaPending) {
      input.job.log(
        `[Heartbeat Tick ${input.tickNumber}] ${lane}: Skipped, schema pending (${result.schemaPending.join(', ')})`
      )
      return {
        lane,
        discovered: 0,
        claimed: 0,
        enqueued: 0,
        errors: 0,
        status: 'skipped',
        skip_reason: 'waiting_assessor_schema_pending',
      }
    }
    if (result.contacts > 0 || result.errors > 0) {
      input.job.log(
        `[Heartbeat Tick ${input.tickNumber}] ${lane}: owners=${result.actors} contacts=${result.contacts} written=${result.inserted} closed=${result.closed} unchanged=${result.unchanged} unknown_conversations=${result.unknownThreads} errors=${result.errors}`
      )
    }
    return {
      lane,
      discovered: result.contacts,
      claimed: result.contacts - result.unchanged,
      enqueued: result.inserted,
      errors: result.errors,
      status: result.errors > 0 ? 'failed' : 'ran',
      ...(result.errors > 0 ? { error: 'contacts_waiting_assessor_partial_failure' } : {}),
    }
  } catch {
    input.job.log(`[Heartbeat Tick ${input.tickNumber}] ${lane}: Error - waiting assessor failed`)
    return {
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 1,
      status: 'failed',
      error: 'contacts_waiting_assessor_failed',
    }
  }
}
