import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { disclosureReader, type ChatSourceKey } from '../../../db/operations/chatSource'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { membershipRole } from './previousReader'
import { withoutRow, type DisclosureRead } from '../../../db/operations/chatDisclosureRows'
import { proofOf, type CarriedProof, type SourceDecision } from './carriedProof'
import type { Original } from '../runtime/compactedTurns'
import type { AnswerRows, HistoryProof } from './previousEvidence'

type Db = Kysely<Database>
const uuidRef = /^[a-z_]+:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
// An artifact is named by its public address.
const hasRow = (ref: string) => uuidRef.test(ref) || ref.startsWith('artifact:') && !ref.includes('\0')

// Compute the original stamp before releasing the transaction. Neither the keys
// nor the decision can escape with the model request or move to another turn.
export async function bindDisclosure(tx: Db, key: ChatSourceKey, revision: string, reader: string,
  proof: HistoryProof | undefined, previous: AnswerRows | undefined, displayed: readonly string[], unbound: string[],
  originals: readonly Original[] = [], originalProof?: Pick<HistoryProof, 'answers' | 'seen' | 'decided'>, history: string[] = [],
  decisions: ReadonlyMap<string, SourceDecision> = new Map(),
  /** What the start already read of these rows, on this snapshot and as the same member. */
  known?: DisclosureRead) {
  const answers = new Map([...originalProof?.answers ?? [], ...proof?.answers ?? []])
  const used = [...answers.values(), ...previous ? [previous] : []]
  // Both halves of a native call have the same dependencies. A grant whose
  // reader uses more than these rows is always checked by that reader.
  const steps = new Map(originals.flatMap(row => row.stepId && !row.closed ? [[row.stepId, row] as const] : []))
  const dependencies = (row: Original) => row.parents ? [...row.sourceRefs, ...row.parents] : row.sourceRefs
  const stepRefs = [...steps.values()].flatMap(row => row.rowBound ? dependencies(row) : [])
  // What the next turn may take over needs the versions of its rows as well, also of what is closed.
  const decided = new Map([...originalProof?.decided ?? [], ...proof?.decided ?? []])
  const handed = [...[...decisions].flatMap(([ref, { beside = [] }]) => [ref, ...beside]), ...[...decided.values()].flatMap(row => row.refs)]
  const refs = [...new Set([...displayed, ...used.flatMap(row => row.full ? [] : row.refs), ...stepRefs, ...handed].filter(ref => hasRow(ref)))]
  const keys = { steps: [...steps.keys()], refs, unbound, history, pages: [...new Set([...used, ...decided.values()].flatMap(row => row.pages))] }
  // The originals were authorized as the member, even for a worker. Bind
  // its role on the same snapshot. The membership itself is in the stamp.
  const context = getDatabaseTenantContext()
  if (!context) return
  const role = used.length || steps.size ? await membershipRole(tx, key.tenantId, key.actorId) : context.tenantRole
  const { disclosureQuery } = await import('../../../db/operations/chatDisclosureRows')
  const query = await disclosureQuery(tx, key, keys, revision)
  const other = role && role !== context.tenantRole ? { ...context, tenantRole: role } : undefined
  const read = (db: Db) => other ? runWithDatabaseTenantContext(other, () => query(db)) : query(db)
  const initial = known && !other ? await (await disclosureQuery(tx, key, keys, revision, known))(tx) : await read(tx)
  if (!initial.source) return
  // Each result and each answer is compared with the observation its last check began with.
  // That observation is older than the check, so a change beside the check still shows as different.
  type Seen = { rows: typeof initial; at: number }
  const first: Seen = { rows: initial, at: 0 }
  const since = { steps: new Map<string, Seen>(), answers: new Map<string, Seen>(), previous: first, titles: first }
  // An answer that was withdrawn is not asked again. A result that quotes it and passed before that is, once.
  const lost = new Map<string, number>()
  let checks = 0
  const bound = new Set(refs), seen = originalProof?.seen ?? new Set<string>()
  const held = (refs: readonly string[]) => refs.every(ref => !hasRow(ref) || bound.has(ref))
  const carried = proofOf(key, role ?? undefined, keys, initial, decisions, decided)
  return Object.assign(async (db: Db, liveKey: ChatSourceKey) => {
    if (reader !== disclosureReader(liveKey)) return
    // Checks can overlap. The order in which they began to look is the order that counts.
    const at = ++checks
    const live = await read(db)
    if (!live.source) return
    const rebind = initial.source !== live.source || initial.messages !== live.messages
    const boundary = initial.transcript !== live.transcript
    const changed = (ref: string, { rows: was }: Seen) => {
      const canonical = ref.toLowerCase().replace(/^person:/, 'contact:')
      // A record without any row in the statement has nothing that could show a withdrawal.
      if (withoutRow.test(ref)) return false
      return !hasRow(ref) || !/^(chat_message|chat_thread|atomic_unit):/.test(ref) && !was.records?.[canonical] && !was.records?.[ref] ||
        was.records?.[canonical] === 'copy' || was.records?.[ref] !== live.records?.[ref] ||
        was.records?.[canonical] !== live.records?.[canonical] || was.units?.[ref] !== live.units?.[ref] ||
        ref.startsWith('atomic_unit:') && !was.units?.[ref]
    }
    const affected = new Set<string>()
    const again = (id: string, was: Seen) => affected.has(id) || (lost.get(id) ?? -1) >= was.at
    const needsRead = (answer: AnswerRows, was: Seen) => answer.full || answer.refs.some(ref => changed(ref, was)) ||
      answer.quotes.some(id => again(id, was))
    for (let count = -1; count !== affected.size;) {
      count = affected.size
      for (const [id, answer] of answers) if (needsRead(answer, since.answers.get(id) ?? first)) affected.add(id)
    }
    const unchanged = new Map<string, string>()
    if (rebind) for (const [id, answer] of answers) {
      if (!affected.has(id) && answer.binding && !answer.quotes.length &&
          !answer.refs.some(ref => /^(chat_message|chat_thread|asset):/.test(ref))) unchanged.set(id, answer.binding)
    }
    const results = new Set<string>()
    for (const [id, row] of steps) {
      const was = since.steps.get(id) ?? first
      if (rebind || !row.rowBound || !was.rows.steps?.[id] || was.rows.steps[id] !== live.steps?.[id] ||
          dependencies(row).some(ref => changed(ref, was) || was.rows.records?.[ref] === 'answer' &&
            (!seen.has(ref.slice(13)) || again(ref.slice(13), was)))) results.add(id)
    }
    /** After all checks of this disclosure passed: what they found is what the next one compares with. A result that now
     * rests on a row this statement does not read keeps its own reader, and a withdrawn one is never asked again. */
    const accept = (checked?: { shown?: readonly Original[]; found?: readonly Original[]; closed: ReadonlySet<string>
      proofs: readonly (Pick<HistoryProof, 'answers' | 'seen'> | undefined)[]; previous?: AnswerRows }) => {
      initial.transcript = live.transcript
      if (rebind || !checked) return
      const now: Seen = { rows: live, at }
      const byStep = (rows: readonly Original[] = []) => new Map(rows.flatMap(row => row.stepId && !row.closed ? [[row.stepId, row] as const] : []))
      const shown = byStep(checked.shown), found = byStep(checked.found)
      for (const id of results) {
        // The words can be the same and rest on other rows now.
        const row = found.get(id)
        if (!shown.has(id)) { steps.delete(id); since.steps.delete(id); continue }
        if (!row) { steps.set(id, { ...steps.get(id)!, rowBound: false }); continue }
        steps.set(id, row.rowBound && !held(dependencies(row)) ? { ...row, rowBound: false } : row)
        since.steps.set(id, now)
      }
      for (const id of affected) {
        const rows = checked.proofs.flatMap(proof => proof?.answers.get(id) ?? [])[0]
        if (rows) answers.set(id, held(rows.refs) && rows.quotes.every(quote => seen.has(quote) || proof?.seen.has(quote)) ? rows : { ...rows, full: true })
        else if (checked.closed.has(id)) { answers.delete(id); lost.set(id, now.at); continue }
        // Nobody who checked it says so here. It keeps its own reader.
        else answers.set(id, { ...answers.get(id)!, full: true })
        since.answers.set(id, now)
      }
      if (previous && checked.previous) {
        previous = held(checked.previous.refs) ? checked.previous : { ...checked.previous, full: true }
        since.previous = now
      }
      since.titles = now
    }
    return { affected, results, rebind, boundary, accept, unchanged, titles: rebind || boundary || since.titles.rows.writes !== live.writes || displayed.some(ref => changed(ref, since.titles)), current: live.current,
      previous: !!previous && (rebind || needsRead(previous, since.previous) || previous.quotes.some(id => !proof?.seen.has(id))) }
  }, { carried })
}

type Check = NonNullable<Awaited<ReturnType<typeof bindDisclosure>>>
const verified = new WeakMap<object, { db: Db; check: Pick<Check, 'carried'> & ((...input: Parameters<Check>) => ReturnType<Check>) }>()
/** What the next turn of this chat may take over, as this start proved it. */
export const carriedProof = (start: object): CarriedProof | undefined => verified.get(start)?.check.carried
export function rememberDisclosure(start: object, db: Db, check: Check) {
  verified.set(start, { db, check })
}

// Attaching the checked file versions changes the rendering, not the
// message or tool grants. Files keep their separate live attachment check.
export function carryDisclosure(from: object, to: object, verifyPrevious = false) {
  const saved = verified.get(from)
  if (!saved) return
  if (!verifyPrevious) verified.set(to, saved)
  else verified.set(to, { db: saved.db, check: Object.assign(async (db: Db, key: ChatSourceKey) => {
    const next = await saved.check(db, key)
    return next && { ...next, previous: true }
  }, { carried: saved.check.carried }) })
}

export function checkDisclosure(start: object, db: Db, key: ChatSourceKey) {
  const saved = verified.get(start)
  if (saved?.db === db && !db.isTransaction) return saved.check(db, key)
}
