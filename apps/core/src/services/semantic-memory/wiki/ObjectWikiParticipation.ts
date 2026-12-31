import type { WikiOmissionReason, WikiParticipationCensus } from '@sara/contracts'

import {
  OBJECT_WIKI_MAX_PARTICIPANT_THREADS,
  type ObjectWikiSubject,
} from './ObjectWikiProjectionContracts'

/**
 * Which threads a subject takes part in, which of them the page can actually read, and the census
 * that reports the difference — one closed question with its own module.
 *
 * Split out of `ObjectWikiInputAssembler` for the reason `ObjectWikiAdmission` was split out of it
 * and `ObjectWikiSectionMap`/`ObjectWikiAboutSubject` out of `ObjectWikiProjectionContracts`: the
 * semantic-memory architecture fence bounds every member at <600 physical lines, and the
 * completeness accounting pushed the assembler to 693. This question is
 * separable — it needs the resolver's answer and the subject's own ref, and nothing else about the
 * page: not a unit, not a citation, not a vocabulary. Nothing here imports the rest of the wiki
 * beyond one budget constant and the subject type, so the dependency runs one way.
 *
 * The module owns the whole participation vocabulary rather than half of it. Splitting the census
 * away from the shape it counts is what created the defect the census exists to fix: an exclusion
 * that happens upstream of the accounting is invisible to it. Resolver port, exclusion classes,
 * read plan and census sit together so a new exclusion class cannot be added without passing the
 * function that counts it.
 */

/**
 * Resolves the threads a subject participates in whose units the page must include (owner decision
 * ALL atomic units from threads the contact participates in,
 * with no attribution filtering beyond the ephemeral-label exclusions). Returns the `object_ref`
 * ids of unit-bearing threads, newest knowledge first; the production implementation resolves
 * contacts through `thread_participant` (the canonical email-thread participation table) and
 * returns nothing for subjects without a participation model. A port rather than SQL here so the
 * wiki keeps its type-only Atomic Units coupling; the composition root injects the Kysely
 * implementation.
 */
export interface ObjectWikiParticipantThreadResolver {
  resolveThreadRefs(input: {
    readonly tenantId: string
    readonly subject: ObjectWikiSubject
  }): Promise<ObjectWikiParticipantThreads>
}

/**
 * Resolves the addresses the page subject posts from (`WikiSubjectIdentity`).
 *
 * Its own port rather than a second method on `ObjectWikiParticipantThreadResolver`, although the
 * production class implements both and the composition root passes one instance: a consumer that
 * only needs to know who a statement is about must not be made to depend on the thread-planning
 * shape, and this one is optional where that one is not.
 *
 * It lives HERE because it asks `thread_participant` the second question about the same row.
 * `resolveThreadRefs` reads `contact_id -> thread_id`; this reads `contact_id -> email_norm`. The
 * link table that is supposed to carry that identity, `email_contact_link`, holds 21 rows in the
 * whole tenant and none for the 158 messages that produced units (measured 2026-09-08), so the
 * participation table is where a contact's addresses are actually canonical.
 *
 * Optional on the service, so a composition without it keeps working: the page then reports
 * `unresolved` rather than guessing who a statement is about.
 */
export interface ObjectWikiSubjectAddressResolver {
  resolveSubjectAddresses(input: {
    readonly tenantId: string
    readonly subject: ObjectWikiSubject
  }): Promise<readonly string[]>
}

/**
 * Everything the resolver found, split into what the page can read and what it cannot — never
 * only the first half.
 *
 * The resolver used to return the readable refs alone. A thread carrying no atomic unit was
 * dropped by its `EXISTS` preselect, and a thread with no `object_ref` row by its join, so neither
 * class ever reached the accounting that decides `coverage.complete`: the page was honest about
 * what it had been handed and blind to what had been taken away before it. Measured 2026-09-08 in
 * the owner tenant, one contact page covered 1 of her 194 participating threads and reported
 * itself complete. `excluded` is the other 193, by reason, so the page can say so.
 */
export interface ObjectWikiParticipantThreads {
  /** Threads whose units the page will read, newest knowledge first. */
  readonly refs: readonly string[]
  /** Participating threads that never entered the candidate set, grouped by why. */
  readonly excluded: ReadonlyArray<{
    readonly reason: ObjectWikiParticipantExclusionReason
    /** `object_ref` ids where the thread has one, otherwise the thread's own id. */
    readonly ids: readonly string[]
  }>
}

/**
 * Why a participating thread never became a candidate. Both are exclusions the page must disclose,
 * and neither is a defect this module may repair: `participant_thread_without_units` is the email
 * extraction fence seen from the page's side, and
 * `participant_thread_unresolved` is a thread the object layer has no reference for.
 */
export type ObjectWikiParticipantExclusionReason = Extract<
  WikiOmissionReason,
  'participant_thread_without_units' | 'participant_thread_unresolved'
>

/** A resolver-shaped nothing, for subjects and compositions without a participation model. */
export const NO_PARTICIPANT_THREADS: ObjectWikiParticipantThreads = Object.freeze({
  refs: [],
  excluded: [],
})

/**
 * What the read will do about participation, decided before a single thread is read.
 *
 * `considered` is the denominator `coverage.complete` never had: every distinct thread the subject
 * takes part in, whether or not this page can see into it, counted once the subject's own ref is
 * out of the way.
 */
export interface ObjectWikiParticipationPlan {
  /** The threads to read, after de-duplication and the per-page budget. */
  readonly included: readonly string[]
  /**
   * The disclosures this plan owes, in the order they must be recorded — the budget cut first,
   * then the resolver's exclusion classes in the order it reported them, because that order is
   * the order the page's `omitted` list comes out in.
   */
  readonly omissions: ReadonlyArray<{
    readonly reason: WikiOmissionReason
    readonly thread_ref_ids: readonly string[]
  }>
  /** Every participating thread the subject has, readable or not. */
  readonly considered: number
}

/**
 * The plan, from the resolver's answer alone.
 *
 * The subject's own ref is filtered out of BOTH halves: a page never counts itself as one of its
 * own participating threads, and an excluded id that happens to be the subject would otherwise
 * inflate the denominator with material the page did in fact read.
 *
 * Excluded ids are counted as the resolver grouped them, without de-duplication across classes: a
 * thread is unresolved or unit-less, not both, and collapsing the two would hide a resolver that
 * started reporting one thread twice.
 */
export function planObjectWikiParticipation(
  participantThreads: ObjectWikiParticipantThreads,
  subjectRefId: string
): ObjectWikiParticipationPlan {
  const candidates = [...new Set(participantThreads.refs)].filter((ref) => ref !== subjectRefId)
  const excluded = participantThreads.excluded.map((group) => ({
    reason: group.reason as WikiOmissionReason,
    thread_ref_ids: group.ids.filter((id) => id !== subjectRefId),
  }))
  return {
    included: candidates.slice(0, OBJECT_WIKI_MAX_PARTICIPANT_THREADS),
    omissions: [
      {
        reason: 'participant_thread_budget_exceeded' as WikiOmissionReason,
        thread_ref_ids: candidates.slice(OBJECT_WIKI_MAX_PARTICIPANT_THREADS),
      },
      ...excluded,
    ],
    considered:
      candidates.length + excluded.reduce((total, group) => total + group.thread_ref_ids.length, 0),
  }
}

/**
 * The census, from the plan and the one number only the read knows.
 *
 * `covered` counts a thread the read got units out of, so a thread whose read was cut short by a
 * page budget still counts as covered — the cut itself is already disclosed per ref under
 * `head_budget_exceeded`/`event_budget_exceeded`, and counting it twice would understate the page
 * in a second, differently-wrong direction. A thread that could not be read at all is not covered.
 *
 * `null` rather than three zeros when the subject has no threads at all — because the family has
 * no participation model (an initiative) or because this subject takes part in nothing. A 0-of-0
 * ratio is not a disclosure; it is a sentence with no content, and readers show nothing for it.
 */
export function participationCensus(
  plan: ObjectWikiParticipationPlan,
  unreadableThreads: number
): WikiParticipationCensus | null {
  if (plan.considered === 0) return null
  const covered = Math.max(0, plan.included.length - unreadableThreads)
  return { considered: plan.considered, covered, omitted: plan.considered - covered }
}
