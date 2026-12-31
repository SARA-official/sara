import {
  OBJECT_WIKI_GENERATION_SCHEMA,
  WIKI_SECTION_KEYS,
  type ObjectWikiObjectType,
  type ObjectWikiPage,
  type ObjectWikiSemanticReview,
  type WikiAssignableSection,
  type WikiConfirmationState,
  type WikiLanguage,
  type WikiOmission,
  type WikiParticipationCensus,
  type WikiSectionKey,
  type WikiSourceCitation,
  type WikiSupportState,
  type WikiVirtualSource,
} from '@sara/contracts'
import { z } from 'zod'

import { TypedValueSchema, type TypedValue } from '../../atomic-units/AtomicUnitTypes'
import type { WikiAboutSubject } from './ObjectWikiAboutSubject'
import { WIKI_ASSIGNABLE_SECTIONS } from './ObjectWikiSectionMap'

/**
 * Server-side contracts of the LLM wiki projection over Atomic Units (AU6, design doc
 * docs/atomic-units/au-llm-wiki-e2e-design-2026-08-28.md section C). The wire contract lives in
 * `@sara/contracts`; everything here is what the generator, validator, renderer, and service share
 * and what never leaves the server.
 */
export { OBJECT_WIKI_PROJECTION_TYPE } from './ObjectWikiProjectionKeys'
export const OBJECT_WIKI_RECORD_TYPE = 'object_wiki' as const
/**
 * v2 (quality wave 2): three-layer composition per owner decision
 * — the summary states WHO the subject is first, then the
 * human layer, then the current state of shared work; items are grouped by topic via the new
 * per-unit `source` field; relative dates keep their phrase plus the unit's source date in
 * parentheses instead of a silent guess (owner decision).
 *
 * v3 (content budgeting, — the §27 follow-up proposed): a dedicated
 * `identity` section holds the "who is X" frame (units with a `person.*` label), the summary
 * budget grows so the three-layer narrative is not truncated by the identity layer, and every
 * section gets an item budget with the overflow counted into `coverage.omitted` — the page says
 * what it left out, never silently (owner rule). Both versions are generation identity
 * (computeObjectWikiFingerprint), so stored pages regenerate on next read; the capability
 * version is deliberately untouched.
 *
 * renderer v4 (owner decision): within-section order
 * is now STRICTLY newest-first by `observed_at`, the source date the page shows on each item. The
 * v2 topic-cluster / contested / lapsed-window ranking moved newer items below older ones (the
 * owner measured 28.10.2025 above 12.09.2025 above 03.02.2026). Only the renderer changed, so the
 * prompt version stays v3; the renderer version is part of the generation fingerprint, so bumping
 * it re-renders every stored page on its next read. The capability version stays untouched.
 *
 * renderer v5 / prompt v4 (defect A of the same decision): a `person.*` unit
 * whose about-subject is somebody OTHER than the page subject no longer renders under the
 * subject's own sections. The renderer routes it into `environment` from the unit's
 * `person_subject.v1` qualifier, and the prompt tells the writer which units those are so the
 * summary does not claim a third party's biography as the subject's. Both are generation
 * identity; the capability version stays untouched (a capability bump silently revokes rollout
 * grants, precedent #695).
 *
 * renderer v6 / prompt v5 (owner rule #1: the wiki
 * has to be complete; every cap that drops items must surface what it omitted AND offer a way
 * to page to the rest). Three changes, all on the DETERMINISTIC layer:
 *
 * 1. Home sections are unbounded. `OBJECT_WIKI_MAX_SECTION_ITEMS` (30) dropped units off the page
 *    outright — measured 2026-09-05 on the real contact page: 105 admitted units, 39 over the
 *    `identity` budget, 37 units with no item anywhere. `recent_changes` and `sources` keep their
 *    budgets because they are VIEWS of items that are on the page anyway, and they now page
 *    through `sections[].more = {count, unit_ids}` instead of counting into `coverage.omitted`.
 * 2. Every `coverage.omitted` entry carries the ids it is about (`unit_ids`, and `thread_ids` for
 *    a thread-level omission), so an omission can be fetched instead of merely counted.
 * 3. One declared home section per label key (`WIKI_SECTION_BY_LABEL_KEY`): the blanket
 *    `person.*` → `identity` rule buried all 28 `person.relation` units of the measured page in
 *    `identity` and left `relationships` empty. The prompt states the same table, which is why
 *    the prompt version moves with the renderer version.
 *
 * renderer v7 (same owner rule): the page also carries the units with NO
 * `atomic_unit_head` row, forbidden one by construction for a `historical_event` label — see
 * `ObjectWikiInputAssembler`. It moves because such a page can change without its unit set moving.
 *
 * renderer v8 (owner rule #1 again — the wiki must be complete, and anything
 * less ships WITH disclosure). The page now says who its statements are recorded as belonging to
 * (`coverage.attribution`), and the v5 third-party mechanism finally reaches the case it was
 * written for: an about-subject marker that records an ADDRESS rather than a contact ref. Zero of
 * the 166 stored markers carry a ref, so until now every one of them fell through the "cannot
 * tell" branch and rendered under the subject's own headings. The renderer version moves because
 * both the coverage block and the section a statement renders in change for a stored page. It also
 * carries the 0952 `participation` census onto stored pages: #918 added that field and changed what
 * `complete` means without moving any version constant, so until this bump a page already in
 * `object_projection` kept serving the old block on re-read.
 */
// v10 gives summary context the same source cues and requires dated practical working knowledge.
export const OBJECT_WIKI_PROMPT_VERSION = 'object-wiki-generation.v11' as const
// Contact v14 persists the source-backed work state, including fulfilled mail deliveries.
export const CONTACT_WIKI_PROMPT_VERSION = 'object-wiki-generation.v14' as const
export function objectWikiPromptVersionFor(objectType: ObjectWikiObjectType) {
  return objectType === 'contact' ? CONTACT_WIKI_PROMPT_VERSION : OBJECT_WIKI_PROMPT_VERSION
}
// v10 preserves complete literal source facts alongside deterministic statements and caveats.
// v11 renders an owner correction (assessment limitation OWNER_CORRECTION) verbatim, never merged.
// v12 fixed-text items show only the statement: no label prefix, no qualifier dump.
// v13 carries each rendered item's canonical admitted source statements into technical details.
// Earlier stored pages remain readable, with legacy loss disclosed until regeneration.
export const OBJECT_WIKI_RENDERER_VERSION = 'object-wiki-renderer.v15' as const
export { OBJECT_WIKI_INPUT_FINGERPRINT_SCHEMA } from './ObjectWikiProjectionKeys'
export const OBJECT_WIKI_PROJECTION_CAPABILITY_ID = 'atomic-units.wiki-projection' as const
export const OBJECT_WIKI_PROJECTION_CAPABILITY_VERSION = '1.0.0' as const
export const OBJECT_WIKI_EDIT_CAPABILITY_ID = 'semantics.wiki.edit' as const
export const OBJECT_WIKI_EDIT_CAPABILITY_VERSION = '1.0.0' as const
export const OBJECT_WIKI_WORKLOAD_KEY = 'semantic_memory.wiki_projection' as const
export const OBJECT_WIKI_WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000' as const

export const OBJECT_WIKI_READ_PAGE_LIMIT = 100
export const OBJECT_WIKI_MAX_HEADS = 300
/**
 * How many units the page ADMITS, and therefore renders. 150 → 250.
 *
 * Measured 2026-09-05 on the owner tenant's heaviest contact: 462 stored rows, 333 of them the
 * current unit of a head (all `exposure_state=active`), all 333 readable. At 150 the page admitted
 * 45% of what it can see. What stops it admitting all 333 is the persisted-content cap
 * `ATOMIC_UNIT_PROJECTION_CONTENT_MAX_BYTES` (524,288), which the adapter ASSERTS rather than
 * truncates — an oversized page would fail to persist at all. Measured: 50 units = 118,705 B,
 * 100 = 184,707 B, 150 = 257,427 B, 250 = 358,132 B (68% of the cap), i.e. ~1,200 B per admitted
 * unit over the measured range. 250 is where the measurement STOPS, not where the arithmetic says
 * the page breaks: extrapolating the last measured slope puts all 333 near 480 KB, still inside
 * the cap. The bound is the last size that was actually rendered and persisted, and raising it
 * further is a measurement, not a decision — the extrapolation is not evidence. Until then the
 * units past this bound are named by id in `coverage.omitted`, never silently dropped.
 */
/** Admission slots count equivalent assertion groups, not discarded original units. */
export const OBJECT_WIKI_MAX_UNITS = 250
/**
 * How many participating threads a page reads beyond its own subject (owner decision
 * a contact's page includes ALL atomic units from threads
 * the contact participates in). Each thread costs one AU4 read per page generation, so what this
 * bounds is the READ, not the resolver's row set: since an internal task the resolver returns
 * every unit-bearing thread and the assembler applies this budget, because only the assembler
 * knows what it actually read. The threads beyond it are named by `object_ref` id in
 * `coverage.omitted` as `participant_thread_budget_exceeded`, never merely counted.
 *
 * 40 → 150. 40 was below the real corpus and the disclosure was wrong about
 * it: the resolver's SQL asked for at most `MAX + 1` rows, so a contact in 106 unit-bearing
 * threads had 66 threads never read while the page said one was omitted. Measured 2026-09-05 in
 * the owner tenant: the two heaviest contacts sit in 106 unit-bearing threads each (860 / 809
 * thread units), the third in 42, everyone else in ≤ 7. Reading 40 threads plus the subject's own
 * ref took 26.4 s, i.e. ~0.6 s per thread, so 150 is ~90 s worst case for a corpus 1.4x larger
 * than anything measured — and generation is debounced and moving to a background job (issue
 * 0851), so this is not a per-request cost.
 */
export const OBJECT_WIKI_MAX_PARTICIPANT_THREADS = 150

/**
 * Labels a wiki page never renders.
 *
 * The line is ephemeral runtime state, NOT the `chat.` namespace. The canonical wiki definition
 * (design §27) names Decisions, Commitments and Questions as page sections, so
 * `chat.confirmed_decision`, `chat.commitment` and `chat.open_question` are legitimate page content
 * wherever they are bound — "decided: website feedback by Friday" bound to Nora is real knowledge
 * about Nora, not conversation noise. Excluding the whole namespace would have deleted three
 * sections' worth of content from every page.
 *
 * What the owner called noise is the pair below: the goal the user is currently pursuing and the
 * action pending in one thread. Those describe the state of a conversation, not the object, and
 * they are what made the first live extraction useless as contact context — a page asking "who is
 * Nora" answering "what is the user working on".
 *
 * The units are excluded from the page, never from the record: they stay stored, queryable, and
 * visible through the raw Atomic Context read the AU4 "Raw units" panel uses. The exclusion is
 * counted into `coverage.omitted` so the page says out loud that it left something out.
 *
 * An exact-id list rather than a registry lookup on purpose: this directory keeps its Atomic Units
 * coupling type-only (see `ObjectWikiInputAssembler`), and a runtime import of the label registry
 * would be a new boundary crossing for a rule that is two lines of policy. Exact ids, not a prefix,
 * so a new `chat.` label has to be classified deliberately instead of vanishing by default.
 */
export const OBJECT_WIKI_EXCLUDED_LABELS = Object.freeze([
  'chat.current_goal',
  'chat.pending_action',
] as const)

export function isObjectWikiExcludedLabel(labelKey: string, objectType?: ObjectWikiObjectType): boolean {
  // An owner's chat question is conversation history, not a supported statement about a person.
  // Keep sourced mail questions and separately asserted chat facts; no text classification.
  return (OBJECT_WIKI_EXCLUDED_LABELS as readonly string[]).includes(labelKey) ||
    (objectType === 'contact' && labelKey === 'chat.open_question')
}
export const OBJECT_WIKI_MAX_ITEMS = 200
export const OBJECT_WIKI_MAX_STATEMENT_CHARS = 400
/**
 * Summary budget, raised 600 → 1,000 with the identity section. Measured:
 * the #762 three-layer narrative ran ~570 chars against the 600 cap with only a THIN human
 * layer — the cap was already truncating the third layer as the person corpus filled in. 1,000
 * is ~1.75x the measured need and stays a short paragraph, not a page.
 */
export const OBJECT_WIKI_MAX_SUMMARY_CHARS = 1_000
/**
 * Content budgets of the two bounded VIEWS (re-scoped by issue 0855).
 *
 * There is no longer a budget on a HOME section. The 0842 per-section budget of 30 counted its
 * overflow into `coverage.omitted`, which was visible but not addressable and, worse, actually
 * removed knowledge from the page: measured 2026-09-05 on the real contact page (105 admitted
 * units, zero-LLM rendering), `identity` held 69 items, kept 30, and 37 of the 105 admitted units
 * ended up with no item in any section. Owner rule #1 rules that out,
 * so a home section now renders every unit it owns; the page is bounded where the INPUT is
 * bounded (`OBJECT_WIKI_MAX_UNITS`), which is disclosed with unit ids.
 *
 * `recent_changes` and `sources` are views of items that are on the page anyway — the recency
 * window duplicated all 150 items at 141 KB, 41% of the persisted payload — so they keep a
 * budget, and the rest is PAGED on the section itself as `more = {count, unit_ids}` instead of
 * being reported as an omission. Nothing is dropped: the units are in their home sections.
 * Sizing unchanged: `recent_changes` keeps the 40 newest changes, `sources` measured 47 distinct
 * citations on the real page and 60 keeps that index complete with headroom.
 */
export const OBJECT_WIKI_MAX_RECENT_CHANGES_ITEMS = 40
export const OBJECT_WIKI_MAX_SOURCE_ITEMS = 60
/**
 * How many ids one disclosure entry lists before it says it is listing a sample
 * (`unit_ids_truncated` / `thread_ids_truncated`). A disclosure that silently cut its own id list
 * would repeat the defect it exists to fix, so the flag is mandatory whenever the cut applies;
 * 500 ids is ~18 KB and covers every omission measured on real data (largest: 312).
 */
export const OBJECT_WIKI_MAX_DISCLOSED_IDS = 500
/** Historical v8 thresholds, retained for legacy compatibility and regression fixtures. */
export const OBJECT_WIKI_MAX_PAGE_LIMITATIONS = 32
export const OBJECT_WIKI_MAX_ITEM_LIMITATIONS = 16
/**
 * How many units the page WRITER narrates in one call. The flash writer's
 * reasoning burn scales with the unit count — measured ~600-660 reasoning tokens per unit (44
 * units → 23-29K reasoning), so the 150-unit corpus starved BOTH a 32,000 and a 64,000 output
 * budget (reasoning == output == cap, empty content, twice on 2026-09-05). 60 units projects to
 * ~36-40K reasoning ≈ 60% of the 64,000 budget. For contacts this bounds distinct groups chosen
 * across validated detailed items; summaries retain the full admitted pool. For other
 * object types selection is deterministic and mirrors the
 * page's own priority: `person.*` units first (the identity layer must reach the narrative),
 * then the assembler order (contested first, then newest). Units beyond the writer budget are
 * NOT dropped: they render deterministically in their sections and are counted in
 * `deterministic_items` — the page stays complete, the narrative covers the top of it. Part of
 * the generation fingerprint, so a change re-renders stored pages.
 */
export const OBJECT_WIKI_MAX_GENERATION_UNITS = 60
export const OBJECT_WIKI_RECENT_CHANGES_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
export const OBJECT_WIKI_GENERATION_DEBOUNCE_MS = 60_000
/**
 * Output budget of the page-writer call, calibrated live 2026-09-02 and
 * re-calibrated 2026-09-05. The flash-tier writer spends its REASONING
 * tokens inside `max_tokens` (an internal task pattern): the owner's 32-unit contact page measured
 * 21,862 completion tokens; once the corpus filled the 150-unit budget, completed runs measured
 * up to 31,507 output tokens — 98% of the previous 32,000 — and a 150-unit run then starved
 * (reasoning == output == 32,000 with EMPTY content, the exact #746 signature), which the
 * runtime surfaces as MODEL_FAILED and the page settles as the deterministic fallback. 64,000
 * is ~2x the measured maximum completion; a page whose units need more still settles
 * deterministically and self-heals on a later read. The budget is generation identity, so it is
 * part of `computeObjectWikiFingerprint`.
 */
export const OBJECT_WIKI_MODEL_MAX_TOKENS = 64_000

/**
 * The section map lives in `ObjectWikiSectionMap` — one closed question with
 * its own module, for the reason `ObjectWikiAboutSubject` was split out: this file sits just under
 * the <600 physical line bound the semantic-memory architecture fence enforces, and the table only
 * grows as the label vocabulary does. Re-exported here so every existing importer of the section
 * map keeps its single import site.
 */
export {
  WIKI_SECTION_BY_LABEL_KEY,
  WIKI_SECTION_BY_UNIT_TYPE,
  describeWikiSectionRule,
  sectionForUnit,
  sectionForUnitType,
} from './ObjectWikiSectionMap'
export { WIKI_ASSIGNABLE_SECTIONS }

/** Weakest wins: the later entry is the weaker state. */
export const WIKI_SUPPORT_STATE_WEAKNESS: readonly WikiSupportState[] = [
  'supported',
  'partially_supported',
  'unknown',
  'not_supported',
  'contradicted',
]
export const WIKI_CONFIRMATION_STATE_WEAKNESS: readonly WikiConfirmationState[] = [
  'user_confirmed',
  'system_confirmed',
  'unreviewed',
  'review_required',
  'user_rejected',
]

/** An unrecognised state never upgrades to a stronger one (AU04: unknown/partial is never fact). */
export function normalizeSupportState(value: string): WikiSupportState {
  return WIKI_SUPPORT_STATE_WEAKNESS.includes(value as WikiSupportState)
    ? (value as WikiSupportState)
    : 'unknown'
}

export function normalizeConfirmationState(value: string): WikiConfirmationState {
  return WIKI_CONFIRMATION_STATE_WEAKNESS.includes(value as WikiConfirmationState)
    ? (value as WikiConfirmationState)
    : 'unreviewed'
}

export function weakestSupportState(values: readonly WikiSupportState[]): WikiSupportState {
  return values.reduce<WikiSupportState>(
    (weakest, value) =>
      WIKI_SUPPORT_STATE_WEAKNESS.indexOf(value) > WIKI_SUPPORT_STATE_WEAKNESS.indexOf(weakest)
        ? value
        : weakest,
    'supported'
  )
}

export function weakestConfirmationState(
  values: readonly WikiConfirmationState[]
): WikiConfirmationState {
  return values.reduce<WikiConfirmationState>(
    (weakest, value) =>
      WIKI_CONFIRMATION_STATE_WEAKNESS.indexOf(value) >
      WIKI_CONFIRMATION_STATE_WEAKNESS.indexOf(weakest)
        ? value
        : weakest,
    'user_confirmed'
  )
}

export interface ObjectWikiSubject {
  readonly object_type: ObjectWikiObjectType
  readonly object_id: string
  readonly object_ref_id: string
  readonly display_name: string
}

export interface ObjectWikiInputSource {
  readonly source_ref: string
  readonly object_type: string
  readonly object_id: string
  readonly object_ref_id: string
  readonly observed_at: string | null
  readonly role: string
}

/** One Atomic Unit as the generator, validator, and renderer see it. */
export interface ObjectWikiInputUnit {
  readonly unit_id: string
  readonly alias: string
  readonly unit_type: string
  readonly label_key: string
  readonly value_text: string
  readonly qualifiers_text: string
  /**
   * Who this unit is ABOUT. `null` for every unit whose producer did not
   * write the marker — which is every unit stored before the extraction revision moved, and every
   * unit that is not `person.*`.
   */
  readonly about_subject: WikiAboutSubject | null
  /** Exact mail-header authors, used only to select shared work for the narrative, not biography. */
  readonly source_author_addresses?: readonly string[]
  readonly observed_at: string
  readonly valid_from: string | null
  readonly valid_until: string | null
  readonly support_state: WikiSupportState
  readonly confirmation_state: WikiConfirmationState
  readonly assessment_id: string
  readonly assessment_limitations: readonly string[]
  readonly contested: boolean
  readonly contradiction_group_id: string | null
  /**
   * Computed from a canonical record by a virtual-unit provider (Wave-1 §12.2) and never inserted
   * into `atomic_unit`, so the page's stored lineage cannot hold a row for it: the
   * `object_projection_unit` FK and its insert policy both require a stored unit. Set only for
   * such units; absent means a stored unit, and stored contact pages are unchanged by the flag.
   */
  readonly virtual?: true
  /** `null` for an append-only occurrence, which has no head at all — see `ObjectWikiAdmission`. */
  readonly head: {
    readonly head_key_hash: string
    readonly head_version: number
    readonly updated_at: string
  } | null
  readonly semantic_fingerprint: string
  readonly source_set_hash: string
  readonly evidence_set_hash: string
  readonly sources: readonly ObjectWikiInputSource[]
  readonly citations: readonly WikiSourceCitation[]
  /** value_text + qualifiers + label + subject name + source labels: the V3 grounding corpus. */
  readonly grounding_text: string
}

export interface ObjectWikiInput {
  readonly schema: typeof import('./ObjectWikiProjectionKeys').OBJECT_WIKI_INPUT_FINGERPRINT_SCHEMA
  readonly subject: ObjectWikiSubject
  readonly language: WikiLanguage
  readonly family_schema: string
  readonly units: readonly ObjectWikiInputUnit[]
  /** Equivalent assertions share one display/budget slot; every original stays in units. */
  readonly unit_groups?: readonly (readonly string[])[]
  /**
   * Every email address the tenant records for the page subject, normalized
   * (`normalizeWikiAddress`). NOT part of `subject`, which is persisted onto the page: this is
   * read-time identity used to decide who a statement is about, and it never reaches the payload.
   * Absent means the page could not look them up, and every address-shaped about-subject marker
   * degrades to `unresolved` instead of to a guess.
   */
  readonly subject_addresses?: readonly string[]
  readonly omitted: readonly WikiOmission[]
  readonly context_limitations: readonly string[]
  /**
   * How much of the subject's material the read considered, covered and left out (ledger issue
   * 0952). `null` when the subject has no threads to count. It is NOT part of the fingerprint:
   * the census describes the read, and a page must not be regenerated because a thread with no
   * units appeared.
   */
  readonly participation: WikiParticipationCensus | null
  /** Virtual-unit providers consulted for this subject; absent when the family has none. */
  readonly virtual_sources?: readonly WikiVirtualSource[]
  readonly unit_set_hash: string
  readonly assessment_ids: readonly string[]
  readonly heads: ReadonlyArray<readonly [string, number]>
  readonly contradiction_groups: readonly string[]
}

/** Family vocabulary: universal grammar, domain-honest words (owner-ratified AWC principle). */
export interface ObjectWikiFamilyVocabulary {
  readonly object_type: ObjectWikiObjectType
  readonly content_schema:
    | 'object_wiki.contact.v1'
    | 'object_wiki.initiative.v1'
    | 'object_wiki.company.v1'
    | 'object_wiki.user.v1'
  readonly subject_noun: Readonly<Record<WikiLanguage, string>>
  readonly prompt_hints: readonly string[]
  readonly section_emphasis: readonly WikiAssignableSection[]
}

const unitIdsSchema = z.array(z.string().min(1).max(64)).max(OBJECT_WIKI_MAX_UNITS)

/** Strict: an unknown field anywhere rejects the whole output (owner). */
export const ObjectWikiGenerationOutputSchema = z
  .object({
    schema: z.literal(OBJECT_WIKI_GENERATION_SCHEMA),
    summary: z.object({ statement: z.string(), unit_ids: unitIdsSchema }).strict(),
    items: z
      .array(
        z
          .object({
            section: z.enum(WIKI_ASSIGNABLE_SECTIONS),
            statement: z.string(),
            unit_ids: unitIdsSchema,
          })
          .strict()
      )
      .max(2000),
  })
  .strict()

export type ObjectWikiGenerationOutputParsed = z.infer<typeof ObjectWikiGenerationOutputSchema>

export interface ObjectWikiGenerationCounters {
  readonly llm_items_accepted: number
  readonly llm_items_dropped: Readonly<Record<string, number>>
  readonly deterministic_items: number
}

/** Stored (encrypted) in `object_projection.content_*`; the wire page is assembled from it. */
export interface ObjectWikiPersistedContent {
  readonly schema: ObjectWikiFamilyVocabulary['content_schema']
  readonly record_type: typeof OBJECT_WIKI_RECORD_TYPE
  readonly subject: ObjectWikiSubject
  readonly language: WikiLanguage
  readonly summary: ObjectWikiPage['summary']
  readonly sections: ObjectWikiPage['sections']
  readonly coverage: ObjectWikiPage['coverage']
  readonly limitations: readonly string[]
  /** Set only when the list above was cut at `OBJECT_WIKI_MAX_PAGE_LIMITATIONS`; see `ObjectWikiPage`. */
  readonly limitations_truncated?: true
  /**
   * Everything about HOW this page was generated that is not derived from the units, as one hash:
   * renderer version, prompt version, family schema, and the two budgets. The read path compares it
   * against the current constants to decide whether a stored page is owed a rewrite, which is the
   * whole reason it exists -- the alternative is recomputing the full fingerprint, and that means
   * reading every unit on every page view. Optional: pages written before 0851 do not carry it and
   * fall back to a renderer/prompt comparison.
   */
  readonly generation_identity?: string
  /**
   * The object_refs whose units this page covers: the subject, plus the email threads it
   * participates in. The read path counts unit heads newer than the page across exactly these, so
   * it can detect a new unit on a participating thread without resolving participation again --
   * that resolver alone measures 2.4 s at 106 threads. Optional for the same reason as above; a
   * page without it is watched on its subject only until its next regeneration.
   */
  readonly included_object_refs?: readonly string[]
  readonly generation: {
    readonly state: 'current' | 'deterministic'
    readonly reason: string | null
    readonly generated_at: string
    readonly fingerprint: string
    readonly prompt_version: string | null
    readonly renderer_version: string
    readonly model: { readonly provider: string; readonly name: string } | null
    readonly semantic_review?: ObjectWikiSemanticReview
  } & ObjectWikiGenerationCounters
}

// Hashing lives in `ObjectWikiIdentity`; re-exported so every existing import keeps working, and
// imported because the renderers below fall back to canonical JSON for a value they cannot type.
import { canonicalJson } from './ObjectWikiIdentity'

export {
  canonicalJson,
  computeObjectWikiFingerprint,
  computeObjectWikiGenerationIdentity,
  computeObjectWikiHeadKeyHash,
  computeObjectWikiUnitSetHash,
  computeWikiItemKey,
  sha256Hex,
} from './ObjectWikiIdentity'

export function isWikiSectionKey(value: string): value is WikiSectionKey {
  return (WIKI_SECTION_KEYS as readonly string[]).includes(value)
}

const BOOLEAN_TEXT: Readonly<Record<WikiLanguage, readonly [string, string]>> = {
  en: ['yes', 'no'],
  de: ['ja', 'nein'],
}

function objectRefText(ref: { object_type: string; object_id: string }): string {
  return `${ref.object_type}:${ref.object_id}`
}

/**
 * Deterministic `TypedValue` to string. Units carry no statement (au0 section 11 forbids an
 * authoritative display text), so this is the only text a unit contributes without a model.
 */
export function typedValueToText(value: unknown, language: WikiLanguage): string {
  const parsed = TypedValueSchema.safeParse(value)
  if (!parsed.success) return canonicalJson(value)
  return renderTypedValue(parsed.data, language)
}

function renderTypedValue(value: TypedValue, language: WikiLanguage): string {
  switch (value.type) {
    case 'string':
    case 'enum':
    case 'date':
    case 'datetime':
      return value.value
    case 'number':
      return String(value.value)
    case 'boolean':
      return value.value ? BOOLEAN_TEXT[language][0] : BOOLEAN_TEXT[language][1]
    case 'object_ref':
      return objectRefText(value.value)
    case 'quantity':
      return `${value.amount} ${value.unit}`
    case 'interval':
      return `${value.lower_inclusive ? '[' : '('}${renderTypedValue(value.lower, language)} .. ${renderTypedValue(value.upper, language)}${value.upper_inclusive ? ']' : ')'}`
    case 'structured':
      return renderStructuredValue(value, language)
    default:
      return canonicalJson(value)
  }
}

function renderStructuredValue(
  value: Extract<TypedValue, { type: 'structured' }>,
  language: WikiLanguage
): string {
  switch (value.schema_id) {
    case 'decision.v1':
      return [
        value.fields.summary,
        value.fields.outcome ? `-> ${value.fields.outcome}` : null,
        value.fields.target ? `(${objectRefText(value.fields.target)})` : null,
      ]
        .filter(Boolean)
        .join(' ')
    case 'commitment.v1':
      return [
        value.fields.action,
        value.fields.beneficiary ? `(${objectRefText(value.fields.beneficiary)})` : null,
        value.fields.due_at ? `${language === 'de' ? 'bis' : 'by'} ${value.fields.due_at}` : null,
      ]
        .filter(Boolean)
        .join(' ')
    case 'preference.v1':
      return `${value.fields.dimension}: ${value.fields.preference}`
    case 'working_note.v1':
      return value.fields.note
    case 'weekly_availability.v1':
      return `${value.fields.timezone}: ${value.fields.windows
        .map((window) => `${window.day} ${window.start}-${window.end}`)
        .join(', ')}`
    case 'relationship.v1':
      return `${value.fields.relation_type} ${objectRefText(value.fields.target)}`
    case 'source_literal.v1':
      return value.fields.quote
    default:
      return canonicalJson(value)
  }
}

/** Qualifier sets are small typed objects; rendered as `key: value` pairs minus schema fields. */
export function qualifiersToText(qualifiers: unknown): string {
  if (!qualifiers || typeof qualifiers !== 'object' || Array.isArray(qualifiers)) return ''
  return Object.entries(qualifiers as Record<string, unknown>)
    .filter(([key, entry]) => key !== 'schema_id' && key !== 'schema_version' && entry != null)
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([key, entry]) => `${key}: ${typeof entry === 'string' ? entry : canonicalJson(entry)}`)
    .join('; ')
}

export const OBJECT_WIKI_SOURCE_ADMISSION_CONTRACT_REVISION =
  'object-wiki-source-admission.v1' as const

export interface ObjectWikiSourceAdmissionManifest {
  readonly sourceObjectRefIds: readonly string[]
  readonly sourceAccountIds: readonly string[]
  readonly externalContainerIds: readonly string[]
  readonly chatMessageIds: readonly string[]
  readonly emailMessageIds: readonly string[]
  readonly emailThreadIds: readonly string[]
  readonly emailAttachmentIds: readonly string[]
}

export interface ObjectWikiSourceAdmissionCertification {
  readonly admitted: boolean
  readonly manifest: ObjectWikiSourceAdmissionManifest
}

/** Full current admission is a worker-side certification step; served reads use its stored marker. */
export interface ObjectWikiCachedSourceAdmission {
  certifyProjection(input: {
    tenantId: string
    userId: string
    objectRefId: string
    projectionId: string
    scopeObjectRefIds?: readonly string[]
  }): Promise<ObjectWikiSourceAdmissionCertification>
  certifySourceRefs(input: {
    tenantId: string
    userId: string
    sourceObjectRefIds: readonly string[]
    scopeObjectRefIds?: readonly string[]
  }): Promise<ObjectWikiSourceAdmissionCertification>
}
