import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import {
  normalizeCommunicationQuery,
  scopedMessagePredicate,
} from '../read/query/communicationQuery'
import {
  resolveAuthorizedContactScope,
  type AuthorizedContactScope,
} from '../read/scope/AuthorizedContactScope'
import {
  assessWaiting,
  type WaitingEvidence,
  type WaitingSource,
  type WaitingValue,
} from './assessment'

export class WaitingWriteError extends Error {
  constructor(
    readonly code: 'invalid_evidence' | 'version_conflict' | 'thread_not_found' | 'source_unknown'
  ) {
    super(code)
  }
}

interface ThreadRow {
  id: string
  account_id: string
  source_version: string
  last_sender: string | null
}
interface EvidenceRow {
  thread_id: string
  account_id: string
  source_version: string
  value: WaitingValue
  reason_code: string
  evidence_refs: string[]
  owner_ref: string | null
  waiting_since: Date | null
  next_due_at: Date | null
  source: WaitingSource
  version: number
  valid_from: Date
  valid_until: Date | null
  assessed_source_version: string
}

/** Uses the W02 assessment relation; the release must apply its migration before route activation. */
export class ContactWaitingService {
  constructor(private readonly db: Kysely<Database>) {}

  async read(
    request: FastifyRequest,
    contactId: string,
    selection: {
      accountIds?: readonly string[]
      addressIds?: readonly string[]
    } = {},
    evaluatedAt = new Date(),
    /**
     * The caller's already resolved scope. The overview read resolves it once and hands it down;
     * without this the same four tables are read again for every reader it fans out to.
     */
    resolvedScope?: AuthorizedContactScope
  ) {
    const scope =
      resolvedScope ?? (await resolveAuthorizedContactScope(this.db, request, contactId, selection))
    if (!scope.sourceKnown)
      return {
        scope,
        assessment: assessWaiting({
          principalId: scope.principalId,
          accountIds: scope.accountIds,
          threads: [],
          evidence: [],
          coverage: 'unknown',
          evaluatedAt: evaluatedAt.toISOString(),
        }),
      }
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        // Both source rows and assessments are observed in the same snapshot.
        const threads = await this.threadsInTransaction(trx, scope)
        const ids = threads.map((thread) => thread.id)
        const evidence = ids.length
          ? (
              await sql<EvidenceRow>`select thread_id, account_id,
        source_version, value, reason_code, evidence_refs, owner_ref, waiting_since, next_due_at,
        source, version, valid_from, valid_until, assessed_source_version
        from contact_waiting_assessment where tenant_id = ${scope.tenantId}::uuid
        and principal_id = ${scope.principalId}::uuid and contact_id = ${scope.contactId}::uuid
        and thread_id in (${sql.join(ids.map((id) => sql`${id}::uuid`))})
        and account_id in (${sql.join(scope.accountIds.map((id) => sql`${id}::uuid`))})`.execute(
                trx
              )
            ).rows
          : []
        return {
          scope,
          assessment: assessWaiting({
            principalId: scope.principalId,
            accountIds: scope.accountIds,
            coverage: scope.sourceCoverage,
            evaluatedAt: evaluatedAt.toISOString(),
            threads: threads.map((thread) => ({
              id: thread.id,
              accountId: thread.account_id,
              sourceVersion: thread.source_version,
              lastSender: null,
            })),
            evidence: evidence.map(
              (row): WaitingEvidence => ({
                threadId: row.thread_id,
                accountId: row.account_id,
                sourceVersion: row.source_version,
                value: row.value,
                reasonCode: row.reason_code,
                evidenceRefs: row.evidence_refs,
                ownerRef: row.owner_ref,
                waitingSince: row.waiting_since?.toISOString() ?? null,
                nextDueAt: row.next_due_at?.toISOString() ?? null,
                source: row.source,
                version: row.version,
                validFrom: row.valid_from.toISOString(),
                validUntil: row.valid_until?.toISOString() ?? null,
                assessedSourceVersion: row.assessed_source_version,
              })
            ),
          }),
        }
      })
  }

  private async threadsInTransaction(trx: Kysely<Database>, scope: AuthorizedContactScope) {
    const predicate = scopedMessagePredicate(
      scope,
      normalizeCommunicationQuery({ section: 'messages', limit: 25 })
    )
    return (
      await sql<ThreadRow>`select distinct et.id, et.source_account_id as account_id,
      et.updated_at::text as source_version, et.last_sender
      from email_thread et join email_message em on em.thread_id = et.id
      where et.tenant_id = ${scope.tenantId}::uuid and et.user_id = ${scope.principalId}::uuid
        and et.deleted_at is null and et.source_account_id = em.source_account_id
        and ${predicate}`.execute(trx)
    ).rows
  }

  async writeManual(
    request: FastifyRequest,
    contactId: string,
    input: {
      threadId: string
      accountId: string
      value: WaitingValue
      ownerRef: string | null
      reasonCode: string
      evidenceMessageIds: readonly string[]
      expectedVersion: number
      validUntil: string | null
      waitingSince: string | null
      nextDueAt: string | null
    }
  ) {
    const scope = await resolveAuthorizedContactScope(this.db, request, contactId, {
      accountIds: [input.accountId],
    })
    if (!scope.sourceKnown) throw new WaitingWriteError('source_unknown')
    if (
      !input.evidenceMessageIds.length ||
      (input.value === 'none' && input.ownerRef !== null) ||
      (input.value === 'us' && input.ownerRef !== scope.principalId) ||
      (input.value === 'them' && input.ownerRef !== `contact:${scope.contactId}`)
    ) {
      throw new WaitingWriteError('invalid_evidence')
    }
    return this.db.transaction().execute(async (trx) => {
      const threads = await this.threadsInTransaction(trx, scope)
      const thread = threads.find(
        (row) => row.id === input.threadId && row.account_id === input.accountId
      )
      if (!thread) throw new WaitingWriteError('thread_not_found')
      const predicate = scopedMessagePredicate(
        scope,
        normalizeCommunicationQuery({ section: 'messages', limit: 25 })
      )
      const refs = [...new Set(input.evidenceMessageIds)].sort()
      const checked = (
        await sql<{ id: string }>`select em.id from email_message em where ${predicate}
        and em.thread_id = ${input.threadId}::uuid
        and em.id in (${sql.join(refs.map((id) => sql`${id}::uuid`))})`.execute(trx)
      ).rows
      if (checked.length !== refs.length) throw new WaitingWriteError('invalid_evidence')
      const head =
        (
          await sql<{ version: number }>`select version from contact_waiting_assessment
        where tenant_id = ${scope.tenantId}::uuid and principal_id = ${scope.principalId}::uuid
        and contact_id = ${scope.contactId}::uuid and account_id = ${input.accountId}::uuid
        and thread_id = ${input.threadId}::uuid and source = 'manual'
        order by version desc limit 1`.execute(trx)
        ).rows[0]?.version ?? 0
      if (head !== input.expectedVersion) throw new WaitingWriteError('version_conflict')
      const version = head + 1
      await sql`update contact_waiting_assessment set valid_until = now()
        where tenant_id = ${scope.tenantId}::uuid and principal_id = ${scope.principalId}::uuid
        and contact_id = ${scope.contactId}::uuid and account_id = ${input.accountId}::uuid
        and thread_id = ${input.threadId}::uuid and source = 'manual'
        and (valid_until is null or valid_until > now())`.execute(trx)
      // A unique key on (tenant, principal, contact, account, thread, source, version)
      // rejects a concurrent writer that observed the same expectedVersion.
      await sql`insert into contact_waiting_assessment
        (tenant_id, principal_id, contact_id, account_id, thread_id, source, version,
         source_version, assessed_source_version, value, reason_code, evidence_refs,
         owner_ref, waiting_since, next_due_at, valid_from, valid_until)
        values (${scope.tenantId}::uuid, ${scope.principalId}::uuid, ${scope.contactId}::uuid,
          ${input.accountId}::uuid, ${input.threadId}::uuid, 'manual', ${version},
          ${thread.source_version}, ${thread.source_version}, ${input.value}, ${input.reasonCode},
          ${JSON.stringify(refs.map((id) => `email_message:${id}`))}::jsonb,
          ${input.ownerRef}, ${input.waitingSince}::timestamptz, ${input.nextDueAt}::timestamptz,
          now(), ${input.validUntil}::timestamptz)`.execute(trx)
      return {
        version,
        sourceVersion: thread.source_version,
        evidenceRefs: refs.map((id) => `email_message:${id}`),
      }
    })
  }
}
