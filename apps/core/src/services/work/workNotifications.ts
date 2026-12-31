import { sql, type Kysely } from 'kysely'
import type { WorkNeedsYouItem, WorkProject } from '@sara/contracts'

import { getDatabase, type Database } from '../../config/database'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { presentLogin } from '../GuestAccessService'
import type { RequestActorContext } from '../logging/types'
import { notificationService } from '../NotificationService'

/**
 * What waits for the owner of a project, in his bell: three entries at most, each with a number.
 * What waits is read where "Braucht dich" is read, so the two cannot disagree. Proposals in the
 * Eingang and what may begin once he says so stay there. An open question of SARA's own employees
 * has its entry already (`notifyTaskQuestion`). Nobody but the owner gets one.
 */
const KINDS = ['question', 'decision', 'session'] as const
type Kind = (typeof KINDS)[number]
const kindOf = (item: WorkNeedsYouItem): Kind | null => (item.reason === 'waiting' ? 'question'
  : item.reason === 'accept' || item.reason === 'approve' ? 'decision' : item.reason === 'session' ? 'session' : null)

const SHOWN = 3
function summary(project: WorkProject, kind: Kind, items: WorkNeedsYouItem[], english: boolean) {
  const say = (de: string, en: string) => (english ? en : de)
  const orders = items.filter((item) => item.reason !== 'approve')
  const releases = items.find((item) => item.reason === 'approve')?.count ?? 0
  const count = orders.length + releases
  const one = count === 1 && orders[0]?.kind === 'order' ? orders[0] : null
  const names = orders.slice(0, SHOWN).map((item) => [item.number, item.title].filter(Boolean).join(' '))
  const rest = orders.length - names.length
  const board = `/tasks?board=${project.boardId}`
  const facts = { kind, number: one?.number ?? null, accept: orders.length, release: releases }
  const listed = names.join('; ') + (rest > 0 ? say(` und ${rest} weitere`, ` and ${rest} more`) : '')
  if (kind === 'question') return {
    facts,
    title: one ? say(`${one.number} wartet auf dich`, `${one.number} is waiting for you`) : say(`${count} Aufträge warten auf dich`, `${count} orders are waiting for you`),
    body: one ? one.title : listed, href: one ? `${board}&task=${one.id}` : `${board}&view=table&state=waiting`,
  }
  if (kind === 'session') return {
    facts,
    title: count === 1 ? say('Eine Session wartet auf dich', 'A session is waiting for you') : say(`${count} Sessions warten auf dich`, `${count} sessions are waiting for you`),
    body: listed, href: `${board}&view=overview`,
  }
  return {
    facts,
    title: one ? say(`${one.number} ist bereit für deine Abnahme`, `${one.number} is ready for you to accept`)
      : count === 1 ? say('Ein Auftrag wartet auf deine Freigabe', 'An order is waiting for your release')
        : say(`${count} Aufträge warten auf deine Abnahme oder Freigabe`, `${count} orders are waiting for you to accept or release`),
    body: one ? one.title : [orders.length ? say(`${orders.length} zur Abnahme`, `${orders.length} to accept`) : null, releases ? say(`${releases} zur Freigabe`, `${releases} to release`) : null]
      .filter(Boolean).join(', '),
    href: one ? `${board}&task=${one.id}` : `${board}&view=table&state=${[...(orders.length ? ['in_review'] : []), ...(releases ? ['accepted'] : [])].join(',')}`,
  }
}

const forThePerson = <T>(read: () => Promise<T>): Promise<T> =>
  runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), canonicalAgentOperation: null, login: null, aiReader: false }, read)

async function sync(tenantId: string, causedBy: string | null): Promise<void> {
  const { rows: owners } = await sql<{ projectId: string; id: string; user_id: string; language: string | null }>`
    SELECT i.id AS "projectId", p.id, p.user_id, p.language FROM initiative i
    JOIN user_profiles p ON p.id = i.owner_user_profile_id AND p.tenant_id = i.tenant_id
    WHERE i.tenant_id = ${tenantId}::uuid AND i.order_rules AND i.archived_at IS NULL ORDER BY i.id`.execute(getDatabase())
  if (!owners.length) return
  // Loaded here, because the reads need the service of tasks, which calls this file.
  const { WorkReadService } = await import('./WorkReadService')
  const { markSessionsSeen } = await import('./WorkSessionService')
  await notificationService.syncWaitingSummaries({
    tenantId, type: 'work.needs_you',
    entries: owners.flatMap((owner) => KINDS.map((kind) => (
      { recipient: owner, dedupeKey: `work.needs_you:${owner.projectId}:${kind}`, byRecipient: causedBy === owner.user_id }))),
    read: async (db: Kysely<Database>) => {
      const reader = new WorkReadService(db)
      // Before the reads: what a later report is compared with is never newer than the bell.
      await markSessionsSeen(db, tenantId)
      const summaries = []
      for (const owner of owners) {
        const project = await reader.requireProject(tenantId, owner.projectId)
        // Keep the recipient's visibility independent of the guest who triggered the change.
        const all = await forThePerson(() => reader.needsPerson(tenantId, project, owner.id))
        for (const kind of KINDS) {
          const items = all.filter((item) => kindOf(item) === kind)
          const keys = items.flatMap((item) => (item.reason === 'approve' ? Array.from({ length: item.count ?? 0 }, (_, index) => `release:${index + 1}`) : [item.id]))
          summaries.push(items.length ? { keys, ...summary(project, kind, items, owner.language?.toLowerCase().startsWith('en') ?? false) } : null)
        }
      }
      return summaries
    },
  })
}

/** Several changes at once (twenty releases, a moved Thema) are one look at what waits afterwards. */
const running = new Map<string, { again: boolean; causedBy: string | null }>()

/** Something changed that may wait for the owner now, or no longer. Call it after the commit, inside the request. */
export function workNeedsYouChanged(tenantId: string, actor?: RequestActorContext): void {
  // What a signed-in person does himself is no news to him; a guest is not him.
  const causedBy = actor?.actorType === 'user' && presentLogin(actor.actorId)?.guest === null ? actor.actorId : null
  const present = running.get(tenantId)
  if (present) {
    if (present.causedBy !== causedBy) present.causedBy = null
    present.again = true
    return
  }
  const state = { again: false, causedBy }
  running.set(tenantId, state)
  void (async () => {
    try {
      do {
        state.again = false
        await sync(tenantId, state.causedBy)
      } while (state.again)
    } catch (error) {
      console.error('[workNotifications]', { event: 'work_needs_you_sync_failed', tenant_id: tenantId, error })
    } finally {
      running.delete(tenantId)
    }
  })()
}
