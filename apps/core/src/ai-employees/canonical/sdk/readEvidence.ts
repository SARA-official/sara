import { refusedId, withoutRefusedSources } from './refusedSources'
import { createHash } from 'node:crypto'
import { getChatTurnSnapshotScope } from '../../../services/chat/ChatTurnSnapshot'
import type { ChangeOverview } from '../runtime/changeOverview'
import { isDevelopmentSubjectType } from '../../../services/atomic-units/AtomicUnitTypes'

// Capture only source metadata from server-issued pages, never guest-produced references.
// Native calls wrap the page in result, while SDK calls deliver the page envelope directly.
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** What an object page said about one development unit. The recheck rebuilds it from stored rows. */
export type IssuedDevelopmentValues = {
  subjectRef: unknown; labelKey: unknown; unitType: unknown; value: unknown; qualifiers: unknown
  currentValidity?: 'unconfirmed'
  observedAt: unknown; validFrom: unknown; validUntil: unknown
  supportState: unknown; confirmationState: unknown; authorityClass: unknown
  status: unknown; lifecycleState: unknown; lifecycleAt: unknown; lifecycleRecordedAt: unknown
  transitionType: unknown; lifecycleReason: unknown; supersedingRef: unknown; contradictionGroup: unknown
  sources: unknown[]; quotes: unknown[]; versions?: unknown[]; links?: unknown[]; predecessors?: unknown[]
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.entries(value).filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a < b ? -1 : 1).map(([key, item]) => JSON.stringify(key) + ':' + stable(item)).join(',') + '}'
  return JSON.stringify(value ?? null)
}

// Immutable digest of one unit and its issued values. The suffix names the optional parts it covers.
export function developmentBinding(id: string, values: IssuedDevelopmentValues) {
  const time = (value: unknown) => {
    if (value === null || value === undefined) return null
    const date = new Date(value as string | Date)
    return Number.isNaN(date.getTime()) ? String(value) : date.toISOString()
  }
  const set = (items: unknown[] | undefined) => items && [...new Set(items.map(stable))].sort()
  const digest = createHash('sha256').update(stable({ ...values, id,
    observedAt: time(values.observedAt), validFrom: time(values.validFrom), validUntil: time(values.validUntil),
    lifecycleAt: time(values.lifecycleAt), lifecycleRecordedAt: time(values.lifecycleRecordedAt),
    sources: set(values.sources), quotes: set(values.quotes), versions: set(values.versions), links: set(values.links),
    predecessors: set(values.predecessors),
  })).digest('hex')
  return digest + (values.versions ? 'v' : '') + (values.links ? 'a' : '') + (values.predecessors ? 'p' : '') + (values.currentValidity ? 'h' : '')
}

/** What a replaced entry quotes from the entry that holds instead. */
export type QuotedDevelopmentValues = {
  value: unknown; observedAt: unknown; validFrom: unknown; validUntil: unknown; author: unknown
  sources: unknown[]; quotes: unknown[]
}

/** The newer entry is evidence of its own: its digest covers all that the older row says about it. */
export function quotedBinding(id: string, values: QuotedDevelopmentValues) {
  const time = (value: unknown) => value == null ? null : new Date(value as string | Date).getTime()
  const set = (items: unknown[]) => [...new Set(items.map(stable))].sort()
  return createHash('sha256').update(stable({ ...values, id, observedAt: time(values.observedAt),
    validFrom: time(values.validFrom), validUntil: time(values.validUntil),
    sources: set(values.sources), quotes: set(values.quotes) })).digest('hex')
}

// A claim field outside these lists cannot be rechecked, so its row keeps the strict source path.
const boundClaimKeys = new Set(['subject_ref', 'label_key', 'unit_type', 'value', 'qualifiers', 'observed_at',
  'valid_from', 'valid_until', 'support_state', 'confirmation_state', 'authority_class', 'status', 'lifecycle_state',
  'lifecycle_at', 'lifecycle_recorded_at', 'lifecycle_transition_type', 'lifecycle_reason', 'superseding_unit_ref',
  'contested', 'contradiction_group_id', 'source_quotes', 'object_links', 'current_validity'])
const presentationClaimKeys = new Set(['section', 'knowledge_scope', 'origin_label', 'origin', 'origin_note',
  'source_state', 'sources_available', 'sources_total', 'assessment_available', 'subject_resolved'])
// A replaced row names the time of its replacement once more, and the entry that holds instead.
const retiredClaimKeys = new Set(['retired_at', 'retired_recorded_at', 'current', 'current_state', 'current_reason'])
const quotedKeys = new Set(['ref', 'value', 'observed_at', 'sources', 'valid_from', 'valid_until', 'origin', 'origin_note', 'author', 'hops'])
const ledgerSource = /^dev_ledger_event:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const unitRef = /^atomic_unit:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

// A typed claim row belongs to development when any structural mark says so: the reader's scope,
// the label namespace, the subject type, the qualifier schema or a cited ledger source. Claim
// wording is never inspected. One changed mark therefore cannot move a row to the generic check.
function isDevelopmentClaim(row: Record<string, unknown>, table: Record<string, unknown>) {
  if (typeof row.assertion_json !== 'string') return false
  const claim = object(JSON.parse(row.assertion_json))
  return claim.knowledge_scope === 'development' ||
    (typeof claim.label_key === 'string' && claim.label_key.startsWith('dev.')) ||
    (typeof claim.subject_ref === 'string' && isDevelopmentSubjectType(claim.subject_ref.split(':')[0])) ||
    object(claim.qualifiers).schema_id === 'dev.v1' ||
    (Array.isArray(row.source_refs) && row.source_refs.some(label => {
      const ref = object(typeof label === 'string' ? table[label] : undefined).source_ref
      return typeof ref === 'string' && ref.startsWith('dev_ledger_event:')
    }))
}

/** The reference of the newer entry a replaced row quotes, null when it quotes none, undefined when it cannot be rechecked. */
function quotedReference(claim: Record<string, unknown>, own: string): string | null | undefined {
  if (claim.retired_at !== undefined && claim.retired_at !== claim.lifecycle_at ||
      claim.retired_recorded_at !== undefined && claim.retired_recorded_at !== claim.lifecycle_recorded_at) return
  if (claim.current === undefined) return claim.current_state === undefined && claim.current_reason === undefined ||
    // The reader names the gap and nothing of the entry behind it.
    claim.current_state === 'withheld' && claim.current_reason === 'source_or_privacy_admission' ? null : undefined
  const current = object(claim.current)
  if (claim.current_state !== undefined || claim.current_reason !== undefined || Object.keys(current).some(key => !quotedKeys.has(key)) ||
      typeof current.ref !== 'string' || !unitRef.test(current.ref) || current.ref === own ||
      !Number.isInteger(current.hops) || Number(current.hops) < 1 || current.hops === 1 && current.ref !== claim.superseding_unit_ref || object(current.value).type === 'object_ref' ||
      typeof current.observed_at !== 'string' || !Array.isArray(current.sources) || !current.sources.length) return
  const sources: string[] = []
  const quotes: [string, string][] = []
  for (const item of current.sources) {
    const { source_ref: ref, source_state: state, quote } = object(item)
    if (typeof ref !== 'string' || !ledgerSource.test(ref) || state !== 'available') return
    sources.push(ref)
    if (typeof quote === 'string') quotes.push([ref, quote])
  }
  const id = current.ref.slice('atomic_unit:'.length)
  return `development:quoted:${quotedBinding(id, { value: current.value, observedAt: current.observed_at,
    validFrom: current.valid_from, validUntil: current.valid_until, author: current.author ?? null, sources, quotes })}:${id}`
}

function issuedBinding(row: Record<string, unknown>, table: Record<string, unknown>,
  pageSources: ReadonlySet<unknown>, activeRefs: ReadonlySet<unknown>): string | undefined {
  if (typeof row.ref !== 'string' || !unitRef.test(row.ref) || typeof row.assertion_json !== 'string') return
  const claim = object(JSON.parse(row.assertion_json))
  // The reader names an empty predecessor list on a unit without admitted predecessors. It states
  // the same as no list. A filled list is bound as a set and recomputed from stored transitions;
  // a unit this page delivers as active cannot also be a replaced predecessor.
  const { predecessor_refs: predecessors, ...fields } = claim
  if (predecessors !== undefined && (!Array.isArray(predecessors) ||
      new Set(predecessors).size !== predecessors.length || predecessors.some(ref =>
        typeof ref !== 'string' || !unitRef.test(ref) || ref === row.ref || activeRefs.has(ref)))) return
  if (!Array.isArray(row.source_refs) || !row.source_refs.length) return
  const filled = Array.isArray(predecessors) && predecessors.length ? predecessors : undefined
  if (Object.keys(fields).some(key => !boundClaimKeys.has(key) && !presentationClaimKeys.has(key) && !retiredClaimKeys.has(key)) ||
      quotedReference(claim, row.ref) === undefined) return
  if (claim.current_validity !== undefined && claim.current_validity !== 'unconfirmed') return
  const value = object(claim.value)
  if (claim.knowledge_scope !== 'development' || typeof claim.subject_ref !== 'string' ||
      !isDevelopmentSubjectType(claim.subject_ref.split(':')[0]) ||
      typeof claim.label_key !== 'string' || !claim.label_key.startsWith('dev.') ||
      claim.value === undefined || value.type === 'object_ref' ||
      (claim.source_state !== undefined && claim.source_state !== 'active') ||
      [claim.unit_type, claim.support_state, claim.confirmation_state, claim.authority_class, claim.status,
        claim.lifecycle_state, claim.lifecycle_at, claim.lifecycle_recorded_at, claim.observed_at]
        .some(item => typeof item !== 'string') ||
      !claim.qualifiers || typeof claim.qualifiers !== 'object') return

  const sources: string[] = []
  const versions: [string, string][] = []
  for (const label of row.source_refs) {
    const source = object(typeof label === 'string' ? table[label] : undefined)
    const ref = source.source_ref
    // The unit's own origin must also be declared by the page that delivered it.
    if (typeof ref !== 'string' || !ledgerSource.test(ref) || source.source_state !== 'available' ||
        source.source_hash !== undefined || !pageSources.has(ref)) return
    sources.push(ref)
    if (source.source_version !== undefined) versions.push([ref, String(source.source_version)])
  }
  if (versions.length && versions.length !== sources.length) return
  const quotes: [string, string][] = []
  if (claim.source_quotes !== undefined) {
    if (!Array.isArray(claim.source_quotes)) return
    for (const item of claim.source_quotes) {
      const { source_ref: ref, quote } = object(item)
      if (typeof ref !== 'string' || !sources.includes(ref) || typeof quote !== 'string') return
      quotes.push([ref, quote])
    }
  }
  if (claim.object_links !== undefined && !Array.isArray(claim.object_links)) return
  const links = (claim.object_links as unknown[] | undefined)?.map(item => [object(item).object_ref_id, object(item).role])
  return developmentBinding(row.ref.slice(12), {
    subjectRef: claim.subject_ref, labelKey: claim.label_key, unitType: claim.unit_type, value: claim.value,
    qualifiers: claim.qualifiers, observedAt: claim.observed_at, validFrom: claim.valid_from, validUntil: claim.valid_until,
    supportState: claim.support_state, confirmationState: claim.confirmation_state, authorityClass: claim.authority_class,
    status: claim.status, lifecycleState: claim.lifecycle_state, lifecycleAt: claim.lifecycle_at,
    lifecycleRecordedAt: claim.lifecycle_recorded_at, transitionType: claim.lifecycle_transition_type,
    lifecycleReason: claim.lifecycle_reason, supersedingRef: claim.superseding_unit_ref,
    contradictionGroup: claim.contested === true ? claim.contradiction_group_id : null,
    sources, quotes, ...(versions.length ? { versions } : {}), ...(links ? { links } : {}),
    ...(claim.current_validity === 'unconfirmed' ? { currentValidity: 'unconfirmed' } : {}),
    ...(filled ? { predecessors: filled } : {}),
  })
}

/** A list of changes gives the address of an entry inside the read that opens it. */
const rowRef = (row: Record<string, unknown>) => row.ref ?? object(row.read).record_ref

export function workspaceEvidence() {
  let hasPage = false
  const sourceRefs = new Set<string>()
  const noteBodies = new Set<string>()
  const wikiReads = new Map<string, unknown>()

  function add(ref: unknown) {
    if (typeof ref === 'string') sourceRefs.add(ref)
  }

  function capture(page: Record<string, unknown>, id: unknown) {
    if (Array.isArray(page.records)) hasPage = true
    const provenance = object(page.provenance)
    const meta = object(page.read_adapter_meta)
    const refs = Array.isArray(provenance.source_refs) ? provenance.source_refs : []
    const development = new Map<string, string>()
    const view = object(meta.knowledge_view)
    // A list of changes over several stores has no area. Each of its rows names its store.
    if (Array.isArray(page.records)) for (const record of page.records) {
      const row = object(record), ref = rowRef(row)
      if ((view.area === 'development' || row.store === 'development') && typeof ref === 'string' && ref.startsWith('atomic_unit:') &&
          typeof row.development_state === 'string' &&
          ['observation', 'historical_record', 'agent_report', 'current', 'issue_reported', 'resolution_reported', 'superseded'].includes(row.development_state)) {
        const tag = row.qualification ?? 'clear'
        development.set(ref, 'development:' + row.development_state + ':' + tag + ':' + ref.slice(12))
        // The older entries quoted under it are evidence of their own and are checked again like it.
        if (Array.isArray(row.replaced)) for (const old of row.replaced) {
          const { ref, qualification } = object(old)
          add(typeof ref === 'string' && ref.startsWith('atomic_unit:')
            ? 'development:superseded:' + (qualification ?? 'clear') + ':' + ref.slice(12) : ref)
        }
      }
    }
    // Object pages carry no knowledge view. Their units may be headless, so only the development
    // gate can recheck them, and only when every issued value is bound to its own original.
    // Anything less stays an atomic_unit reference under the strict source check.
    if (meta.query_shape === 'knowledge.object_page' && object(meta.authority).entity === 'atomic_unit' &&
        Array.isArray(page.records)) {
      const table = object(object(meta.atomic_window).sources)
      const pageSources = new Set(refs)
      const conflicted = new Set<string>()
      const activeRefs = new Set(page.records.map(object)
        .filter(row => typeof row.assertion_json === 'string' && object(JSON.parse(row.assertion_json)).status === 'active')
        .map(row => row.ref))
      for (const record of page.records) {
        const row = object(record)
        if (typeof row.ref !== 'string') continue
        const binding = issuedBinding(row, table, pageSources, activeRefs)
        const path = binding && `development:issued:${binding}:${row.ref.slice(12)}`
        if (path) add(quotedReference(object(JSON.parse(String(row.assertion_json))), row.ref))
        // A development claim without its binding must fail before any generic source check can
        // admit it: a valid head proves the unit, not the delivered content.
        if (!path && row.ref.startsWith('atomic_unit:') && isDevelopmentClaim(row, table))
          add(`development:refused:${row.ref.slice(12)}:binding`)
        const earlier = development.get(row.ref)
        if (!path || (earlier && earlier !== path)) conflicted.add(row.ref)
        else development.set(row.ref, path)
      }
      // Dropping a development path because of a disagreeing duplicate is a refusal too.
      for (const ref of conflicted) if (development.delete(ref)) add(`development:refused:${ref.slice(12)}:binding`)
    }
    const addPath = (ref: unknown) => add(typeof ref === 'string' ? development.get(ref) ?? ref : ref)
    refs.forEach(addPath)
    if (Array.isArray(meta.source_refs)) meta.source_refs.forEach(addPath)
    if (meta.query_shape === 'knowledge.object_page' && typeof id === 'string' &&
        refs.some(ref => typeof ref === 'string' && ref.startsWith('object_projection:'))) {
      wikiReads.set(id, { records: [], read_adapter_meta: meta })
    }
    if (!Array.isArray(page.records)) return
    for (const record of page.records) {
      const row = object(record)
      addPath(row.ref ?? row.handle)
      if (typeof row.asset_version_id === 'string') add(`asset_version:${row.asset_version_id}`)
      if (typeof row.ref === 'string' && row.ref.startsWith('note:') &&
          (typeof row.body_text === 'string' || meta.query_shape === 'note.literal_search')) noteBodies.add(row.ref)
      if (meta.query_shape === 'chat.run_summary' && typeof row.thread_ref === 'string' &&
          typeof row.answer_ref === 'string' && row.ref === row.answer_ref && refs.includes(row.thread_ref) && refs.includes(row.ref))
        add('chat_run_answer:' + row.thread_ref.slice(12) + ':' + row.answer_ref.slice(13))
      add(row.matched_message_ref)
      if (Array.isArray(row.messages)) for (const message of row.messages) add(object(message).ref)
      if (row.format === 'sara.lagebild.model-view.v1' && Array.isArray(row.source_ref_index)) row.source_ref_index.forEach(add)
    }
  }

  function captureDirect(value: unknown) {
    const envelope = object(value)
    const page = envelope.result !== undefined ? object(envelope.result) : envelope
    capture(page, envelope.broker_run_id ?? object(envelope.receipt).id ?? object(page.receipt).id)
  }

  // Never let an unauthorized page poison already verified sibling reads.
  // The pending evidence remains private until its own authorization succeeds.
  async function admit(page: Record<string, unknown>, id: unknown, verify: (candidate: {
    sourceRefs: string[]; noteBodies: string[]; wikiReads: unknown[]; dealReceipts: string[]
  }) => Promise<void>) {
    const pending = workspaceEvidence()
    pending.capture(page, id)
    await verify({ sourceRefs: [...pending.sourceRefs], noteBodies: [...pending.noteBodies],
      wikiReads: [...pending.wikiReads.values()], dealReceipts: [] })
    pending.sourceRefs.forEach(add)
    pending.noteBodies.forEach(ref => noteBodies.add(ref))
    pending.wikiReads.forEach((value, key) => wikiReads.set(key, value))
    hasPage ||= pending.hasPage
  }

  return { sourceRefs, noteBodies, wikiReads, capture, captureDirect, admit, get hasPage() { return hasPage } }
}

/** Accept only actual workspace pages. A refusal or a malformed payload conveys no source authority. */
export function directReadEvidence(result: string, observe?: (envelope: Record<string, unknown>) => void) {
  const evidence = workspaceEvidence()
  const envelope = object(JSON.parse(result))
  if (Array.isArray(envelope.reads)) {
    for (const item of envelope.reads) {
      const leaf = object(item)
      if (leaf.status !== 'success') continue
      evidence.captureDirect(typeof leaf.result === 'string' ? JSON.parse(leaf.result) : leaf.result)
    }
  } else {
    evidence.captureDirect(envelope)
    observe?.(envelope)
  }
  if (!evidence.hasPage && !evidence.sourceRefs.size && !evidence.wikiReads.size) return
  return {
    sourceRefs: [...evidence.sourceRefs], wikiReads: [...evidence.wikiReads.values()],
    noteBodies: [...evidence.noteBodies], dealReceipts: [],
  }
}

/** What a page says about entries it does not show. */
export function leftOutNote(withdrawn: number, unconfirmed: number) {
  const missing = withdrawn + unconfirmed
  return `${missing} ${missing === 1 ? 'entry' : 'entries'} of this page left out: ${[withdrawn && `${withdrawn} withdrawn`,
    unconfirmed && `${unconfirmed} not confirmed by the source check`].filter(Boolean).join(', ')}. Name the number if completeness matters.`
}

/** Delivery can revoke an already listed entry or one of its quotes. Preserve the count, never its identity. */
function afterRefusal(overview: ChangeOverview, from: readonly unknown[], refused: (ref: unknown) => boolean) {
  const days = overview.days.map(day => ({ ...day }))
  const clock = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit' })
  const dayOf = (row: Record<string, unknown>) => {
    const at = Date.parse(String(row.observed_at))
    if (at >= Date.parse(overview.window.from) && at < Date.parse(overview.window.to))
      return days.find(day => day.day === clock.format(at))
  }
  for (const value of from) {
    const row = object(value), removed = refused(row.ref)
    if (removed) {
      const day = dayOf(row)
      if (day?.shown) { day.shown--; day.unreleased++ }
    }
    if (Array.isArray(row.replaced)) for (const old of row.replaced) {
      if (!removed && !refused(object(old).ref)) continue
      const day = dayOf(object(old))
      if (day?.quoted) day.quoted--
    }
  }
  return { ...overview, days, incomplete: true, release: refused(overview.release) ? null : overview.release }
}

/** The same result without the development entries its source check refused. They are counted with the reason, never named. */
export function withoutRefused(result: Record<string, unknown>, refused: ReadonlySet<string>): Record<string, unknown> | undefined {
  const page = result.result !== undefined ? object(result.result) : result
  if (!refused.size || !Array.isArray(page.records)) return
  const isRefused = (ref: unknown) => typeof ref === 'string' && ref.startsWith('atomic_unit:') && refused.has(ref.slice(12))
  let withdrawn = 0, unconfirmed = 0, quoted = 0
  const found = new Set<string>()
  const taken = (ref: unknown) => { found.add(String(ref).slice(12)) }
  const keptOf = new Map(page.records.map((record): [unknown, unknown[]] => {
    const row = object(record)
    const claim = typeof row.assertion_json === 'string' ? object(JSON.parse(row.assertion_json)) : {}
    if (isRefused(rowRef(row))) {
      taken(rowRef(row))
      if ((claim.status ?? row.status) === 'retracted') withdrawn++
      else unconfirmed++
      return [record, []]
    }
    if (Array.isArray(row.replaced) && row.replaced.some(old => isRefused(object(old).ref))) {
      const kept = row.replaced.filter(old => !isRefused(object(old).ref) || void taken(object(old).ref))
      quoted += row.replaced.length - kept.length
      return [record, [{ ...row, replaced: kept.map(old => {
        if (!isRefused(object(old).successor)) return old
        const { successor: _removed, ...visible } = object(old)
        return visible
      }) }]]
    }
    if (!isRefused(object(claim.current).ref)) return [record, [record]]
    // The older entry stays marked as replaced. Only the words of the newer one are missing.
    quoted++
    taken(object(claim.current).ref)
    const { current: _current, ...rest } = claim
    return [record, [{ ...row, assertion_json: JSON.stringify({ ...rest, current_state: 'withheld', current_reason: 'source_or_privacy_admission' }) }]]
  }))
  const records = page.records.flatMap(record => keptOf.get(record) ?? [])
  // The check of the rest no longer knows the refused entries. So each of them must have had a place of its own here,
  // and no row that stays may hold one, except where it only points to it.
  if ([...refused].some(id => !found.has(id) || besidePointers(records).some(text => text.includes(id)))) return
  const tableOf = (part: Record<string, unknown>) => object(object(object(part.read_adapter_meta).atomic_window).sources)
  const mentioned = (value: unknown) => new Set(JSON.stringify(value).match(/[a-z_]+:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g))
  // What only a refused entry rests on is no source of this result, nor of the part of it the entry came with.
  type Part = Record<string, unknown>
  const without = (part: Part, from: readonly unknown[], to: readonly unknown[], own = to, parts: { was: Part[]; is: Part[] } = { was: [], is: [] }) => {
    const meta = object(part.read_adapter_meta), provenance = object(part.provenance), table = tableOf(part)
    const labels = new Set(own.flatMap(record => Array.isArray(object(record).source_refs) ? object(record).source_refs as unknown[] : []))
    const sources = Object.fromEntries(Object.entries(table).filter(([label]) => labels.has(label)))
    const kept = mentioned([to, sources, parts.is.map(tableOf)]), before = mentioned([from, table, parts.was.map(tableOf)])
    const remaining = (refs: unknown) => Array.isArray(refs) ? refs.filter(ref => !isRefused(ref) && (kept.has(ref) || !before.has(ref))) : refs
    const digest = meta.query_shape === 'current_state.changes_digest'
    const partial = { status: 'partial', returned_count: to.length, complete_for_request: false, predicate_exhausted: false }
    const limited = digest && (from.length !== to.length || from.some(row => keptOf.get(row)?.[0] !== row))
    return { ...part, ...(limited ? { complete: false,
      ...(part.coverage ? { coverage: { ...object(part.coverage), ...partial } } : {}) } : {}), ...(part.provenance === undefined ? {} : { provenance: { ...provenance, source_refs: remaining(provenance.source_refs) } }),
      ...(part.read_adapter_meta === undefined ? {} : { read_adapter_meta: { ...meta,
        ...(limited ? { coverage: { ...object(meta.coverage), ...partial },
          ...(meta.knowledge_view ? { knowledge_view: { ...object(meta.knowledge_view), coverage: 'partial' } } : {}),
          ...(meta.change_overview ? { change_overview: afterRefusal(meta.change_overview as ChangeOverview, from, isRefused) } : {}),
          ...(object(meta.answerability).answerability === 'AUTHORITATIVE'
            ? { answerability: { ...object(meta.answerability), answerability: 'USEFUL_PARTIAL', reason_code: 'source_withheld' } } : {}),
        } : {}),
        ...(meta.source_refs === undefined ? {} : { source_refs: remaining(meta.source_refs) }),
        ...(object(meta.atomic_window).sources === undefined ? {} : { atomic_window: { ...object(meta.atomic_window), sources } }) } }) }
  }
  // A read of several pages lists each of them once more, with the number of rows it brought. Labels count per page,
  // and beside the rows stands the table of the last one.
  const was = Array.isArray(page.page_metadata) ? page.page_metadata.map(object) : []
  const counts = was.map(part => Number(part.record_count))
  if (was.length && counts.reduce((sum, count) => sum + count, 0) !== page.records.length) return
  let last: unknown[] = records
  const is = was.map((part, index) => {
    const start = counts.slice(0, index).reduce((sum, count) => sum + count, 0)
    const from = (page.records as unknown[]).slice(start, start + counts[index]!)
    last = from.flatMap(record => keptOf.get(record) ?? [])
    return { ...without(part, from, last), record_count: last.length }
  })
  const limitations = [withdrawn + unconfirmed > 0 && leftOutNote(withdrawn, unconfirmed),
    quoted && `${quoted} quoted ${quoted === 1 ? 'version' : 'versions'} of entries on this page left out: not confirmed by the source check.`].filter(Boolean)
  const rest: Part = without(page, page.records, records, last, { was, is }), meta = object(rest.read_adapter_meta)
  const cleaned = { ...rest, records, ...(was.length ? { page_metadata: is } : {}),
    read_adapter_meta: { ...meta, limitations: [...Array.isArray(meta.limitations) ? meta.limitations : [], ...limitations] } }
  const whole: Record<string, unknown> = result.result !== undefined ? { ...result, result: cleaned } : cleaned
  // Its identity or its words can also stand beside the records. Then nothing of the page can be shown. The table of
  // sources is left out of the words: what is still in it belongs to an entry that stays and is checked with it.
  const { records: _records, ...around } = cleaned, tables = [tableOf(cleaned), ...is.map(tableOf)]
  const beside = { ...whole, record_change_references: undefined, result: undefined, records: undefined, around }
  const remains = new Set(wording([records, tables]))
  const gone = wording([page.records, tableOf(page), was.map(tableOf)]).filter(text => text.length >= 24 && !remains.has(text))
  const named = JSON.stringify(beside)
  if ([...refused].some(id => named.includes(id)) || strings(beside, tables).some(line => gone.some(word => line.includes(word)))) return
  const overview = object(cleaned.read_adapter_meta).change_overview as ChangeOverview | undefined
  const deliveries = getChatTurnSnapshotScope()?.overviewDeliveries
  if (overview?.deliveryKey && deliveries?.has(overview.deliveryKey)) {
    // Repeated checks replace the cumulative count. A withheld quote alone also prevents completeness.
    const withheld = overview.days.reduce((n, day) => n + day.unreleased, overview.previouslyWithheld ?? 0)
    deliveries.set(overview.deliveryKey, Math.max(deliveries.get(overview.deliveryKey) ?? 0, withheld))
  }
  return whole.record_change_references === undefined ? whole
    : { ...whole, record_change_references: remainingChangeReferences(whole.record_change_references, whole) }
}

// These name another entry and say nothing of it.
const pointers = new Set(['superseding_unit_ref', 'predecessor_refs', 'contested_refs', 'supersedes_unit_ids'])
function besidePointers(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  return !value || typeof value !== 'object' ? [] : Object.entries(value).flatMap(([key, item]) => pointers.has(key) ? []
    : key === 'assertion_json' && typeof item === 'string' ? besidePointers(JSON.parse(item)) : besidePointers(item))
}

/** Every string below a value, without the subtrees `except`. */
function strings(value: unknown, except: readonly unknown[] = []): string[] {
  if (typeof value === 'string') return [value]
  return value && typeof value === 'object' && !except.includes(value) ? Object.values(value).flatMap(item => strings(item, except)) : []
}

/** What rows say in words: their text, title and quotes. References, times and paths are shared by many entries. */
function wording(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(wording)
  if (!value || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([key, item]) => key === 'assertion_json' && typeof item === 'string' ? wording(JSON.parse(item))
    : ['value', 'quote', 'title'].includes(key) ? [...strings(item), ...wording(item)] : wording(item))
}

/** The bindings name places by their position. After a row left, each keeps only the places where its record still stands. */
function remainingChangeReferences(value: unknown, after: Record<string, unknown>) {
  const marker = object(value)
  if (!Array.isArray(marker.bindings)) return value
  const places = new Map<string, string[]>()
  const walk = (item: unknown, path: string) => {
    if (typeof item === 'string') {
      const id = item.slice(item.lastIndexOf(':') + 1)
      places.set(id, [...places.get(id) ?? [], path])
    } else if (item && typeof item === 'object') for (const [key, child] of Object.entries(item))
      if (path || key !== 'record_change_references') walk(child, path + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1'))
  }
  walk(after, '')
  const kind = (path: string) => path.replace(/\/\d+(?=\/|$)/g, '/#')
  return { ...marker, bindings: marker.bindings.flatMap(item => {
    const binding = object(item)
    // The read itself is bound to the whole result.
    if (!Array.isArray(binding.paths) || !binding.paths.some(Boolean)) return [item]
    const known = new Set(binding.paths.map(path => kind(String(path))))
    const paths = (places.get(String(binding.id)) ?? []).filter(path => known.has(kind(path)))
    return paths.length ? [{ ...binding, paths }] : []
  }) }
}

/** The entries a source check refused by themselves, when the reader keeps the right to the rest. */
export function refusedEntries(error: unknown): ReadonlySet<string> | undefined {
  return error instanceof Error && error.message === 'SDK_SOURCE_NOT_AUTHORIZED'
    ? (error as Error & { entries?: ReadonlySet<string> }).entries : undefined
}

/** Other sources a check named one by one, as `kind:id`. */
function refusedSources(error: unknown): ReadonlySet<string> | undefined {
  return error instanceof Error && error.message === 'SDK_SOURCE_NOT_AUTHORIZED'
    ? (error as Error & { sources?: ReadonlySet<string> }).sources : undefined
}

/** The identities of everything a check refused by name. */
export function refusedIds(error: unknown): ReadonlySet<string> | undefined {
  return refusedEntries(error) ?? new Set([...refusedSources(error) ?? []].map(refusedId))
}

/** Why a whole page is withheld although the reader may read it. Undefined when the right itself is missing. */
export function withheldPageCode(error: unknown) {
  return !refusedEntries(error) ? undefined : (error as { unbound?: boolean }).unbound ? 'SDK_ENTRY_UNCONFIRMED' : 'SDK_SOURCE_CHANGED'
}

function withoutSources(result: Record<string, unknown>, sources: ReadonlySet<string>) {
  const { record_change_references: places, ...page } = result
  const kept = withoutRefusedSources(page, sources)
  if (!kept || places === undefined) return kept
  const remaining = remainingChangeReferences(places, kept), text = JSON.stringify(remaining).toLowerCase()
  return [...sources].some(ref => text.includes(refusedId(ref))) ? undefined : { ...kept, record_change_references: remaining }
}

/** A new result without the entries its own check refused, or the same error when nothing of it can be kept.
 * The caller checks the remaining result again before anyone sees it. */
export function withoutRefusedEntries(error: unknown, result: Record<string, unknown>) {
  const entries = refusedEntries(error), sources = refusedSources(error)
  const kept = entries ? withoutRefused(result, entries) : sources && withoutSources(result, sources)
  if (!kept) throw error
  return kept
}
