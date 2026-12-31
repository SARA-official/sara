import {
  WIKI_SECTION_KEYS,
  type ObjectWikiPage,
  type WikiItem,
  type WikiSectionKey,
  type WikiSectionOverflow,
  type WikiSourceCitation,
} from '@sara/contracts'

import { expandObjectWikiUnitIds, objectWikiGroupIndex } from './ObjectWikiInputGroups'
import {
  countWikiAttribution,
  isWikiThirdPartyUnit,
  type WikiSubjectIdentity,
} from './ObjectWikiAboutSubject'
import type { ObjectWikiValidationResult } from './ObjectWikiGenerationValidator'
import { narratedUnits } from './ObjectWikiProjectionGenerator'
import {
  OBJECT_WIKI_MAX_DISCLOSED_IDS,
  OBJECT_WIKI_MAX_RECENT_CHANGES_ITEMS,
  OBJECT_WIKI_MAX_SOURCE_ITEMS,
  OBJECT_WIKI_RECENT_CHANGES_WINDOW_MS,
  OBJECT_WIKI_RECORD_TYPE,
  OBJECT_WIKI_RENDERER_VERSION,
  computeWikiItemKey,
  sectionForUnit,
  weakestConfirmationState,
  weakestSupportState,
  type ObjectWikiFamilyVocabulary,
  type ObjectWikiInput,
  type ObjectWikiInputUnit,
  type ObjectWikiPersistedContent,
} from './ObjectWikiProjectionContracts'

/**
 * Deterministic renderer (design section C). The model never writes served text: accepted LLM items
 * are bound to machine state derived from their cited units, and every unit no accepted item cites
 * is rendered from its typed value. Identical input therefore yields byte-identical output.
 *
 * Renderer v6 (owner rule #1) makes "complete" mean
 * what it says: every unit the assembler admitted is an item in exactly one HOME section, and
 * home sections carry no item budget. The v3 per-section budget of 30 counted its overflow into
 * `coverage.omitted`, which was visible but not addressable and actually removed knowledge — on
 * the real contact page, 37 of 105 admitted units had no item anywhere.
 *
 * The two sections that are VIEWS of the page rather than homes keep a budget, because their
 * items are duplicates of items the page already carries: `recent_changes` (a 30-day recency
 * window that duplicated all 150 items at 41% of the persisted payload) and `sources` (the
 * citation index). They page instead of dropping: `section.more = {count, unit_ids}` names what
 * the view does not list, and neither counts as an omission, because nothing is missing from the
 * page.
 */
export interface ObjectWikiRenderOptions {
  readonly input: ObjectWikiInput
  /** `null` renders the zero-LLM page. */
  readonly validation: ObjectWikiValidationResult | null
  readonly vocabulary: ObjectWikiFamilyVocabulary
  readonly now: Date
  readonly fingerprint: string
  readonly generation: {
    readonly state: 'current' | 'deterministic'
    readonly reason: string | null
    readonly model: { readonly provider: string; readonly name: string } | null
    readonly prompt_version: string | null
  }
}

/**
 * Assessment limitation the AU7 correction path writes on a replacement unit
 * (AtomicUnitGovernedSemanticAdapter.correctUnitHeads). Such a unit always renders verbatim.
 */
export const OWNER_CORRECTION_LIMITATION = 'OWNER_CORRECTION'

const SECTION_TITLES: Readonly<Record<WikiSectionKey, string>> = {
  identity: 'Identity',
  current: 'Current',
  recent_changes: 'Recent changes',
  decisions: 'Decisions',
  commitments: 'Commitments',
  open_loops: 'Open loops',
  risks: 'Risks',
  relationships: 'Relationships',
  environment: 'Environment / mentioned people',
  questions: 'Questions',
  sources: 'Sources',
}

export function renderObjectWikiContent(
  options: ObjectWikiRenderOptions
): ObjectWikiPersistedContent {
  const { input, validation, vocabulary, now } = options
  const unitsById = new Map(input.units.map((unit) => [unit.unit_id, unit]))
  const groups = objectWikiGroupIndex(input)
  // A generated paraphrase cannot consume a literal source fact, nor an owner's correction (it
  // replaces the statement: the owner's own words are the statement, and a model that
  // merges them into a neighbouring statement makes the correction unfindable on the page; measured
  // on Demo 2026-10-16, unit 4ef48233). Fall back to one deterministic item per cited unit,
  // including the other units of a mixed generated item.
  const accepted =
    validation?.status === 'accepted'
      ? validation.items
          .map((item) => ({
            ...item,
            unit_ids: expandObjectWikiUnitIds(item.unit_ids, groups),
          }))
          .filter(
            (item) =>
              !item.unit_ids.some((id) => {
                const unit = unitsById.get(id)
                return (
                  unit?.label_key === 'chat.source_fact' ||
                  unit?.assessment_limitations.includes(OWNER_CORRECTION_LIMITATION) === true
                )
              })
          )
      : []
  const cited = new Set(accepted.flatMap((item) => item.unit_ids))

  // Third-party re-sectioning (renderer v5, owner decision, ledger issue
  // 0854). An item whose cited units include a `person.*` statement about somebody other than the
  // page subject renders under `environment`, never under a section that reads as "what SARA knows
  // about <subject>". The decision is the SERVER'S, taken from the unit's about-subject qualifier,
  // so the model's section assignment cannot move a third-party fact into the subject's sections;
  // and one third-party unit in a merged item moves the whole item, because the item would
  // otherwise still state that fact under the subject's own heading.
  const subjectRefId = input.subject.object_ref_id
  // The page subject as the about-subject question needs it: its ref AND the
  // addresses it posts from. Without the addresses the ref alone answers nothing — zero of the
  // 166 stored markers carry one — so the 0854 mechanism was inert on live data.
  const subjectIdentity: WikiSubjectIdentity = {
    object_ref_id: subjectRefId,
    addresses: new Set(input.subject_addresses ?? []),
  }
  const renderedSection = (
    assigned: WikiSectionKey,
    units: readonly ObjectWikiInputUnit[]
  ): WikiSectionKey =>
    units.some((unit) => isWikiThirdPartyUnit(unit, subjectIdentity)) ? 'environment' : assigned

  const items: WikiItem[] = accepted.map((item) => {
    const units = item.unit_ids.map((unitId) => unitsById.get(unitId)).filter(isUnit)
    return buildItem(renderedSection(item.section, units), item.statement, 'llm', units)
  })
  let deterministicItems = 0
  for (const unit of input.units) {
    if (cited.has(unit.unit_id)) continue
    const members = groups.get(unit.unit_id) ?? [unit]
    for (const member of members) cited.add(member.unit_id)
    deterministicItems += 1
    items.push(
      buildItem(
        renderedSection(sectionForUnit(unit.unit_type, unit.label_key), members),
        deterministicStatement(unit, now, input.language, subjectIdentity),
        'deterministic',
        members
      )
    )
  }

  // The two bounded VIEWS (renderer v6). A home section has no budget at all
  // any more; these two keep theirs because every entry they hold is a duplicate of an item the
  // page already carries, and the rest is PAGED on the section — `more = {count, unit_ids}` —
  // rather than counted as an omission. `recent_changes` keeps the newest changes, `sources` the
  // most recently observed citations, so what the view drops is always its oldest tail.
  const sectionOverflow = new Map<WikiSectionKey, WikiSectionOverflow>()
  const withinBudget = <T extends { readonly unit_ids: readonly string[] }>(
    key: WikiSectionKey,
    ranked: readonly T[],
    budget: number
  ): T[] => {
    if (ranked.length > budget) {
      const rest = ranked.slice(budget)
      const unitIds = [...new Set(rest.flatMap((entry) => entry.unit_ids))]
      sectionOverflow.set(key, {
        count: rest.length,
        unit_ids: unitIds.slice(0, OBJECT_WIKI_MAX_DISCLOSED_IDS),
        ...(unitIds.length > OBJECT_WIKI_MAX_DISCLOSED_IDS
          ? { unit_ids_truncated: true as const }
          : {}),
      })
    }
    return ranked.slice(0, budget)
  }

  // `recent_changes` is the subject's own recency window, so a re-sectioned third-party item does
  // not reappear in it: the owner's decision MOVES those facts to one section rather than showing
  // them twice, once under a subject-framed heading. Nothing is dropped - every such item is in
  // `environment` in full.
  const recentThreshold = now.getTime() - OBJECT_WIKI_RECENT_CHANGES_WINDOW_MS
  const recentCandidates = items.filter(
    (item) => item.section !== 'environment' && latestHeadUpdate(item, unitsById) >= recentThreshold
  )
  const recentChanges = withinBudget(
    'recent_changes',
    [...recentCandidates].sort(
      (left, right) =>
        latestHeadUpdate(right, unitsById) - latestHeadUpdate(left, unitsById) ||
        compareStrings(left.item_key, right.item_key)
    ),
    OBJECT_WIKI_MAX_RECENT_CHANGES_ITEMS
  )
    .map((item) => ({ ...item, section: 'recent_changes' as const }))
    .map((item) => ({ ...item, item_key: computeWikiItemKey(item.section, item.unit_ids) }))

  const citationsByRef = new Map<string, WikiSourceCitation>()
  for (const unit of input.units) {
    for (const citation of unit.citations) citationsByRef.set(citation.source_ref, citation)
  }
  // Sources are an index of the page's citations, ordered newest-first by the same `observed_at`
  // every other section uses (renderer v4), so the whole page reads in one
  // consistent date order. `item_key` breaks ties for byte-identical output. The budget is applied
  // to the ITEMS, not the citations, so the overflow can name the units the unlisted citations
  // belong to (renderer v6).
  const sourceItem = (citation: WikiSourceCitation): WikiItem =>
    buildItem(
      'sources',
      citation.label,
      'deterministic',
      input.units.filter((unit) =>
        unit.citations.some((entry) => entry.source_ref === citation.source_ref)
      ),
      [citation]
    )
  const rankedCitations = [...citationsByRef.values()].sort(
    (left, right) =>
      compareStrings(right.observed_at ?? '', left.observed_at ?? '') ||
      compareCitations(left, right)
  )
  const keptCitations = withinBudget(
    'sources',
    rankedCitations.map((citation) => ({ citation, unit_ids: sourceItem(citation).unit_ids })),
    OBJECT_WIKI_MAX_SOURCE_ITEMS
  )
  const sourceItems = keptCitations
    .map((entry) => sourceItem(entry.citation))
    .sort(
      (left, right) =>
        compareStrings(right.observed_at ?? '', left.observed_at ?? '') ||
        compareStrings(left.item_key, right.item_key)
    )

  // Home sections carry NO item budget (renderer v6). `environment` never did
  //: it is the only place a third-party fact renders at all, so capping it
  // would be silent withholding rather than the overflow of a view that exists elsewhere — and
  // that argument turned out to hold for every home section, which is why the others lost their
  // budget too. The page is bounded where the INPUT is bounded (OBJECT_WIKI_MAX_UNITS), and that
  // bound names its units in `coverage.omitted`.
  const sections: ObjectWikiPage['sections'] = WIKI_SECTION_KEYS.map((key) => {
    const sectionItems =
      key === 'recent_changes'
        ? sortItems(recentChanges)
        : key === 'sources'
          ? sourceItems
          : sortItems(items.filter((item) => item.section === key))
    const more = sectionOverflow.get(key)
    return { key, items: sectionItems, ...(more ? { more } : {}) }
  })

  const contestedCount = input.units.filter((unit) => unit.contested).length
  // Only real omissions land here now: what the READ or the INPUT left out. A bounded view's
  // overflow is on the section as `more`, because those units are on the page in their home
  // section — reporting them here would say the page is incomplete when it is not.
  const omitted = input.omitted.filter((entry) => entry.count > 0)
  // The narrative covers validated contact choices, or the bounded writer window for other
  // objects. The summary and accepted items can only speak for part of the page. Other units
  // still render — deterministically, in their home section — so this is NOT an omission; it is
  // the page saying which of its own contents the narrative does not cover, by id.
  const narrativeExcluded = narrativeExclusion(input, validation)
  // Disclosed, not silent (owner rule #1): the cap below is the same kind
  // of bound as a disclosed id list, so it says when it applies. A page cut here is a page whose
  // coverage caveats are themselves incomplete, which is the one case a reader must not read as
  // "that is all of them".
  const limitations = [
    ...new Set([
      ...input.context_limitations,
      ...(validation?.status === 'rejected' ? [`GENERATION_REJECTED:${validation.detail}`] : []),
    ]),
  ]

  return {
    schema: vocabulary.content_schema,
    record_type: OBJECT_WIKI_RECORD_TYPE,
    subject: input.subject,
    language: input.language,
    summary:
      validation?.status === 'accepted' && validation.summary
        ? { statement: validation.summary.statement, unit_ids: [...validation.summary.unit_ids] }
        : null,
    sections,
    coverage: {
      unit_count: input.units.length,
      source_count: citationsByRef.size,
      contested_count: contestedCount,
      omitted,
      narrative_excluded: narrativeExcluded,
      // The denominator. Carried whether or not anything was left out, because
      // "1 of 194" and "194 of 194" are the same sentence with different numbers, and only one of
      // them is reassuring. `null` stays `null`: a subject with no threads gets no ratio.
      participation: input.participation,
      // Only when a provider was consulted: a contact page has none, and an older page reads the
      // same as before. A failed provider is also an `omitted` entry, so `complete` says so.
      ...(input.virtual_sources ? { virtual_sources: [...input.virtual_sources] } : {}),
      // Who these statements belong to. Only for a family whose facts come
      // from somebody's correspondence: an initiative page reads a canonical record, where "who
      // said this" is not a question the page can or should raise. Never omitted for a contact,
      // including an empty one — a census of zero is still an answer, and a reader who sees no
      // census must be able to conclude "this build does not say", not "everything is attributed".
      ...(input.subject.object_type === 'contact'
        ? { attribution: countWikiAttribution(input.units, subjectIdentity) }
        : {}),
      // Two conditions, not one, and the second is the point of the 0952 fix.
      // `omitted.length === 0` alone only ever asked whether the accounting had been TOLD about an
      // exclusion; a filter upstream of it could — and did — remove 193 of a contact's 194 threads
      // without any entry being written. The census is derived independently of the omission list,
      // so a future filter that forgets to disclose itself still cannot make this true.
      //
      // `attribution` is deliberately NOT a third condition. A page can read every thread its
      // subject took part in and still carry statements nobody can attribute; that is a fact about
      // the corpus, not a gap in this page's reading, and folding it into `complete` would make
      // every contact page in the tenant permanently incomplete and drain the word of meaning.
      complete: omitted.length === 0 && (input.participation?.omitted ?? 0) === 0,
    },
    limitations,
    generation: {
      state: options.generation.state,
      reason: options.generation.reason,
      generated_at: now.toISOString(),
      fingerprint: options.fingerprint,
      prompt_version: options.generation.prompt_version,
      renderer_version: OBJECT_WIKI_RENDERER_VERSION,
      model: options.generation.model,
      llm_items_accepted: accepted.length,
      llm_items_dropped: validation?.dropped ?? {},
      deterministic_items: deterministicItems,
    },
  }
}

/** Markdown view of a page. Derived only from the content, so identical JSON gives identical bytes. */
export function renderObjectWikiMarkdown(
  content: Pick<ObjectWikiPersistedContent, 'subject' | 'summary' | 'sections'>
): string {
  const lines: string[] = [`# ${content.subject.display_name}`, '']
  if (content.summary) lines.push(content.summary.statement, '')
  for (const section of content.sections) {
    lines.push(`## ${SECTION_TITLES[section.key]}`, '')
    if (section.items.length === 0) {
      lines.push('_Nothing recorded_', '')
      continue
    }
    for (const item of section.items) {
      const flags = [
        item.support_state,
        item.confirmation_state,
        item.contested ? 'contested' : null,
      ]
        .filter(Boolean)
        .join(', ')
      const sources = item.sources.map((source) => source.label).join('; ')
      lines.push(`- ${item.statement} (${flags})${sources ? ` -- ${sources}` : ''}`)
    }
    lines.push('')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

/**
 * Units outside the narrative: actual validated choices for contacts, input window otherwise.
 * `null` when there is no narrative to qualify — a deterministic or rejected generation makes no
 * claim about the corpus — or when the window covered every unit.
 */
function narrativeExclusion(
  input: ObjectWikiInput,
  validation: ObjectWikiValidationResult | null
): WikiSectionOverflow | null {
  if (validation?.status !== 'accepted') return null
  const narrated = new Set(
    expandObjectWikiUnitIds(
      input.subject.object_type === 'contact'
        ? [...validation.items.flatMap((item) => item.unit_ids), ...(validation.summary?.unit_ids ?? [])]
        : narratedUnits(input.units, input.unit_groups, input).map((unit) => unit.unit_id),
      objectWikiGroupIndex(input)
    )
  )
  const excluded = input.units
    .filter((unit) => !narrated.has(unit.unit_id))
    .map((unit) => unit.unit_id)
  if (excluded.length === 0) return null
  return {
    count: excluded.length,
    unit_ids: excluded.slice(0, OBJECT_WIKI_MAX_DISCLOSED_IDS),
    ...(excluded.length > OBJECT_WIKI_MAX_DISCLOSED_IDS
      ? { unit_ids_truncated: true as const }
      : {}),
  }
}

function buildItem(
  section: WikiSectionKey,
  statement: string,
  rendering: WikiItem['rendering'],
  units: readonly ObjectWikiInputUnit[],
  sources?: readonly WikiSourceCitation[]
): WikiItem {
  const unitIds = [...new Set(units.map((unit) => unit.unit_id))].sort()
  const unitsById = new Map(units.map((unit) => [unit.unit_id, unit]))
  const validFrom = units.map((unit) => unit.valid_from).filter(isString)
  const validUntil = units.map((unit) => unit.valid_until).filter(isString)
  const contested = units.some((unit) => unit.contested)
  const limitations = [
    ...new Set([
      ...units.flatMap((unit) => unit.assessment_limitations),
      ...(contested ? ['CONTESTED'] : []),
    ]),
  ].sort()
  const citations = new Map<string, WikiSourceCitation>()
  for (const citation of sources ?? units.flatMap((unit) => unit.citations)) {
    citations.set(citation.source_ref, citation)
  }
  return {
    item_key: computeWikiItemKey(section, unitIds),
    section,
    statement,
    rendering,
    unit_ids: unitIds,
    original_statements: unitIds.map((unitId) => ({
      unit_id: unitId,
      statement: unitsById.get(unitId)!.value_text,
    })),
    // Head-backed units only. `unit_heads` IS the AU7 precondition a
    // Confirm / Correct / Withdraw is fenced against, and a head-less historical unit has no head
    // version to fence on. Publishing an invented one would let a client submit an action AU7 must
    // reject anyway; leaving it out makes the item's action controls inert and lets the server
    // refuse with the real reason.
    unit_heads: [...units]
      .sort((left, right) => compareStrings(left.unit_id, right.unit_id))
      .flatMap((unit) =>
        unit.head
          ? [
              {
                unit_id: unit.unit_id,
                head_key_hash: unit.head.head_key_hash,
                head_version: unit.head.head_version,
              },
            ]
          : []
      ),
    support_state: weakestSupportState(units.map((unit) => unit.support_state)),
    confirmation_state: weakestConfirmationState(units.map((unit) => unit.confirmation_state)),
    contested,
    observed_at: maxIso(units.map((unit) => unit.observed_at)),
    valid_from: validFrom.length ? maxIso(validFrom) : null,
    valid_until: validUntil.length ? minIso(validUntil) : null,
    limitations,
    sources: [...citations.values()].sort(compareCitations),
    last_revision_id: null,
  }
}

function deterministicStatement(
  unit: ObjectWikiInputUnit,
  now: Date,
  language: string,
  subject: WikiSubjectIdentity
): string {
  // Only the statement itself is visible (owner, plan item 1.9 acceptance 2026-10-16): no registry
  // label prefix ("style note:", "source fact:") and no qualifier dump ("(fields: {})"). Both are
  // machine vocabulary; the section already says what kind of statement it is, and the qualifier
  // text stays where it is useful -- in the model's grounding input (ObjectWikiProjectionGenerator).
  // Measured on Demo: every non-empty qualifier set is a person_subject.v1 marker, which
  // `withoutWikiAboutSubject` already empties and the `about` prefix below renders as a name.
  // A lapsed validity window turns the statement into history (owner review 2026-09-02, ledger
  // note au-timebound-validity-20260902): the fact stays, marked as what USED to hold.
  const lapsed = isExpired(unit.valid_until, now)
  const prefix = lapsed
    ? language === 'de'
      ? `galt bis ${displayDate(unit.valid_until!)}: `
      : `was valid until ${displayDate(unit.valid_until!)}: `
    : ''
  const body = `${prefix}${unit.value_text}`
  // Who the statement is about, in front of it, for the `environment` section only (ledger issue
  // 0854). The name is the one the producer RECORDED as a qualifier, never one parsed out of the
  // statement, and it is never resolved to a contact: an unbound name stays an unbound name.
  // Skipped when the statement already carries it, so the common case does not read twice.
  const about = unit.about_subject?.subject_name
  return about && isWikiThirdPartyUnit(unit, subject) && !body.includes(about)
    ? `${about}: ${body}`
    : body
}

function isExpired(validUntil: string | null, now: Date): boolean {
  if (!validUntil) return false
  const time = Date.parse(validUntil)
  return Number.isFinite(time) && time < now.getTime()
}

/** DD.MM.YYYY of the Vienna calendar date, matching the prompt's source-date form. */
function displayDate(iso: string): string {
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return iso
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Vienna',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).formatToParts(new Date(time))
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? ''
  return `${part('day')}.${part('month')}.${part('year')}`
}

/**
 * When the page's knowledge behind one item last moved, for the `recent_changes` window.
 *
 * A head-less historical unit falls back to its `observed_at`: it has no head
 * write to date, and `observed_at` is the only recency it carries — the same date the item line
 * shows. That keeps the window honest in both directions: a decision recorded last week appears
 * under recent changes, and one from 2025 harvested last night does not, because nothing about it
 * changed, it was merely read for the first time.
 */
function latestHeadUpdate(
  item: WikiItem,
  unitsById: ReadonlyMap<string, ObjectWikiInputUnit>
): number {
  return Math.max(
    ...item.unit_ids.map((unitId) => {
      const unit = unitsById.get(unitId)
      return Date.parse(unit?.head?.updated_at ?? unit?.observed_at ?? '') || 0
    })
  )
}

/**
 * Within-section order, renderer v4 (owner decision):
 * STRICTLY newest-first by `observed_at` — the source date the page shows on every item line
 * (ObjectWikiItem promotes `observed_at`) — with `item_key` as the only
 * tiebreaker so identical input still renders byte-identically.
 *
 * This replaces the renderer-v2 grouping (owner decision):
 * v2 ordered by identity-first, then a topic cluster / contested / lapsed-window ranking, which
 * moved a NEWER item below an older one whenever the two sat in different topic clusters or the
 * newer one's validity window had lapsed. The owner measured that failure directly (28.10.2025
 * above 12.09.2025 above 03.02.2026). Expiry and contestation stay VISIBLE — the deterministic
 * statement still reads "was valid until …" and the item keeps its `contested` flag — but they no
 * longer pull an item out of date order. Applies identically to LLM and deterministic items.
 */
function sortItems(items: readonly WikiItem[]): WikiItem[] {
  return [...items].sort(
    (left, right) =>
      compareStrings(right.observed_at ?? '', left.observed_at ?? '') ||
      compareStrings(left.item_key, right.item_key)
  )
}

function compareCitations(left: WikiSourceCitation, right: WikiSourceCitation): number {
  return (
    compareStrings(left.label, right.label) || compareStrings(left.source_ref, right.source_ref)
  )
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function maxIso(values: readonly string[]): string | null {
  return values.length ? [...values].sort().at(-1)! : null
}

function minIso(values: readonly string[]): string | null {
  return values.length ? [...values].sort()[0]! : null
}

function isString(value: string | null): value is string {
  return typeof value === 'string'
}

function isUnit(value: ObjectWikiInputUnit | undefined): value is ObjectWikiInputUnit {
  return value !== undefined
}
