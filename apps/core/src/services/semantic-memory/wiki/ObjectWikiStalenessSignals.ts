import type { ObjectWikiObjectType, WikiLanguage } from '@sara/contracts'

import {
  OBJECT_WIKI_REGENERATION_IDLE,
  type ObjectWikiRegenerationJobState,
  type ObjectWikiRegenerationQueuePort,
} from './ObjectWikiRegenerationQueue'
import type { ObjectWikiParticipantThreadResolver } from './ObjectWikiParticipation'
import type { ObjectWikiSubject } from './ObjectWikiProjectionContracts'
import type { ObjectWikiStalenessProbe } from './ObjectWikiStalenessProbe'

/**
 * The cheap signals the served read depends on, and their failure policy.
 *
 * One rule holds all three: a read answers. None of these may throw into the request, and none may
 * decide on its own that a page is behind -- a probe that is down would otherwise enqueue a
 * regeneration for every page on every read. An enqueue that fails is reported ON the page as a
 * failed regeneration, which is the honest answer (the page IS behind and nothing is coming for
 * it) and is exactly what the owner asked to be visible rather than swallowed.
 */

export interface ObjectWikiSignalPorts {
  readonly queue: ObjectWikiRegenerationQueuePort
  readonly staleness: ObjectWikiStalenessProbe
  readonly onError?: (error: unknown) => void
}

export interface ObjectWikiPageRef {
  readonly tenantId: string
  readonly objectRefId: string
  readonly objectType: ObjectWikiObjectType
  readonly objectId: string
  readonly language: WikiLanguage
  readonly userId: string
}

export async function enqueueRegenerationSignal(
  ports: ObjectWikiSignalPorts,
  page: ObjectWikiPageRef,
  fingerprint: string | null,
  origin: 'read' | 'item_action' | 'manual',
  now: Date
): Promise<ObjectWikiRegenerationJobState> {
  try {
    return await ports.queue.enqueue({ ...page, fingerprint, origin })
  } catch (error) {
    ports.onError?.(error)
    return {
      status: 'failed',
      queued_at: null,
      started_at: null,
      last_error_at: now.toISOString(),
      last_error_reason: `REGENERATION_ENQUEUE_FAILED: ${
        error instanceof Error ? error.message.slice(0, 200) : 'unknown'
      }`,
    }
  }
}

export async function peekRegenerationSignal(
  ports: ObjectWikiSignalPorts,
  page: ObjectWikiPageRef
): Promise<ObjectWikiRegenerationJobState> {
  try {
    return await ports.queue.peek({
      tenantId: page.tenantId,
      objectRefId: page.objectRefId,
      language: page.language,
      userId: page.userId,
    })
  } catch (error) {
    ports.onError?.(error)
    return OBJECT_WIKI_REGENERATION_IDLE
  }
}

/** A probe failure must not decide that a page is behind; it reports "nothing moved". */
export async function countUnitsNewerSignal(
  ports: ObjectWikiSignalPorts,
  tenantId: string,
  objectRefIds: readonly string[],
  since: string
): Promise<number> {
  try {
    return await ports.staleness.countUnitsNewerThan({ tenantId, objectRefIds, since })
  } catch (error) {
    ports.onError?.(error)
    return 0
  }
}

/**
 * How far a stored page is behind its units — the head count above, plus, for an EMPTY page only,
 * the units of threads the page has never covered (findings register F13).
 *
 * The head count watches the refs the page recorded as its own: the subject and the threads that
 * carried a unit when the page was written. A page written from nothing recorded no thread, so the
 * count can only ever see a unit on the subject itself — and a contact's or a company's knowledge
 * arrives on threads. Without this, a page stored empty stays "nothing recorded" after its first
 * mail has been extracted, until something unrelated rewrites it.
 *
 * So an empty page, and only an empty page, asks the participation resolver again: one statement,
 * no unit read. A non-empty page must not — that resolver measured 2.4 s at 106 threads, which is
 * the cost the served read was freed from — and stays on the head count.
 *
 * "Unseen" is decided against what the page recorded, never against whether it has content, so it
 * cannot loop: the rewrite records every unit-bearing thread it was offered, including one whose
 * units this reader may not see or the page excludes, and the next read finds nothing unseen.
 *
 * The number stays a count of units. Heads on the unseen threads are counted with the same probe;
 * a thread that carries only head-less historical units has none, so each unseen thread counts
 * for at least one. Any failure reports what the head count alone found — never "behind".
 */
export async function countUnitsBehindSignal(
  ports: ObjectWikiSignalPorts,
  participantThreads: ObjectWikiParticipantThreadResolver | undefined,
  page: {
    readonly tenantId: string
    readonly subject: ObjectWikiSubject
    readonly watched: readonly string[]
    readonly since: string
    readonly empty: boolean
  }
): Promise<number> {
  const moved = await countUnitsNewerSignal(ports, page.tenantId, page.watched, page.since)
  if (!page.empty || !participantThreads) return moved
  try {
    const threads = await participantThreads.resolveThreadRefs({
      tenantId: page.tenantId,
      subject: page.subject,
    })
    const watched = new Set(page.watched)
    const unseen = [...new Set(threads.refs)].filter((ref) => !watched.has(ref))
    if (unseen.length === 0) return moved
    const heads = await ports.staleness.countUnitsNewerThan({
      tenantId: page.tenantId,
      objectRefIds: unseen,
      since: '1970-01-01T00:00:00.000Z',
    })
    return moved + Math.max(heads, unseen.length)
  } catch (error) {
    ports.onError?.(error)
    return moved
  }
}

/**
 * Drops a reported failure that the served page's own content is already newer than.
 *
 * Measured live on release 2a0efb6f9 (2026-09-08 00:0x): the English contact
 * page for object_ref 1825afaa-c922-4c3f-b001-cac25de25505 reported `failed` with
 * `last_error_at 2026-09-06 09:05:14Z`, while `object_projection_head` for that page stood at
 * `head_version 7` whose record was generated `09:09:37Z`. The page warned about a rewrite failure
 * three minutes OLDER than the content it was warning on.
 *
 * (issue 0889) is not the cause and keeps working: `peek()` lets the newest SETTLED job
 * decide, and for that page the newest settled job really is that failure -- no completed row
 * exists after it. That is the gap. "Superseded" has two meanings, and #831 implements only the
 * first: a later successful queue JOB, and a later page WRITE. `head_version 7` was written on a
 * non-queue path (the operator script and the worker both call `regenerate` past the queue), so no
 * job supersedes it and nothing the queue can see ever will. The assurance a reader needs is the
 * second one -- the page's content is newer than the failure -- and it can only be formed here,
 * where the head record and the queue's answer are both in hand.
 *
 * Deliberately narrow, so the negative direction stays intact and visible:
 *
 *  - Only `failed`. A `queued` or `running` job carrying the error that caused its retry still
 *    says something true about the present ("a rewrite is coming, the last one did not finish"),
 *    and a page that really IS behind a failed rewrite must still say so.
 *  - Only STRICTLY older. Equal timestamps are not proof the content came after the failure, and
 *    a failure newer than the page's write is exactly the case this must not touch.
 *  - An unparseable timestamp on either side reports the failure unchanged. Suppressing a real
 *    failure because a clock could not be read would be the worse error of the two.
 *
 * `last_error_at` is `prepared_job.updated_at` (database clock) and `generated_at` is the
 * generation run's own clock; both are the same host, and the ordering this decides on is a
 * settled job against a finished write, never a sub-second race.
 */
export function withoutFailureOvertakenByPage(
  job: ObjectWikiRegenerationJobState,
  pageGeneratedAt: string
): ObjectWikiRegenerationJobState {
  if (job.status !== 'failed' || !job.last_error_at) return job
  const failedAt = Date.parse(job.last_error_at)
  const writtenAt = Date.parse(pageGeneratedAt)
  if (Number.isNaN(failedAt) || Number.isNaN(writtenAt)) return job
  return failedAt < writtenAt ? OBJECT_WIKI_REGENERATION_IDLE : job
}
