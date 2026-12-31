import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../../config/database'
import { needsAttention, type AttentionCandidate } from '../../attention/assessment'
import { ContactWaitingService } from '../../attention/ContactWaitingService'
import { ContactScopeError, type AuthorizedContactScope } from '../scope/AuthorizedContactScope'
import type { OverviewSource } from './types'

/**
 * One thing that needs the person looking at this contact.
 *
 * `derivedBy` and `reasonCode` carry SARA's reasoning to the reader: `rule_v1` plus
 * `rule_v1.inbound_request_overdue` plus `waitingSince` plus a `pattern:` source ref is the whole
 * "which message, when, which rule". The browser turns those codes into words; Core states facts.
 */
export interface ContactAttentionItem {
  readonly id: string
  readonly code: string
  readonly evidenceHref: string | null
  readonly ownerRef: string | null
  readonly action: { code: string; targetRef: string; href: string } | null
  /** Who stated it: a person (`manual`), a canonical status, or the rule assessor (`rule_v1`). */
  readonly derivedBy?: 'manual' | 'canonical' | 'rule_v1' | null
  readonly reasonCode?: string | null
  /** When the obligation started (the deciding message's time for a rule assessment). */
  readonly waitingSince?: string | null
  readonly dueAt?: string | null
  /** `email_message:<id>` and `pattern:<id>` refs behind the statement. */
  readonly sourceRefs?: readonly string[]
}

export interface ContactAttentionReader {
  read(
    request: FastifyRequest,
    contactId: string,
    /** The caller's resolved scope, so the overview read does not resolve it a second time. */
    resolvedScope?: AuthorizedContactScope
  ): Promise<OverviewSource<readonly ContactAttentionItem[]>>
}

/** An own, open, dated obligation on this contact that is not a mail thread. */
export interface AttentionTaskSource {
  read(
    tenantId: string,
    principalId: string,
    contactId: string,
    now: Date
  ): Promise<{ candidates: readonly AttentionCandidate[]; quality: 'complete' | 'unknown' }>
}

interface DueTaskRow {
  id: string
  title: string
  due_date: Date | null
  created_at: Date
  status: string
}

/**
 * Tasks on this contact that are open, assigned to this principal and due no later than today.
 *
 * C024 allows only the user's OWN due work into "What needs you", so a task without an assignee,
 * or one assigned to somebody else, never appears — a task nobody owns is not evidence that this
 * person must act. A task without a due date is real work but not a dated obligation;
 * `needsAttention` drops it, and the Work card keeps showing it.
 */
export class DueContactTaskSource implements AttentionTaskSource {
  constructor(private readonly db: Kysely<Database>) {}

  async read(tenantId: string, principalId: string, contactId: string, now: Date) {
    try {
      const rows = (
        await sql<DueTaskRow>`select t.id, t.title, t.due_date, t.created_at, t.status
          from task t
          join user_profiles up on up.id = t.assignee_user_profile_id
            and up.tenant_id = t.tenant_id
          where t.tenant_id = ${tenantId}::uuid and t.deleted_at is null
            and t.person_id = ${contactId}::uuid
            and up.user_id = ${principalId}::uuid
            and t.status not in ('done', 'completed', 'cancelled', 'archived')
            and t.due_date is not null and t.due_date <= ${now.toISOString()}::timestamptz
          order by t.due_date asc, t.created_at asc, t.id asc
          limit 20`.execute(this.db)
      ).rows
      return {
        quality: 'complete' as const,
        candidates: rows.map(
          (row): AttentionCandidate => ({
            id: `task:${row.id}`,
            reason: 'due_task',
            priority: 10,
            ownerRef: principalId,
            dueAt: row.due_date?.toISOString() ?? null,
            createdAt: row.created_at.toISOString(),
            evidenceRefs: [`task:${row.id}`],
            action: { type: 'open_task', target: `task:${row.id}` },
            lifecycle: 'open',
            scope: { tenantId, contactId, principalId },
          })
        ),
      }
    } catch {
      // A missing or changed task relation must not make the whole card fail; it makes the
      // non-mail part of "What needs you" unknown, which the response says.
      return { quality: 'unknown' as const, candidates: [] }
    }
  }
}

export class W02ContactAttentionReader implements ContactAttentionReader {
  constructor(
    private readonly waiting: ContactWaitingService,
    private readonly tasks: AttentionTaskSource | null = null
  ) {}

  async read(
    request: FastifyRequest,
    contactId: string,
    resolvedScope?: AuthorizedContactScope
  ): Promise<OverviewSource<readonly ContactAttentionItem[]>> {
    try {
      const now = new Date()
      const result = await this.waiting.read(request, contactId, {}, now, resolvedScope)
      const assessment = result.assessment
      const items: ContactAttentionItem[] = []
      if (assessment.value === 'us' || assessment.value === 'them') {
        items.push({
          id: `waiting:${contactId}:${assessment.value}`,
          code: `waiting_for_${assessment.value}`,
          evidenceHref: `/api/contacts/${contactId}/waiting-assessments`,
          ownerRef:
            assessment.value === 'us' ? assessment.perspective.actorRef : `contact:${contactId}`,
          action:
            assessment.value === 'us'
              ? {
                  code: 'review_waiting',
                  targetRef: `contact:${contactId}`,
                  href: `/contacts/${contactId}?tab=communication`,
                }
              : null,
          derivedBy: assessment.source,
          reasonCode: assessment.reasonCode,
          waitingSince: assessment.waitingSince,
          dueAt: assessment.nextDueAt,
          sourceRefs: assessment.evidenceRefs,
        })
      }
      // W02-A2-T04 / C024: an overdue own commitment belongs in "What needs you"; the shared
      // `needsAttention` gate decides that, not this reader.
      const taskResult = this.tasks
        ? await this.tasks.read(result.scope.tenantId, result.scope.principalId, contactId, now)
        : { candidates: [] as readonly AttentionCandidate[], quality: 'unknown' as const }
      for (const candidate of needsAttention(taskResult.candidates, {
        tenantId: result.scope.tenantId,
        contactId,
        principalId: result.scope.principalId,
      })) {
        const taskId = candidate.id.slice('task:'.length)
        items.push({
          id: candidate.id,
          code: 'due_task',
          evidenceHref: `/tasks/${encodeURIComponent(taskId)}`,
          ownerRef: candidate.ownerRef,
          action: {
            code: 'open_task',
            targetRef: candidate.id,
            href: `/tasks/${encodeURIComponent(taskId)}`,
          },
          derivedBy: 'canonical',
          reasonCode: 'task_due',
          waitingSince: null,
          dueAt: candidate.dueAt,
          sourceRefs: candidate.evidenceRefs,
        })
      }
      // The card is complete only when BOTH of its sources are: an unknown waiting state or an
      // unreadable task relation must not turn an empty card into "nothing needs you".
      const quality =
        assessment.quality === 'complete' && taskResult.quality === 'complete'
          ? ('complete' as const)
          : assessment.quality === 'unknown' || taskResult.quality === 'unknown'
            ? ('unknown' as const)
            : ('partial' as const)
      return {
        source: 'contact_waiting_assessment',
        quality,
        reasonCodes:
          quality === 'complete'
            ? []
            : [
                ...(assessment.quality === 'complete'
                  ? []
                  : [assessment.reasonCode ?? 'assessment_incomplete']),
                ...(taskResult.quality === 'complete' ? [] : ['task_source_unavailable']),
              ],
        generatedAt: null,
        sourceWatermark: null,
        projectionVersion: assessment.inputVersion,
        data: items,
      }
    } catch (error) {
      if (error instanceof ContactScopeError && error.code === 'not_found') throw error
      return {
        source: 'contact_waiting_assessment',
        quality: 'unknown',
        reasonCodes: ['waiting_assessment_unavailable'],
        generatedAt: null,
        sourceWatermark: null,
        projectionVersion: null,
        data: null,
      }
    }
  }
}
