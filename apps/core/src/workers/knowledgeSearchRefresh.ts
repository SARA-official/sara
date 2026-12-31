import { getDatabase } from '../config/database'
import { env } from '../config/env'
import {
  dropSeenChanges, finishSearchPass, listSearchMembers, refreshSearchPage, startSearchPass, type SearchMember,
} from '../db/operations/knowledgeSearchPreparation'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { catchUpEmbeddings, maintenanceErrorCode as code, type CatchUpProgress } from '../services/prepared-work/EmbeddingCatchUp'
import { isDevelopmentOwner } from '../services/read-adapters/developmentOwner'

const TICK_MS = 10_000
/** Entries per statement. Above 100 the database checks rights for the whole page at once. */
const PAGE = 200
/** A complete pass gives way to the changes of the others after this time and goes on in the next round. */
const TURN_MS = 5_000
/** How often a new key is noticed. */
const KEY_CHECK_MS = 60_000

/**
 * Keeps the prepared search material current for every active member of every workspace: what somebody stores
 * is found again in the next chat. No provider is called here and no text leaves the database. One loop, one
 * statement at a time, so a chat never waits for it. The rules are in the database, see V20261230160003.
 */
export function createKnowledgeSearchRefresh(going: () => boolean = () => true) {
  const passes = new Map<string, string>()
  const catchUps = new Map<string, CatchUpProgress>()
  const reported = new Map<string, string>()
  let keysCheckedAt = 0

  async function refresh(member: SearchMember, key: string): Promise<boolean> {
    const db = getDatabase()
    let pass = passes.get(key)
    if (!pass) {
      const started = await startSearchPass(db, isDevelopmentOwner(member))
      if (!started.complete) {
        do { if (!going()) return true } while (await refreshSearchPage(db, started.id, PAGE))
        return !await finishSearchPass(db, started.id)
      }
      passes.set(key, pass = started.id)
    }
    const end = Date.now() + TURN_MS
    while (going() && Date.now() < end) {
      const began = Date.now()
      if (!await refreshSearchPage(db, pass, PAGE)) {
        passes.delete(key)
        return !await finishSearchPass(db, pass)
      }
      // At most half of one connection, so everything else goes first.
      await new Promise(resolve => setTimeout(resolve, Math.min(1_000, Date.now() - began)))
    }
    return true
  }

  /** True while there is more to do right away. */
  async function round(): Promise<boolean> {
    const platform = <T>(work: () => Promise<T>) =>
      runWithDatabaseTenantContext({ tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true }, work)
    const members = await platform(() => listSearchMembers(getDatabase()))
    const checkKeys = Date.now() - keysCheckedAt >= KEY_CHECK_MS
    if (checkKeys) keysCheckedAt = Date.now()
    let more = false
    for (const { due, ...member } of members) {
      if (!going()) return false
      const key = member.tenantId + ':' + member.userId
      if (!due && !checkKeys && !catchUps.has(key)) continue
      try {
        await runWithDatabaseTenantContext({ tenantId: member.tenantId, userId: member.userId, tenantRole: member.role, isPlatformAdmin: false }, async () => {
          if (due && await refresh(member, key)) { more = true; return }
          // The key belongs to the workspace, so this also runs when the member has nothing new.
          if (!checkKeys && !catchUps.has(key)) return
          const end = Date.now() + TURN_MS
          const progress = await catchUpEmbeddings(getDatabase(), member, catchUps.get(key), () => going() && Date.now() < end)
          if (progress) { catchUps.set(key, progress); more = true } else catchUps.delete(key)
        })
        reported.delete(key)
      } catch (error) {
        // The place in a complete pass is in the database. Only a newer pass ends this one: somebody else who writes
        // for the same member at this moment, or any other failure, costs one page and not the way so far.
        if (code(error) === '40001') passes.delete(key)
        catchUps.delete(key)
        // The next round tries again. Say it once per member and reason, not every ten seconds.
        if (reported.get(key) !== code(error)) console.warn('Knowledge search refresh failed, retrying', { tenant_id: member.tenantId, user_id: member.userId, code: code(error) })
        reported.set(key, code(error))
      }
    }
    if (going() && members.some(member => member.due)) await platform(() => dropSeenChanges(getDatabase()))
    return more
  }
  return { round, reported }
}

export function startKnowledgeSearchRefresh() {
  let timer: ReturnType<typeof setTimeout> | undefined, active: Promise<void> | undefined, stopped = false, paused = false
  const going = () => !stopped && !paused
  const { round, reported } = createKnowledgeSearchRefresh(going)
  const run = () => {
    if (!going()) return
    active = (async () => {
      let more = false
      try { more = await round(); reported.delete('') } catch (error) {
        if (reported.get('') !== code(error)) console.warn('Knowledge search refresh unavailable', { code: code(error) })
        reported.set('', code(error))
      }
      if (going()) { timer = setTimeout(run, more ? 250 : TICK_MS); timer.unref() }
    })()
  }

  // The process that owns the heartbeat does the maintenance. The Chat workers next to it do not.
  // An empty list means every queue.
  const queues: readonly string[] = env.SARA_WORKER_ENABLED_QUEUES
  if (env.HEARTBEAT_ENABLED && (!queues.length || queues.includes('heartbeat_tick'))) {
    timer = setTimeout(run, 5_000)
    timer.unref()
  }
  return Object.assign(
    async () => { stopped = true; if (timer) clearTimeout(timer); await active },
    { async drain() { paused = true; if (timer) clearTimeout(timer); await active } }
  )
}
