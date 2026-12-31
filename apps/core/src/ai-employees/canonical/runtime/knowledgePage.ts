import { isDevelopmentHistoryLabel } from '../../../services/atomic-units/AtomicLabelRegistry'
import { sql, type Kysely, type Transaction } from 'kysely'
import { ATOMIC_UNIT_SUBJECT_LINK_ROLES, type Database } from '../../../config/database'
import { executeReadOnlyDatabaseTransaction } from '../../../config/database-query-access'
import { readDirectPredecessors, resolveCurrentUnits, type CurrentUnitResolution } from '../../../db/repositories/atomicUnitCurrentResolution'
import { readDevelopmentEvidence, type DevelopmentEvidence } from '../../../db/operations/developmentEvidence'
import { readKnowledge, withPointVisibility } from '../../../db/repositories/knowledgeRead'
import { developmentBinding, quotedBinding } from '../sdk/readEvidence'
import { developmentProofs, developmentIds, readDevelopmentProofs } from './developmentProofs'
import { knowledgeReadDemand } from '../../../services/read-adapters/knowledgeReadDemand'
import { isDevelopmentOwner } from '../../../services/read-adapters/developmentOwner'
import { readSearchOriginals } from '../../../db/operations/knowledgeOriginals'
import { type KnowledgeOrigin } from '../../../services/read-adapters/knowledgeOrigins'
import { type KnowledgeProof, disposition, matchesRequest, readKnowledgeState, supported, type KnowledgeStateSource } from './knowledgeState'

export type StateRequest = Parameters<typeof readKnowledgeState>[1]
export type StatePosition = NonNullable<Awaited<ReturnType<typeof readKnowledgeState>>['next']>
type Page = Exclude<Awaited<ReturnType<KnowledgeStateSource['first']>>, { status: string }>

// The order belongs to the provider. Neither its snippets nor its generated questions are evidence.
type SearchOriginals = NonNullable<Awaited<ReturnType<typeof readSearchOriginals>>>
export type KnowledgeOrder = (request: StateRequest, after: string | null, signal?: AbortSignal) =>
  Promise<(Page & { fresh?: (request: StateRequest) => SearchOriginals | undefined; bound: StateRequest; through: number; limitations: string[]; examined: number }) |
    { status: 'interrupted' | 'denied' | 'invalid_continuation' }>

type Original = Pick<DevelopmentEvidence, 'id' | 'original' | 'label' | 'support' | 'observed' | 'recorded' | 'disputed'> &
  Partial<Pick<DevelopmentEvidence, 'kind'>> & { origin?: KnowledgeOrigin }

function personalPage(rows: SearchOriginals) {
  const proofs = new Map<string, KnowledgeProof>()
  for (const row of rows.values()) {
    // The personal source gate admits only current heads inside their time window.
    proofs.set('atomic_unit:' + row.id, {
      kind: 'state', lifecycle: 'active', currentHead: true, validNow: true,
      qualification: row.disputed ? 'disputed' : undefined,
      observedAt: row.observed, recordedAt: row.recorded, support: row.support,
    })
  }
  return { rows, proofs }
}

function checkedPage(request: StateRequest, paths: readonly string[], checked?: SearchOriginals) {
  if (!checked) return
  const rows: SearchOriginals = new Map()
  for (const id of developmentIds(paths)) {
    const row = checked.get(id)
    if (!row) return
    rows.set(id, row)
  }
  if (request.area !== 'development') return personalPage(rows)
  const evidence = new Map<string, DevelopmentEvidence>()
  for (const [id, row] of rows) {
    if (!row.development) return
    evidence.set(id, row.development)
  }
  return { rows: evidence, proofs: developmentProofs(evidence) }
}

async function readOriginals(db: Kysely<Database>, request: StateRequest, paths: readonly string[]) {
  const ids = developmentIds(paths)
  const { user } = request
  const read = async (tx: Transaction<Database>) => {
    if (request.area === 'development') {
      const rows = await readDevelopmentEvidence(tx, user, ids, 'original')
      return rows && { rows, proofs: developmentProofs(rows) }
    }
    const rows = await readSearchOriginals(tx, { ...user, area: 'knowledge', withOrigins: true }, ids)
    return rows && personalPage(rows)
  }
  return db.isTransaction ? read(db as Transaction<Database>) : executeReadOnlyDatabaseTransaction(db, read, 'repeatable read')
}

export async function readKnowledgePage(db: Kysely<Database>, request: StateRequest, order: KnowledgeOrder,
  prior: StatePosition | undefined, signal?: AbortSignal) {
  let rows: ReadonlyMap<string, Original> | undefined
  let checked: ReadonlyMap<string, KnowledgeProof> | undefined
  let limitations: string[] = []
  let examined = 0
  let receipt: Awaited<ReturnType<KnowledgeOrder>> | undefined
  const load = async (after: string | null) => {
    signal?.throwIfAborted()
    receipt = await order(request, after, signal)
    signal?.throwIfAborted()
    return receipt
  }
  const state = await readKnowledgeState({
    first: () => load(null),
    resume: token => load(token),
    async verify(_, page) {
      if (!receipt || 'status' in receipt || receipt !== page || !matchesRequest(request, receipt.bound))
        return { status: 'denied' }
      const paths = page.entries.map(entry => entry.readPath)
      // A lookup that crossed a pause cannot authorize disclosure in a later window.
      // Keep the selected paths, release the transaction, and recheck only these originals.
      const demand = knowledgeReadDemand(signal)
      let generation = await demand?.requested()
      const fresh = prior === undefined ? receipt.fresh?.(request) : undefined
      let originals = checkedPage(request, paths, fresh) ?? await readOriginals(db, request, paths)
      while (demand) {
        const current = await demand.requested()
        if (generation === current) break
        generation = current
        originals = await readOriginals(db, request, paths)
      }
      signal?.throwIfAborted()
      if (!originals) return { status: 'denied' }
      rows = originals.rows
      const { proofs } = originals
      for (const row of rows.values()) {
        if (!row.original?.trim()) proofs.delete('atomic_unit:' + row.id)
      }
      checked = proofs
      limitations = receipt.limitations
      examined = receipt.examined
      return { bound: receipt.bound, through: receipt.through, proofs }
    },
  }, request, prior === undefined ? { first: true } : { next: prior })
  if (state.status !== 'read') return state
  const entries = state.entries.map(entry => {
    const row = rows?.get(entry.readPath.slice('atomic_unit:'.length))
    if (!row?.original) throw new Error('KNOWLEDGE_ORIGINAL_UNAVAILABLE')
    return { ...entry, original: row.original, label: row.label, kind: row.kind, origin: row.origin }
  })
  // A requested path that was replaced is no entry of its own. Its verified original can stand beside the newer one.
  // The stored state decides here. Whether the newer entry also resolves an issue is a different question.
  const replaced = [...rows?.values() ?? []].flatMap(row => {
    const proof = checked?.get('atomic_unit:' + row.id)
    return row.original && proof?.lifecycle === 'superseded' && supported(proof)
      ? [{ readPath: 'atomic_unit:' + row.id, observedAt: row.observed, recordedAt: row.recorded, original: row.original,
        successor: proof.replacement?.readPath, qualification: proof.qualification }] : []
  })
  return { ...state, entries, replaced, examined, limitations }
}

type StoredIssue = {
  id: string; subjectRef: string; labelKey: string; unitType: string; value: unknown; qualifiers: unknown
  observedAt: unknown; validFrom: unknown; validUntil: unknown; state: string; effectiveAt: unknown
  recordedAt: unknown; transitionType: string | null; reasonCode: string | null; successor: string | null
  exposure: string | null; contradictionGroup: string | null; supportState: string; confirmationState: string
  authorityClass: string | null; evidence: [string, string, string | null][] | null; links: [string, string][] | null
}

// One set read for all units the development gate already admitted in this transaction.
// It grants nothing: its rows are only compared with what the page had issued.
// `beforeReplacement` reads the state a since replaced unit had, to compare it with what was issued then.
function readIssuedValues(tx: Transaction<Database>, actor: StateRequest['user'], ids: readonly string[], beforeReplacement = false) {
  return withPointVisibility(tx, async () => (await sql<StoredIssue>`
    SELECT u.id, subject.object_type || ':' || subject.object_id AS "subjectRef", u.label_key AS "labelKey",
      u.unit_type AS "unitType", u.value_json AS value, u.qualifiers_json AS qualifiers,
      u.observed_at AS "observedAt", u.valid_from AS "validFrom", u.valid_until AS "validUntil",
      t.next_state AS state, t.effective_at AS "effectiveAt", t.transaction_at AS "recordedAt",
      t.transition_type AS "transitionType", t.reason_code AS "reasonCode", t.superseding_unit_id AS successor,
      h.exposure_state AS exposure, h.contradiction_group_id AS "contradictionGroup",
      a.support_state AS "supportState", a.confirmation_state AS "confirmationState",
      a.resolved_authority_class AS "authorityClass",
      (SELECT jsonb_agg(jsonb_build_array(ref.object_type || ':' || ref.object_id, e.source_version::text, e.quote_text))
        ${readKnowledge('evidence').from} e
        JOIN public.object_ref ref ON ref.tenant_id=e.tenant_id AND ref.id=e.evidence_object_ref_id
        WHERE e.tenant_id=u.tenant_id AND e.workspace_key=u.workspace_key AND e.unit_id=u.id) AS evidence,
      (SELECT jsonb_agg(jsonb_build_array(l.object_ref_id, l.role))
        ${readKnowledge('link').from} l
        JOIN public.object_ref ref ON ref.tenant_id=l.tenant_id AND ref.id=l.object_ref_id
        WHERE l.tenant_id=u.tenant_id AND l.workspace_key=u.workspace_key AND l.unit_id=u.id
          AND l.role = ANY(${[...ATOMIC_UNIT_SUBJECT_LINK_ROLES]}::text[])
          AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage) AS links
    FROM unnest(${[...new Set(ids)]}::uuid[]) requested(id)
    ${readKnowledge('unit').join} u ON u.tenant_id=public.app_current_tenant_id()
      AND u.workspace_key=${actor.workspace}::uuid AND u.id=requested.id
    JOIN public.object_ref subject ON subject.tenant_id=u.tenant_id AND subject.id=u.subject_object_ref_id
    CROSS JOIN LATERAL (
      SELECT x.* ${readKnowledge('transition').from} x
      WHERE x.tenant_id=u.tenant_id AND x.workspace_key=u.workspace_key AND x.unit_id=u.id
        AND (NOT ${beforeReplacement}::boolean OR x.next_state<>'superseded')
      ORDER BY x.unit_sequence DESC LIMIT 1
    ) t
    LEFT JOIN LATERAL (
      SELECT x.exposure_state, x.contradiction_group_id ${readKnowledge('head').from} x
      WHERE x.tenant_id=u.tenant_id AND x.workspace_key=u.workspace_key AND x.current_unit_id=u.id
      ORDER BY x.head_version DESC LIMIT 1
    ) h ON true
    CROSS JOIN LATERAL (
      SELECT x.support_state, x.confirmation_state, x.resolved_authority_class ${readKnowledge('assessment').from} x
      WHERE x.tenant_id=u.tenant_id AND x.workspace_key=u.workspace_key AND x.unit_id=u.id
      ORDER BY x.created_at DESC, x.id DESC LIMIT 1
    ) a
  `.execute(tx)).rows)
}

function quotedVersion(row: StoredIssue) {
  const value = row.value as { type?: unknown; value?: unknown } | null
  const evidence = row.evidence ?? []
  return quotedBinding(row.id, { value: value?.type === 'string' ? value.value : value,
    observedAt: row.observedAt, validFrom: row.validFrom, validUntil: row.validUntil,
    author: (row.qualifiers as { fields?: { author?: unknown } } | null)?.fields?.author ?? null,
    sources: evidence.map(([ref]) => ref), quotes: evidence.flatMap(([ref, , quote]) => quote === null ? [] : [[ref, quote]]) })
}

// Rebuild the issued digest from stored rows, covering the same optional parts the page did.
function storedBinding(row: StoredIssue, issued: string, predecessors: readonly string[]) {
  const time = (value: unknown) => value == null ? null : new Date(value as string | Date).getTime()
  const from = time(row.validFrom), until = time(row.validUntil), now = Date.now()
  const status = ['user_retract', 'user_forget', 'retracted'].includes(row.transitionType ?? '') ? 'retracted'
    : row.state !== 'active' ? row.state
    : row.exposure !== null && row.exposure !== 'active' ? 'not_current'
    : until !== null && until <= now ? 'expired' : from !== null && from > now ? 'not_yet_valid' : 'active'
  const evidence = row.evidence ?? []
  return developmentBinding(row.id, {
    subjectRef: row.subjectRef, labelKey: row.labelKey, unitType: row.unitType, value: row.value,
    qualifiers: row.qualifiers, observedAt: row.observedAt, validFrom: row.validFrom, validUntil: row.validUntil,
    supportState: row.supportState, confirmationState: row.confirmationState,
    authorityClass: row.authorityClass ?? 'unknown', status, lifecycleState: row.state,
    lifecycleAt: row.effectiveAt, lifecycleRecordedAt: row.recordedAt, transitionType: row.transitionType,
    lifecycleReason: row.reasonCode, supersedingRef: row.successor ? 'atomic_unit:' + row.successor : null,
    contradictionGroup: row.exposure === 'contested' ? row.contradictionGroup : null,
    sources: evidence.map(([ref]) => ref),
    quotes: evidence.flatMap(([ref, , quote]) => quote === null ? [] : [[ref, quote]]),
    ...(issued.slice(64).includes('h') && row.exposure === null &&
      isDevelopmentHistoryLabel(row.labelKey) ? { currentValidity: 'unconfirmed' } : {}),
    ...(issued.slice(64).includes('v') ? { versions: evidence.map(([ref, version]) => [ref, version]) } : {}),
    ...(issued.slice(64).includes('a') ? { links: row.links ?? [] } : {}),
    ...(issued.slice(64).includes('p') ? { predecessors: predecessors.map(id => 'atomic_unit:' + id) } : {}),
  })
}

export type ReplacedEntry = {
  id: string; original: string; observedAt: string
  /** When the newer version took its place. */
  replacedAt: string
  /** The newest version was withdrawn, hidden or closed. What it replaced must not take its place again. */
  gone?: true
  /** The versions that took its place, up to the newest. They decide with it whether it is only history. */
  through: readonly string[]
  /** Absent when the reader may not see the newer version. */
  newer?: { original: string; observedAt: string; /** Its own evidence reference for every later check. */ source: string }
}

// Being replaced ends an entry's currency, not the reader's right to it. The evidence read applies every
// hard limit to the entry itself: tenant, visibility, NoAI, deletion, withdrawal, support and sources.
async function readReplaced(tx: Transaction<Database>, user: StateRequest['user'], ids: readonly string[], found?: ReadonlyMap<string, DevelopmentEvidence>) {
  const replaced = new Map<string, ReplacedEntry>()
  const read = async (wanted: readonly string[]) => wanted.length ? await readDevelopmentEvidence(tx, user, wanted, 'original') ?? new Map<string, DevelopmentEvidence>() : new Map<string, DevelopmentEvidence>()
  const rows = found ?? await read(ids)
  const older = [...new Set(ids)].flatMap(id => { const row = rows.get(id); return row?.state === 'superseded' && row.support?.length && row.original?.trim() ? [{ ...row, id }] : [] })
  if (!older.length) return replaced
  // A replacement can have been replaced itself, a release note dozens of times. One statement finds the newest version of all.
  // An active successor is the newest version already.
  const chained = older.filter(row => { const next = rows.get(row.successor ?? ''); return !next || next.state === 'superseded' })
  const newest = chained.length ? await withPointVisibility(tx, () => resolveCurrentUnits(tx, { tenantId: user.tenantId, unitIds: chained.map(row => row.id), includePath: true })) : new Map<string, CurrentUnitResolution & { path?: string[] }>()
  const known = new Map([...rows, ...await read([...new Set([...newest.values()].flatMap(({ current_unit_id: id }) => id && !rows.has(id) ? [id] : []))])])
  const proofs = developmentProofs(known)
  for (const row of older) {
    const next = known.get((newest.has(row.id) ? newest.get(row.id)!.current_unit_id : row.successor) ?? '')
    const proof = next && proofs.get('atomic_unit:' + next.id)
    const state = proof && disposition(proof, 'changes')
    replaced.set(row.id, { id: row.id, original: row.original!, observedAt: row.observed, replacedAt: row.changed,
      through: (newest.get(row.id)?.path ?? [row.successor]).filter((id): id is string => !!id && id !== row.id),
      ...(next ? {} : { gone: true as const }),
      ...(next?.original?.trim() && next.support?.length && proof && state !== 'unverified' && state !== 'outside_view'
        ? { newer: { original: next.original, observedAt: next.observed,
          source: `development:${state}:${proof.qualification ?? 'clear'}:${next.id}` } } : {}) })
  }
  return replaced
}

/** Of these entries, the ones the reader may still see although a newer version took their place. `found` is the evidence
 * read of these ids with their originals, when the same transaction has just made it. */
export async function readReplacedDevelopment(db: Kysely<Database>, user: StateRequest['user'], ids: readonly string[], found?: ReadonlyMap<string, DevelopmentEvidence>) {
  if (!ids.length || !isDevelopmentOwner(user)) return new Map<string, ReplacedEntry>()
  const read = (tx: Transaction<Database>) => readReplaced(tx, user, ids, found)
  return db.isTransaction ? read(db as Transaction<Database>) : executeReadOnlyDatabaseTransaction(db, read, 'repeatable read')
}

// A dated observation need not own today's head. Recheck it under its original semantics,
// including evidence and source visibility, before disclosure and again before commit.
// With `replaced`, an unchanged entry that was replaced since is reported there instead of refused.
// With `refusedIds`, the caller learns which entries failed, so that one of them does not cost the others.
export async function recheckDevelopment(db: Kysely<Database>, user: StateRequest['user'], refs: string[],
  replaced?: Map<string, ReplacedEntry>, refusedIds?: Set<string>) {
  if (!isDevelopmentOwner(user)) return false
  const unbound: string[] = []
  const claims = refs.flatMap(ref => {
    const [, state, disputed, id, ...extra] = ref.split(':')
    if (state === 'refused' && refusedIds && id && developmentIds(['atomic_unit:' + disputed]).length) {
      unbound.push(disputed!)
      return []
    }
    if (state === 'refused' || extra.length || !id || !developmentIds(['atomic_unit:' + id]).length)
      throw new Error('SDK_SOURCE_NOT_AUTHORIZED')
    return [{ state, disputed, id, readPath: 'atomic_unit:' + id }]
  })
  const issued = claims.filter(claim => claim.state === 'issued').map(claim => claim.id)
  const quoted = claims.filter(claim => claim.state === 'quoted').map(claim => claim.id)
  const read = async (tx: Transaction<Database>) => {
    const proofs = await readDevelopmentProofs(tx, user, claims)
    const stored = proofs && issued.length ? await readIssuedValues(tx, user, issued) : []
    // The same set read the page used. The page names only predecessors the reader may see, so the others are
    // no part of its list here either. One that was named and is hidden since still refuses the list.
    const predecessors = stored.length ? await withPointVisibility(tx, () =>
      readDirectPredecessors(tx, { tenantId: user.tenantId, unitIds: issued })) : new Map<string, string[]>()
    const paths = [...new Set([...predecessors.values()].flat())].map(id => ({ readPath: 'atomic_unit:' + id }))
    const earlier = paths.length ? await readDevelopmentProofs(tx, user, paths) : null
    const gone = replaced ? claims.filter(claim => claim.state !== 'superseded' && proofs?.get(claim.readPath)?.lifecycle === 'superseded').map(claim => claim.id) : []
    const entries = gone.length ? await readReplaced(tx, user, gone) : new Map<string, ReplacedEntry>()
    const bound = gone.filter(id => issued.includes(id))
    const before = bound.length ? await readIssuedValues(tx, user, bound, true) : []
    // A quoted version makes no claim about predecessors, so none can contradict it.
    const versions = proofs && quoted.length ? await readIssuedValues(tx, user, quoted) : []
    const byId = (rows: readonly StoredIssue[]) => new Map(rows.map(row => [row.id, row]))
    return { proofs, stored: byId(stored), before: byId(before), versions: byId(versions), predecessors, earlier, entries }
  }
  const { proofs, stored, before, versions, predecessors, earlier, entries } = await (db.isTransaction ? read(db as Transaction<Database>)
    : executeReadOnlyDatabaseTransaction(db, read, 'repeatable read'))
  const refused = claims.filter(({ state, disputed, id, readPath }) => !((): boolean => {
    const proof = proofs?.get(readPath)
    if (!proof || !proof.support.length || !proof.observedAt || !proof.recordedAt) return false
    // An entry shown as replaced must still be exactly that. The one that holds instead is a reference of its own.
    if (state === 'superseded') return proof.lifecycle === 'superseded' && (proof.qualification ?? 'clear') === disputed
    // One that was current when it was read may have been replaced since.
    const entry = entries.get(id)
    const current = entry ? undefined : disposition(proof, 'changes')
    if (entry && state !== 'issued') {
      replaced!.set(id, entry)
      return true
    }
    // An object page reference carries the digest of its issued values in place of a qualifier.
    // Rebuild the digest from the stored unit. A dated historical occurrence
    // can be cited without a current head, but cannot establish current state.
    if (state === 'issued') {
      const earlierIds = (predecessors.get(id) ?? []).filter(predecessor => earlier?.get('atomic_unit:' + predecessor)?.support.length)
      const unchanged = (row: StoredIssue | undefined) => !!row && storedBinding(row, disputed ?? '', earlierIds) === disputed
      // The page showed it as replaced and it still is exactly that. There is nothing left to remark. The page names
      // predecessors only of entries that hold, so a replaced one without a list claims nothing about them.
      if (proof.lifecycle === 'superseded' && stored.get(id)?.state === 'superseded' && unchanged(stored.get(id))) return true
      // One set can hold two issues of a unit. The one that named no predecessor must still find none.
      if (!disputed?.slice(64).includes('p') && earlierIds.length) return false
      if (!unchanged(entry ? before.get(id) : stored.get(id)) || current === 'unverified' || current === 'outside_view') return false
      if (entry) replaced!.set(id, entry)
      return true
    }
    // The version a replaced entry names as the one that holds. Its words never change, only whether it still holds.
    if (state === 'quoted') {
      const row = versions.get(id)
      if (!row || quotedVersion(row) !== disputed || current === 'unverified' || current === 'outside_view') return false
      if (entry) replaced!.set(id, entry)
      return true
    }
    return (proof.qualification ?? 'clear') === disputed && current === state
  })())
  const refusals = [...unbound.map(id => ({ id, read_as: 'unbound', now: 'not_checked' })), ...refused.map(({ id, state }) =>
    ({ id, read_as: state, now: proofs?.get('atomic_unit:' + id)?.lifecycle ?? 'not_readable' }))]
  if (refusals.length) console.warn('[source check] development entries refused', { entries: refusals })
  // Without the reader's rights nothing of the page is left to deliver.
  if (proofs) refusals.forEach(({ id }) => refusedIds?.add(id))
  return !refusals.length
}
