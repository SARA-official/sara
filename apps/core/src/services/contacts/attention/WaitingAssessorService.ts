import { createHash } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import {
  normalizeCommunicationQuery,
  scopedMessageDirection,
  scopedMessagePredicate,
} from '../read/query/communicationQuery'
import {
  resolveAuthorizedContactScope,
  type AuthorizedContactScope,
} from '../read/scope/AuthorizedContactScope'
import {
  assessThreadByRule,
  WAITING_RULE_POLICY_VERSION,
  WAITING_RULE_SOURCE,
  type RuleDirection,
  type RuleMessage,
  type RuleOutcome,
} from './rules/waitingRule'
import {
  EmailMessageSpeakerViewService,
  type EmailSpeakerOriginalLookup,
} from '../../EmailMessageSpeakerViewService'
import { projectEmailSpeakerView, validateEmailSpeakerView } from '../../EmailMessageSpeakerView'
import { segmentEmail, EMAIL_SEGMENTS_VERSION } from '../../EmailThreadSegmenter'
import { emailMessageAiUsablePredicate } from '../../MailIdentityService'
import { mailboxProcessingSourcePredicate } from '../../MailboxReadAccess'
import { safeTimeZone } from './rules/workingDays'

/**
 * The rule assessor's database side: read one contact's conversations, run the rules of decision
 * D3 over them, and write the result into `contact_waiting_assessment` as `source='rule_v1'`.
 *
 * Three properties this class is responsible for:
 *
 * 1. **A manual assessment always wins.** A conversation that carries a current manual assessment
 *    is skipped entirely — the rule does not write next to it, does not close it and does not
 *    overwrite it. `assessment.ts` ranks manual above rule for reads as well.
 * 2. **Idempotent.** A run that finds the same answer writes nothing. Only a changed outcome
 *    closes the previous rule row (`valid_until = now()`) and inserts the next version.
 * 3. **Honest when it cannot tell.** `unknown` conversations get no row at all and are counted in
 *    the run record, so the list and the overview keep saying "unknown" instead of "none".
 */

/** Conversations looked at per contact and run; the rest stay unknown and are counted as such. */
export const MAX_THREADS_PER_CONTACT = 50
/** Newest messages read per conversation; the rules only ever need its tail. */
export const MAX_MESSAGES_PER_THREAD = 25

const HEADERS_OF_INTEREST = [
  'list-unsubscribe',
  'list-id',
  'list-post',
  'precedence',
  'auto-submitted',
  'x-autoreply',
  'x-autorespond',
  'x-auto-response-suppress',
] as const

export interface WaitingAssessorSchema {
  /** Both parts of the migration are present, so rule rows may be written. */
  readonly ready: boolean
  readonly missing: readonly string[]
}

/**
 * Is the migration that this assessor needs applied? It adds `rule_v1` to the source vocabulary of
 * `contact_waiting_assessment` and creates `contact_waiting_assessment_run`. Until then the whole
 * lane stays inert and says so — it never fails and never writes a wrong row.
 */
export async function readWaitingAssessorSchema(
  db: Kysely<Database>
): Promise<WaitingAssessorSchema> {
  const row = (
    await sql<{ run_table: boolean; rule_source: boolean }>`
      select to_regclass('public.contact_waiting_assessment_run') is not null as run_table,
        coalesce((
          select bool_or(pg_get_constraintdef(c.oid) like '%rule\\_v1%')
          from pg_constraint c
          where c.conrelid = to_regclass('public.contact_waiting_assessment')
            and c.contype = 'c' and c.conname like '%source%'
        ), false) as rule_source`.execute(db)
  ).rows[0]
  const missing = [
    ...(row?.run_table ? [] : ['contact_waiting_assessment_run']),
    ...(row?.rule_source ? [] : ['contact_waiting_assessment.source=rule_v1']),
  ]
  return { ready: missing.length === 0, missing }
}

export interface ThreadPlan {
  readonly threadId: string
  readonly accountId: string
  readonly sourceVersion: string
  readonly messageCount: number
  /** `null` only for `skip_manual`: the rules were never run for that conversation. */
  readonly outcome: RuleOutcome | null
  /** `skip_manual` = a manual assessment owns this conversation; the rules keep their hands off. */
  readonly action: 'insert' | 'supersede' | 'close' | 'unchanged' | 'skip_manual' | 'leave_unknown'
  readonly currentVersion: number
  readonly nextVersion: number
}

export interface ContactPlan {
  readonly tenantId: string
  readonly principalId: string
  readonly contactId: string
  readonly timeZone: string
  readonly assessedAt: string
  readonly policyVersion: typeof WAITING_RULE_POLICY_VERSION
  readonly mailCoverage: AuthorizedContactScope['mailCoverage']
  readonly threadsTotal: number
  readonly threadsRead: number
  readonly threads: readonly ThreadPlan[]
  readonly counts: { us: number; them: number; none: number; unknown: number; manual: number }
  readonly coverage: 'complete' | 'partial' | 'unknown'
  readonly reasonCode: string | null
  readonly inputVersion: string
  /** `true` when nothing in the database would change; the apply step then writes nothing. */
  readonly unchanged: boolean
  /**
   * The plan was built with an assumed mail coverage (`assumeCoverageSince`), so it says what the
   * rules WOULD conclude, not what the sources prove. `applyPlan` refuses such a plan.
   */
  readonly diagnostic: boolean
}

/** One conversation in the contact's authorized scope, with its source version. */
export interface ThreadRow {
  id: string
  account_id: string
  source_version: string
}

interface MessageRow {
  id: string
  thread_id: string
  occurred_at: Date
  direction: string
  subject: string | null
  body_text: string | null
  body_html: string | null
  from_email_norm: string | null
  is_auto_generated: boolean | null
  headers: Record<string, string> | null
  from_name: string | null
  source_account_id: string
  source_provider: EmailSpeakerOriginalLookup['provider']
  source_object_id: string
  in_reply_to: string | null
  references: string[] | null
  sent_at: Date | null
  received_at: Date | null
  ingested_at: Date | null
  speaker_allowed: boolean
  speakerSegments?: RuleMessage['speakerSegments']
  speakerUnavailable?: boolean
  senderRole?: RuleMessage['senderRole']
}

interface CurrentRow {
  thread_id: string
  account_id: string
  source: string
  version: number
  value: string
  reason_code: string
  evidence_refs: string[]
  waiting_since: Date | null
  next_due_at: Date | null
  assessed_source_version: string
}

/** A worker has no HTTP request; the scope resolver reads exactly these two fields from one. */
export function workerScopeRequest(tenantId: string, principalId: string): FastifyRequest {
  return { tenantId, user: { id: principalId } } as unknown as FastifyRequest
}

function digest(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export interface PlanOptions {
  readonly now?: Date
  readonly timeZone?: string
  /**
   * Diagnostic only, for the read-only dry run: pretend the mailboxes are complete from the given
   * instant. It lets an operator see what the rules WOULD say while the mailboxes are behind. The
   * apply path refuses it, so it can never produce a stored assessment.
   */
  readonly assumeCoverageSince?: string
}

/** A message with the conversation it belongs to; the pure planner needs no other shape. */
export interface PlannedMessage extends RuleMessage {
  readonly threadId: string
}

/** One current assessment row, as the planner compares against it. */
export interface PlannedAssessment {
  readonly threadId: string
  readonly source: string
  readonly version: number
  readonly value: string
  readonly reasonCode: string
  readonly evidenceRefs: readonly string[]
  readonly waitingSince: string | null
  readonly nextDueAt: string | null
  readonly assessedSourceVersion: string
}

export interface PlanInput {
  readonly tenantId: string
  readonly principalId: string
  readonly contactId: string
  readonly timeZone: string
  readonly now: Date
  readonly mailCoverage: AuthorizedContactScope['mailCoverage']
  readonly threads: readonly ThreadRow[]
  /** Conversations in the authorized scope, including those beyond this run's bound. */
  readonly threadsTotal: number
  readonly messages: readonly PlannedMessage[]
  readonly current: readonly PlannedAssessment[]
  /** The coverage above was assumed rather than measured; the plan may never be written. */
  readonly diagnostic?: boolean
}

/**
 * The whole decision, without a database: run the rules per conversation, keep away from every
 * conversation a person has assessed by hand, and compare the result with what is stored.
 */
export function buildContactPlan(input: PlanInput): ContactPlan {
  const byThread = new Map<string, PlannedMessage[]>()
  for (const message of input.messages) {
    const list = byThread.get(message.threadId) ?? []
    list.push(message)
    byThread.set(message.threadId, list)
  }
  const counts = { us: 0, them: 0, none: 0, unknown: 0, manual: 0 }
  const plans: ThreadPlan[] = []
  for (const thread of input.threads) {
    const manual = input.current.find(
      (row) => row.threadId === thread.id && row.source === 'manual'
    )
    const rule = input.current.find(
      (row) => row.threadId === thread.id && row.source === WAITING_RULE_SOURCE
    )
    const threadMessages = byThread.get(thread.id) ?? []
    // A manual assessment always wins: the rules do not write next to it, and do not close it.
    if (manual) {
      counts.manual++
      plans.push({
        threadId: thread.id,
        accountId: thread.account_id,
        sourceVersion: thread.source_version,
        messageCount: threadMessages.length,
        outcome: null,
        action: 'skip_manual',
        currentVersion: manual.version,
        nextVersion: manual.version,
      })
      continue
    }
    const outcome = assessThreadByRule({
      threadId: thread.id,
      accountId: thread.account_id,
      sourceVersion: thread.source_version,
      principalId: input.principalId,
      contactId: input.contactId,
      mailCoverage: {
        quality: input.mailCoverage.quality,
        since: input.mailCoverage.since,
      },
      now: input.now.toISOString(),
      timeZone: input.timeZone,
      messages: threadMessages,
    })
    if (outcome.value === null) counts.unknown++
    else counts[outcome.value]++
    const currentVersion = rule?.version ?? 0
    const action: ThreadPlan['action'] =
      outcome.value === null
        ? rule
          ? 'close'
          : 'leave_unknown'
        : !rule
          ? 'insert'
          : sameOutcome(rule, outcome, thread.source_version)
            ? 'unchanged'
            : 'supersede'
    plans.push({
      threadId: thread.id,
      accountId: thread.account_id,
      sourceVersion: thread.source_version,
      messageCount: threadMessages.length,
      outcome,
      action,
      currentVersion,
      nextVersion:
        action === 'insert' || action === 'supersede' ? currentVersion + 1 : currentVersion,
    })
  }
  // Conversations beyond the per-run bound were never looked at: they are unknown, not none.
  const unreadThreads = Math.max(0, input.threadsTotal - input.threads.length)
  counts.unknown += unreadThreads
  const coverage: ContactPlan['coverage'] =
    input.mailCoverage.quality === 'unknown'
      ? 'unknown'
      : counts.unknown > 0 || input.mailCoverage.quality === 'partial'
        ? 'partial'
        : 'complete'
  const reasonCode =
    input.mailCoverage.quality !== 'complete_since'
      ? (input.mailCoverage.reasonCode ?? 'mail_coverage_incomplete')
      : unreadThreads > 0
        ? 'conversations_beyond_run_bound'
        : counts.unknown > 0
          ? 'conversations_not_decidable'
          : null
  const inputVersion = digest([
    WAITING_RULE_POLICY_VERSION,
    input.tenantId,
    input.principalId,
    input.contactId,
    input.timeZone,
    input.mailCoverage.quality,
    input.mailCoverage.since,
    input.threadsTotal,
    plans.map((plan) => [
      plan.threadId,
      plan.sourceVersion,
      plan.outcome?.value ?? null,
      plan.outcome?.reasonCode ?? null,
      [...(plan.outcome?.evidenceRefs ?? [])],
      plan.outcome?.waitingSince ?? null,
      plan.outcome?.nextDueAt ?? null,
      plan.action === 'skip_manual' ? 'manual' : 'rule',
    ]),
  ])
  return {
    tenantId: input.tenantId,
    principalId: input.principalId,
    contactId: input.contactId,
    timeZone: input.timeZone,
    assessedAt: input.now.toISOString(),
    policyVersion: WAITING_RULE_POLICY_VERSION,
    mailCoverage: input.mailCoverage,
    threadsTotal: input.threadsTotal,
    threadsRead: input.threads.length,
    threads: plans,
    counts,
    coverage,
    reasonCode,
    inputVersion,
    unchanged: plans.every(
      (plan) =>
        plan.action === 'unchanged' ||
        plan.action === 'leave_unknown' ||
        plan.action === 'skip_manual'
    ),
    diagnostic: input.diagnostic === true,
  }
}

export class WaitingAssessorService {
  constructor(private readonly db: Kysely<Database>) {}

  /** The principal's configured zone; working days are counted in it. UTC when none is set. */
  async resolveTimeZone(tenantId: string, principalId: string): Promise<string> {
    const row = (
      await sql<{ timezone: string | null }>`select timezone from calendar_settings
        where tenant_id = ${tenantId}::uuid and user_id = ${principalId}::uuid
        limit 1`.execute(this.db)
    ).rows[0]
    return safeTimeZone(row?.timezone ?? null)
  }

  /**
   * What a run would do for one contact, without writing anything. This is the whole decision:
   * `apply` only replays it inside a transaction.
   */
  async planContact(
    tenantId: string,
    principalId: string,
    contactId: string,
    options: PlanOptions = {}
  ): Promise<ContactPlan> {
    const now = options.now ?? new Date()
    const timeZone = options.timeZone ?? (await this.resolveTimeZone(tenantId, principalId))
    const scope = await resolveAuthorizedContactScope(
      this.db,
      workerScopeRequest(tenantId, principalId),
      contactId
    )
    const mailCoverage = options.assumeCoverageSince
      ? {
          ...scope.mailCoverage,
          quality: 'complete_since' as const,
          since: options.assumeCoverageSince,
        }
      : scope.mailCoverage
    // One snapshot for conversations, their messages and the assessments already stored, so the
    // plan is a statement about one consistent state of the mailbox.
    const { threads, messages, current } = await this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const found = await this.readThreads(trx, scope)
        const ids = found.rows.map((row) => row.id)
        return {
          threads: found,
          messages: ids.length ? await this.readMessages(trx, scope, ids) : [],
          current: ids.length ? await this.readCurrent(trx, scope, ids) : [],
        }
      })
    return buildContactPlan({
      tenantId,
      principalId,
      contactId,
      timeZone,
      now,
      mailCoverage,
      threads: threads.rows,
      threadsTotal: threads.total,
      messages: messages.map(toRuleMessageWithThread),
      current,
      diagnostic: options.assumeCoverageSince !== undefined,
    })
  }

  /**
   * Write the plan. Returns the number of rows inserted and closed; `0/0` for an unchanged plan.
   * The run record is always refreshed, so "when did SARA last look" stays true.
   */
  async applyPlan(plan: ContactPlan): Promise<{ inserted: number; closed: number }> {
    // A plan built on an assumed coverage says what the rules would conclude, not what the
    // sources prove. Writing it would store a direction nothing backs.
    if (plan.diagnostic) throw new WaitingAssessorDiagnosticPlanError()
    const schema = await readWaitingAssessorSchema(this.db)
    if (!schema.ready) throw new WaitingAssessorSchemaError(schema.missing)
    // Speaker attribution also depends on current roles, AI policy and newly imported originals,
    // not just email_thread.updated_at. Never apply a previously safe answer after those changed.
    const currentPlan = await this.planContact(plan.tenantId, plan.principalId, plan.contactId, {
      now: new Date(plan.assessedAt),
      timeZone: plan.timeZone,
    })
    if (currentPlan.inputVersion !== plan.inputVersion) throw new WaitingAssessorStalePlanError()
    return this.db.transaction().execute(async (trx) => {
      let inserted = 0
      let closed = 0
      for (const thread of plan.threads) {
        if (thread.action === 'supersede' || thread.action === 'close') {
          await sql`update contact_waiting_assessment set valid_until = now()
            where tenant_id = ${plan.tenantId}::uuid and principal_id = ${plan.principalId}::uuid
              and contact_id = ${plan.contactId}::uuid and account_id = ${thread.accountId}::uuid
              and thread_id = ${thread.threadId}::uuid and source = ${WAITING_RULE_SOURCE}
              and (valid_until is null or valid_until > now())`.execute(trx)
          closed++
        }
        if ((thread.action === 'supersede' || thread.action === 'insert') && thread.outcome) {
          await sql`insert into contact_waiting_assessment
            (tenant_id, principal_id, contact_id, account_id, thread_id, source, version,
             source_version, assessed_source_version, value, reason_code, evidence_refs,
             owner_ref, waiting_since, next_due_at, valid_from, valid_until)
            values (${plan.tenantId}::uuid, ${plan.principalId}::uuid, ${plan.contactId}::uuid,
              ${thread.accountId}::uuid, ${thread.threadId}::uuid, ${WAITING_RULE_SOURCE},
              ${thread.nextVersion}, ${thread.sourceVersion}, ${thread.sourceVersion},
              ${thread.outcome.value}, ${thread.outcome.reasonCode},
              ${JSON.stringify([...thread.outcome.evidenceRefs])}::jsonb,
              ${thread.outcome.ownerRef}, ${thread.outcome.waitingSince}::timestamptz,
              ${thread.outcome.nextDueAt}::timestamptz, now(), null)`.execute(trx)
          inserted++
        }
      }
      await sql`insert into contact_waiting_assessment_run
        (tenant_id, principal_id, contact_id, policy_version, assessed_at, coverage,
         threads_total, threads_decided, threads_manual, threads_unknown, input_version,
         reason_code, time_zone)
        values (${plan.tenantId}::uuid, ${plan.principalId}::uuid, ${plan.contactId}::uuid,
          ${plan.policyVersion}, ${plan.assessedAt}::timestamptz, ${plan.coverage},
          ${plan.threadsTotal}, ${plan.counts.us + plan.counts.them + plan.counts.none},
          ${plan.counts.manual}, ${plan.counts.unknown}, ${plan.inputVersion},
          ${plan.reasonCode}, ${plan.timeZone})
        on conflict (tenant_id, principal_id, contact_id, policy_version) do update set
          assessed_at = excluded.assessed_at, coverage = excluded.coverage,
          threads_total = excluded.threads_total, threads_decided = excluded.threads_decided,
          threads_manual = excluded.threads_manual, threads_unknown = excluded.threads_unknown,
          input_version = excluded.input_version, reason_code = excluded.reason_code,
          time_zone = excluded.time_zone`.execute(trx)
      return { inserted, closed }
    })
  }

  /** Contacts of this principal that are worth a look, least recently assessed first. */
  async discoverContacts(tenantId: string, principalId: string, limit: number): Promise<string[]> {
    const runTable = (
      await sql<{ present: boolean }>`select to_regclass('public.contact_waiting_assessment_run')
        is not null as present`.execute(this.db)
    ).rows[0]?.present
    const ordering = runTable
      ? sql`left join public.contact_waiting_assessment_run r
          on r.tenant_id = p.tenant_id and r.principal_id = ${principalId}::uuid
            and r.contact_id = p.id and r.policy_version = ${WAITING_RULE_POLICY_VERSION}`
      : sql`left join (select null::uuid as contact_id, null::timestamptz as assessed_at) r on false`
    return (
      await sql<{ id: string }>`with own_address as (
          select address from (
            select lower(nullif(btrim(account_email), '')) as address from public.integration_account
            where tenant_id = ${tenantId}::uuid and user_id = ${principalId}::uuid
              and status = 'active'
            union all
            select lower(nullif(btrim(email), '')) from public.user_profiles
            where tenant_id = ${tenantId}::uuid and user_id = ${principalId}::uuid
          ) own where address is not null
        )
        select p.id
        from contact p
        ${ordering}
        cross join lateral (
          select array_agg(distinct value) as addresses from (
            select lower(nullif(btrim(entry.value #>> '{}'), '')) as value
            from jsonb_array_elements(
              case when jsonb_typeof(p.contacts->'emails') = 'array'
                then p.contacts->'emails' else '[]'::jsonb end
              || jsonb_build_array(to_jsonb(p.contacts->>'email'))
            ) entry(value)
            union all
            select point.value_norm
            from public.contact_channel_link link
            join public.contact_point point on point.id = link.contact_point_id
              and point.tenant_id = link.tenant_id
            where link.tenant_id = p.tenant_id and link.person_id = p.id and link.type = 'email'
          ) address where value is not null
        ) contact_address
        where p.tenant_id = ${tenantId}::uuid and p.deleted_at is null
          and p.metadata->>'merged_into_contact_id' is null
          and contact_address.addresses is not null
          -- The principal's own contact card is not a correspondence partner: every message they
          -- ever sent would be "their" conversation, and nobody waits on themselves.
          and not exists (
            select 1 from own_address
            where own_address.address = any (contact_address.addresses)
          )
        order by r.assessed_at asc nulls first, p.id asc
        limit ${Math.max(1, Math.min(limit, 500))}`.execute(this.db)
    ).rows.map((row) => row.id)
  }

  private async readThreads(
    trx: Kysely<Database>,
    scope: AuthorizedContactScope
  ): Promise<{ rows: ThreadRow[]; total: number }> {
    const predicate = scopedMessagePredicate(
      scope,
      normalizeCommunicationQuery({ section: 'messages', limit: 25 })
    )
    // The newest conversations, PLUS every conversation that already carries a rule assessment.
    // Without the second set, a busy contact could push an assessed conversation out of the
    // window, and its stored "waiting on us" would freeze there after the question was answered.
    const rows = (
      await sql<ThreadRow & { total: string }>`
        with scoped as (
          select distinct et.id, et.source_account_id as account_id,
            et.updated_at::text as source_version, et.updated_at
          from email_thread et join email_message em on em.thread_id = et.id
          where et.tenant_id = ${scope.tenantId}::uuid and et.user_id = ${scope.principalId}::uuid
            and et.deleted_at is null and et.source_account_id = em.source_account_id
            and ${predicate}
        ), assessed as (
          select distinct thread_id from contact_waiting_assessment
          where tenant_id = ${scope.tenantId}::uuid
            and principal_id = ${scope.principalId}::uuid
            and contact_id = ${scope.contactId}::uuid
            and source = ${WAITING_RULE_SOURCE}
            and (valid_until is null or valid_until > now())
        ), ranked as (
          select scoped.*, (assessed.thread_id is not null) as has_assessment,
            row_number() over (order by scoped.updated_at desc, scoped.id asc) as rank
          from scoped left join assessed on assessed.thread_id = scoped.id
        )
        select id, account_id, source_version, (select count(*)::text from scoped) as total
        from ranked
        where rank <= ${MAX_THREADS_PER_CONTACT} or has_assessment
        order by has_assessment desc, updated_at desc, id asc
        limit ${MAX_THREADS_PER_CONTACT * 2}`.execute(trx)
    ).rows
    return {
      rows: rows.map(({ id, account_id, source_version }) => ({ id, account_id, source_version })),
      total: Number(rows[0]?.total ?? 0),
    }
  }

  private async readMessages(
    trx: Kysely<Database>,
    scope: AuthorizedContactScope,
    threadIds: readonly string[]
  ): Promise<MessageRow[]> {
    const predicate = scopedMessagePredicate(
      scope,
      normalizeCommunicationQuery({ section: 'messages', limit: 25 })
    )
    const direction = scopedMessageDirection(scope)
    const headers = sql`(
      select jsonb_object_agg(lower(header.value->>'name'), header.value->>'value')
      from jsonb_array_elements(
        case when jsonb_typeof(em.raw_headers) = 'array' then em.raw_headers else '[]'::jsonb end
      ) header(value)
      where lower(header.value->>'name') in (${sql.join(
        HEADERS_OF_INTEREST.map((name) => sql`${name}`)
      )})
    )`
    const rows = (
      await sql<MessageRow>`select id, thread_id, occurred_at, direction, subject, body_text,
        body_html, from_email_norm, from_name, is_auto_generated, headers,
        source_account_id, source_provider, source_object_id, in_reply_to, "references",
        sent_at, received_at, ingested_at, speaker_allowed from (
          select em.id, em.thread_id, coalesce(em.sent_at, em.received_at) as occurred_at,
            ${direction} as direction, em.subject,
            em.body_text, em.body_html, em.from_email_norm, em.from_name,
            em.source_account_id, em.source_provider, em.source_object_id, em.in_reply_to,
            em.references, em.sent_at, em.received_at, em.ingested_at,
            (${emailMessageAiUsablePredicate('em')}
              AND ${mailboxProcessingSourcePredicate({ tenantId: 'em.tenant_id', ownerUserId: 'em.user_id', sourceAccountId: 'em.source_account_id' }, scope.principalId, false)}
              AND NOT EXISTS (SELECT 1 FROM integration_account a WHERE a.tenant_id=em.tenant_id
                AND a.id=em.source_account_id AND a.deleted_at IS NOT NULL)
              AND NOT EXISTS (SELECT 1 FROM email_thread t WHERE t.tenant_id=em.tenant_id
                AND t.id=em.thread_id AND t.deleted_at IS NOT NULL)
              AND NOT EXISTS (SELECT 1 FROM object_ref o WHERE o.tenant_id=em.tenant_id
                AND o.object_type='email_thread' AND o.object_id=em.thread_id
                AND (o.no_ai_usage OR o.deleted_at IS NOT NULL))) AS speaker_allowed,
            coalesce(em.is_auto_generated, false) as is_auto_generated,
            ${headers} as headers,
            row_number() over (partition by em.thread_id
              order by coalesce(em.sent_at, em.received_at) desc, em.id desc) as rank
          from email_message em
          where ${predicate}
            and em.thread_id in (${sql.join(threadIds.map((id) => sql`${id}::uuid`))})
        ) ranked where rank <= ${MAX_MESSAGES_PER_THREAD}
        order by thread_id, occurred_at asc, id asc`.execute(trx)
    ).rows
    const service = new EmailMessageSpeakerViewService({ use: 'processing', db: trx })
    const hasStorage = (
      await sql<{ ready: boolean }>`SELECT
      to_regclass('public.email_message_speaker_view') IS NOT NULL AND
      to_regclass('public.email_message_segment') IS NOT NULL AS ready`.execute(trx)
    ).rows[0]?.ready
    for (const row of rows) {
      row.speakerUnavailable = true
      if (!row.speaker_allowed || (!row.body_html?.trim() && !row.body_text?.trim())) continue
      const source = {
        tenantId: scope.tenantId,
        userId: scope.principalId,
        sourceAccountId: row.source_account_id,
      }
      const { originals, addressRoles } = await service.loadOriginals({
        ...source,
        provider: row.source_provider,
        sourceObjectId: row.source_object_id,
        threadId: row.thread_id,
        inReplyTo: row.in_reply_to,
        references: row.references ?? [],
        sentAt: row.sent_at,
        receivedAt: row.received_at,
        ingestedAt: row.ingested_at,
      })
      const sender = row.from_email_norm?.trim().toLowerCase()
      row.senderRole = !sender ? null : addressRoles.get(sender) === 'own' ? 'me' : 'counterpart'
      if (
        !row.senderRole ||
        (row.direction === 'outbound' && row.senderRole !== 'me') ||
        (row.direction === 'inbound' && row.senderRole !== 'counterpart')
      )
        continue
      // Reparse against today's admitted originals: a late import can change an unchanged raw mail.
      const fresh = projectEmailSpeakerView(
        segmentEmail({
          bodyHtml: row.body_html,
          bodyText: row.body_text,
          from: { email: row.from_email_norm, name: row.from_name },
          sentAt: row.sent_at?.toISOString() ?? null,
          originals,
        }),
        { addressRoles }
      )
      const stored = hasStorage
        ? await service.readCurrent({
            ...source,
            emailId: row.id,
            segmentsVersion: EMAIL_SEGMENTS_VERSION,
          })
        : null
      const meaning = (segments: NonNullable<RuleMessage['speakerSegments']>) =>
        JSON.stringify(
          segments.map((s) => [
            s.kind,
            s.text,
            s.author.email,
            s.author.role,
            s.confidence,
            s.quoted,
          ])
        )
      row.speakerSegments =
        stored &&
        validateEmailSpeakerView(stored) &&
        meaning(stored.segments) === meaning(fresh.segments)
          ? stored.segments
          : fresh.segments
      row.speakerUnavailable = false
    }
    return rows
  }

  private async readCurrent(
    trx: Kysely<Database>,
    scope: AuthorizedContactScope,
    threadIds: readonly string[]
  ): Promise<PlannedAssessment[]> {
    const rows = (
      await sql<CurrentRow>`select thread_id, account_id, source, version, value, reason_code,
        evidence_refs, waiting_since, next_due_at, assessed_source_version
        from contact_waiting_assessment
        where tenant_id = ${scope.tenantId}::uuid and principal_id = ${scope.principalId}::uuid
          and contact_id = ${scope.contactId}::uuid
          and thread_id in (${sql.join(threadIds.map((id) => sql`${id}::uuid`))})
          and (valid_until is null or valid_until > now())
        order by version desc`.execute(trx)
    ).rows
    return rows.map((row) => ({
      threadId: row.thread_id,
      source: row.source,
      version: row.version,
      value: row.value,
      reasonCode: row.reason_code,
      evidenceRefs: row.evidence_refs ?? [],
      waitingSince: row.waiting_since?.toISOString() ?? null,
      nextDueAt: row.next_due_at?.toISOString() ?? null,
      assessedSourceVersion: row.assessed_source_version,
    }))
  }
}

export class WaitingAssessorStalePlanError extends Error {
  constructor() {
    super('waiting plan changed; replan before applying')
  }
}

export class WaitingAssessorDiagnosticPlanError extends Error {
  constructor() {
    super('a diagnostic waiting plan (assumed mail coverage) must never be written')
  }
}

export class WaitingAssessorSchemaError extends Error {
  constructor(readonly missing: readonly string[]) {
    super(`contacts waiting assessor schema not applied: ${missing.join(', ')}`)
  }
}

function sameOutcome(row: PlannedAssessment, outcome: RuleOutcome, sourceVersion: string): boolean {
  return (
    row.value === outcome.value &&
    row.reasonCode === outcome.reasonCode &&
    row.assessedSourceVersion === sourceVersion &&
    row.waitingSince === outcome.waitingSince &&
    row.nextDueAt === outcome.nextDueAt &&
    JSON.stringify([...(row.evidenceRefs ?? [])]) === JSON.stringify([...outcome.evidenceRefs])
  )
}

function toRuleMessageWithThread(row: MessageRow): PlannedMessage {
  return { ...toRuleMessage(row), threadId: row.thread_id }
}

function toRuleMessage(row: MessageRow): RuleMessage {
  const direction: RuleDirection =
    row.direction === 'inbound' ? 'inbound' : row.direction === 'outbound' ? 'outbound' : 'other'
  return {
    id: row.id,
    occurredAt: row.occurred_at.toISOString(),
    direction,
    subject: row.subject,
    bodyText: row.body_text,
    bodyHtml: row.body_html,
    speakerSegments: row.speakerSegments,
    speakerUnavailable: row.speakerUnavailable,
    senderRole: row.senderRole,
    fromAddress: row.from_email_norm,
    isAutoGenerated: row.is_auto_generated === true,
    headers: row.headers ?? {},
  }
}
