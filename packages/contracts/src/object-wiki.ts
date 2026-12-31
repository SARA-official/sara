// packages/contracts/src/object-wiki.ts — wire contract for the LLM wiki over Atomic Units (v1)
export const OBJECT_WIKI_PAGE_SCHEMA = 'sara.object-wiki-page.v1' as const
export const OBJECT_WIKI_GENERATION_SCHEMA = 'sara.object-wiki-generation.v1' as const
export const OBJECT_WIKI_CHANGE_REPORT_SCHEMA = 'sara.object-wiki-change-report.v1' as const
// `company` (2026-10-08 order,
// plan item AU6.company-wiki): a third page family on the same grammar as `contact`. It is fed by
// the units of the threads the company's current contacts take part in plus the units whose subject
// is the company; see docs/progress/object-wiki-company-2026-10-08.md.
// Registered user/tenant subjects support governed preference/note actions (1.15/1.19).
// Chat's object-page read families remain explicit below; no new preference kind is introduced.
export const OBJECT_WIKI_OBJECT_TYPES = ['contact', 'initiative', 'company', 'user', 'tenant'] as const
export type ObjectWikiObjectType = (typeof OBJECT_WIKI_OBJECT_TYPES)[number]
/**
 * The families SARA's `workspace_read` knowledge domain addresses: every page family, company
 * included (2026-10-08 rule "reachable data is never withheld from SARA"; an addition under
 * plan item AU6.consumer-migration). A company page is addressed as `company:<uuid>`, the reference
 * `workspace_read domain=company` already returns.
 *
 * Its own constant although it equals `OBJECT_WIKI_OBJECT_TYPES` today: the tool contract the model
 * is shown is a separate consumer (docs/atomic-units/au0-consumer-migration.md), so a family can be
 * taken out of SARA's reach here, in one place, without taking its page away from the web.
 */
export const OBJECT_WIKI_CHAT_READ_OBJECT_TYPES = [
  'contact',
  'initiative',
  'company',
] as const satisfies readonly ObjectWikiObjectType[]
export type ObjectWikiChatReadObjectType = (typeof OBJECT_WIKI_CHAT_READ_OBJECT_TYPES)[number]
export const WIKI_SECTION_KEYS = [
  // `identity` (v2 of this list): the "who is X" frame gets its own section —
  // the §27 follow-up proposed — so the identity layer no longer competes with work
  // state for room in `current`. Units with a `person.*` label render here.
  'identity',
  'current',
  'recent_changes',
  'decisions',
  'commitments',
  'open_loops',
  'risks',
  'relationships',
  // `environment` (v3 of this list, owner decision):
  // a `person.*` unit whose about-subject is somebody OTHER than the page subject belongs on the
  // page but not under "what SARA knows about <contact>". Nothing is withheld, it is re-sectioned.
  // Not model-assignable: the renderer routes items here deterministically from the unit's
  // about-subject qualifier, so a model that mislabels a section cannot move a third-party fact
  // into the subject's own sections, or a subject fact out of them.
  'environment',
  'questions',
  'sources',
] as const
export type WikiSectionKey = (typeof WIKI_SECTION_KEYS)[number]
export type WikiAssignableSection = Exclude<
  WikiSectionKey,
  'recent_changes' | 'sources' | 'environment'
> // model may assign
export type WikiSupportState =
  | 'supported'
  | 'partially_supported'
  | 'unknown'
  | 'contradicted'
  | 'not_supported'
export type WikiConfirmationState =
  | 'unreviewed'
  | 'system_confirmed'
  | 'user_confirmed'
  | 'user_rejected'
  | 'review_required'
export type WikiLanguage = 'de' | 'en'

/** Model output — validated server-side, never served directly. */
export interface ObjectWikiGenerationOutput {
  schema: typeof OBJECT_WIKI_GENERATION_SCHEMA
  summary: { statement: string; unit_ids: string[] }
  items: Array<{ section: WikiAssignableSection; statement: string; unit_ids: string[] }>
}
export interface WikiSourceCitation {
  source_ref: string // '<object_type>:<uuid>'
  object_type: string
  label: string // 'Chat · <thread title> · 29 Jul 2026 16:00'
  observed_at: string | null // ISO
  href: string | null // in-app link when the object has a page
}
/** Source-backed assessment of the work in this item; absence is legacy unknown. */
export type WikiWorkState = 'completed' | 'pending' | 'mixed' | 'unknown' | 'not_applicable'

export interface WikiItem {
  item_key: string // 'wi_' + 24 hex, stable for (section, unit set)
  section: WikiSectionKey
  statement: string
  /** Derived by the canonical profile reviewer, with the item's existing source lineage. */
  work_state?: WikiWorkState
  /** Legacy stored content was shortened. Current renderers preserve the entire statement. */
  statement_truncated?: true
  rendering: 'llm' | 'deterministic'
  unit_ids: string[]
  /** Canonical admitted unit values behind this rendered statement, retained for technical details. */
  original_statements?: Array<{ unit_id: string; statement: string }>
  unit_heads: Array<{ unit_id: string; head_key_hash: string; head_version: number }>
  support_state: WikiSupportState
  confirmation_state: WikiConfirmationState
  contested: boolean
  observed_at: string | null
  valid_from: string | null
  valid_until: string | null
  limitations: string[]
  /** Legacy stored content omitted caveats; a missing tail requires regeneration/source access. */
  limitations_truncated?: true
  sources: WikiSourceCitation[]
  last_revision_id: string | null
}
/**
 * One thing the page left out, and how to reach it (owner rule #1
 * "a silent cap is a rule-#1 violation" — every cap that drops items
 * must surface what it omitted AND offer a way to page to the rest).
 *
 * `reason` and `count` are unchanged, so every pre-0855 reader keeps working. What is new is that
 * the omission is ADDRESSABLE: `unit_ids` names the units the page does not carry, `thread_ids`
 * names the `object_ref` ids the omission is about — the participating threads the page never
 * read, or the subject's own ref when its head budget ran out. A reader — the chat read, the web
 * chrome, SARA herself — can therefore fetch exactly what is missing instead of being told only
 * that something is missing.
 *
 * The id lists are complete unless the matching `*_truncated` flag is `true`, which is the same
 * disclosed-truncation pattern the capability manifest already uses
 * (`omitted_capability_ids_truncated`): a bounded list that says it is bounded, never a silent one.
 */
export interface WikiOmission {
  reason: string
  count: number
  unit_ids?: string[]
  unit_ids_truncated?: true
  thread_ids?: string[]
  thread_ids_truncated?: true
}
/**
 * Every reason a wiki page can give for a unit it does not carry.
 *
 * The list is here rather than in the assembler that emits it because it has TWO readers: the
 * producer, which is typed against it so a new reason cannot appear without landing in this array,
 * and the web panel, which must have a human label for each one in each catalogue language and
 * whose test fails when it does not. That loop is the whole point — a reason added to core without
 * a label is exactly how `unit_budget_exceeded` reached a user's screen as a machine token.
 *
 * `WikiOmission.reason` stays `string`, deliberately: a page persisted by an older build can carry
 * a reason this build has never heard of, and a reader that narrowed the type would crash on it
 * instead of showing it. An unlabelled reason is rendered raw, never hidden (owner rule #1).
 */
export const WIKI_OMISSION_REASONS = [
  // What the underlying atomic-context read left out.
  'policy_filtered',
  'missing_source',
  'lineage_bound_exceeded',
  'incomplete_head',
  'invalid_contradiction',
  'contract_rejected',
  'historical_event_omitted',
  // What a read budget cut off, per ref and per half.
  'head_budget_exceeded',
  'event_budget_exceeded',
  'historical_units_unreadable',
  'participant_thread_budget_exceeded',
  'participant_thread_unreadable',
  // What never entered the candidate set at all. A participating thread the
  // page could not even offer to the read is an exclusion like any other, and until it was counted
  // here the page reported `complete: true` over material nothing had looked at: measured
  // 2026-09-08 in the owner tenant, one contact's page covered 1 of her 194 threads and said it
  // was complete.
  'participant_thread_without_units',
  'participant_thread_unresolved',
  // What the page itself decided not to render, or could not fit.
  'ephemeral_work_state_excluded',
  'unit_budget_exceeded',
  'historical_unit_budget_exceeded',
  // A virtual-unit provider the page consults (an initiative's canonical record) could not be
  // read; `coverage.virtual_sources` names the provider and the reason. Never a silent empty page.
  'virtual_units_unavailable',
] as const
export type WikiOmissionReason = (typeof WIKI_OMISSION_REASONS)[number]
/**
 * Why a field the Wave-1 spec (§12.2) names produced no virtual unit.
 *
 * `field_empty`: the canonical column or child table holds nothing for this subject.
 * `no_canonical_source`: no table in this repository carries the field (strategic theme,
 * milestones). `value_not_registered`: a value the closed label vocabulary has no member for.
 */
/**
 * Who the statements on a page are recorded as belonging to.
 *
 * A contact's wiki page is assembled from every thread the contact took part in, with no author
 * filter (owner decision). That is deliberate — but it means
 * the heading "What SARA knows about X" sits above three quite different kinds of statement, and
 * before this census the page rendered all three identically:
 *
 * - `subject`: the producer recorded the statement as the subject's own or as being about them.
 * - `other`: the producer recorded a different person, by a contact ref that is not the subject's
 *   or by an address that is not one of theirs. These are NOT about the page subject.
 * - `unresolved`: the producer recorded somebody, and the page could not decide who. Never
 *   silently counted as the subject.
 * - `unattributed`: no record of who at all. The statement appeared in a conversation the subject
 *   took part in; anybody in that thread could have said it.
 *
 * `total` is the denominator and equals the sum of the four, so a reader can always see the ratio
 * rather than a bare count. Absent or `null` on a page whose subject has no attribution model at
 * all (an initiative reads its facts from a canonical record, not from somebody's correspondence)
 * and on every page persisted before this field existed — which is why every consumer must treat
 * absence as "this page does not say", never as "everything is attributed".
 */
export interface WikiAttributionCensus {
  total: number
  subject: number
  other: number
  unresolved: number
  unattributed: number
}
export const WIKI_VIRTUAL_ABSENCE_REASONS = [
  'field_empty',
  'no_canonical_source',
  'value_not_registered',
] as const
export type WikiVirtualAbsenceReason = (typeof WIKI_VIRTUAL_ABSENCE_REASONS)[number]
/**
 * One virtual-unit source the page consulted (Wave-1 spec §12.1): units computed from canonical
 * domain tables rather than read from `atomic_unit`. An initiative page has no stored supply, so
 * this block is what tells a reader where its facts came from — and, when the record could not be
 * read, that the page is empty for THAT reason and not because SARA knows nothing.
 */
export interface WikiVirtualSource {
  /** Registry key, e.g. `virtual_unit.initiative.v1`. Never shown raw; readers label the source. */
  provider_key: string
  object_type: ObjectWikiObjectType
  status: 'read' | 'unavailable'
  /** Units the provider produced (before admission). 0 with `status: 'read'` is an empty record. */
  unit_count: number
  /** Every spec field that produced no unit, with the reason. Empty when everything is present. */
  absent: Array<{ field: string; reason: WikiVirtualAbsenceReason }>
  /** Machine code for `status: 'unavailable'`; readers label it and keep the raw value. */
  reason?: string
}
/**
 * Every machine code a wiki page can carry in `limitations`, and the same contract as above: the
 * panel needs a label for each one in each language, and an unknown one is shown raw.
 *
 * Two of them are COMPOUND — `HISTORICAL_READ_DISABLED:<state>` and `GENERATION_REJECTED:<detail>`
 * — because the code carries a detail the page has no other field for. Readers split on the first
 * `:` and label both halves; the details are listed separately for that reason.
 */
export const WIKI_PAGE_LIMITATION_CODES = [
  // What the atomic-context read reports about its own coverage
  // (`AtomicUnitViewService.limitationsFor`, `AtomicContextService.currentRead`).
  'SOURCE_POLICY_FILTERED',
  'MISSING_SOURCE',
  'LINEAGE_BOUND_EXCEEDED',
  'INCOMPLETE_HEAD',
  'INVALID_CONTRADICTION',
  'CONTRADICTION_ASSERTIONS_OMITTED',
  'SCAN_BOUND_REACHED',
  'PROFILE_SELECTION_FILTERED',
  'CONTRACT_VALUE_REJECTED',
  'PREPARED_GENERATION_MISSING',
  'PREPARED_GENERATION_NOT_CURRENT',
  'PREPARED_REQUIREMENTS_OMITTED',
  'SOURCE_CHANGED_DURING_READ',
  // The tenant's source-coverage snapshot (`SemanticSourceCoverageService`).
  'REQUIREMENT_AGGREGATE_UNAVAILABLE',
  'REQUIREMENT_WORK_OPEN',
  'REQUIREMENT_WORK_RETRYING',
  'REQUIREMENT_GENERATION_STALE',
  'REQUIREMENT_AGGREGATE_BOUNDED',
  'LEGACY_UNVERSIONED_LINEAGE',
  'SOURCE_COVERAGE_UNKNOWN',
  'SOURCE_COVERAGE_PAUSED',
  'SOURCE_COVERAGE_CANCEL_REQUESTED',
  'SOURCE_COVERAGE_EXPANDING',
  'SOURCE_REPROCESS_REQUIRED',
  'SOURCE_COVERAGE_PARTIAL',
  'SOURCE_POLICY_INVALIDATING',
  'SOURCE_COVERAGE_SCANNING',
  'SOURCE_COVERAGE_BLOCKED',
  'SOURCE_COVERAGE_FAILED',
  'SOURCE_COVERAGE_CANCELLED',
  'SOURCE_COVERAGE_IDLE',
  // The occurrence half and the relation section of the same read.
  'HISTORICAL_EVENT_LIMIT_REACHED',
  'HISTORICAL_EVENTS_OMITTED',
  'HISTORICAL_EVENTS_CONTRACT_REJECTED',
  'HISTORICAL_EVENTS_NOT_INCLUDED_IN_V1',
  'RELATIONS_OMITTED',
  'RELATIONS_CONTRACT_REJECTED',
  'RELATIONS_NOT_INCLUDED_IN_V1',
  'RELATION_VIEW_UNAVAILABLE',
  'RELATION_LIMIT_REACHED',
  // The completeness verdict (`AtomicRequirementCompletenessProjector`).
  'COMPLETENESS_READ_BOUNDED',
  'COMPLETENESS_UNAVAILABLE',
  'SOURCE_IDENTITY_UNKNOWN',
  'PLANNED_SEGMENTS_NOT_TERMINAL',
  'PROPOSALS_UNRECONCILED',
  'HEAD_PUBLICATION_INCOMPLETE',
  'REPRESENTATION_NOT_CURRENT',
  'EMBEDDING_INDEX_REVISION_MISMATCH',
  'RETRYABLE_WORK_REMAINING',
  'SOURCE_HASH_DIVERGED',
  // Why this page is not a written-up page at all.
  'ROLLOUT_DECISION_INCOMPLETE',
  'HEAD_CONFLICT',
  'DISABLED',
  'UNAVAILABLE',
  // The heads of the compound codes: `<HEAD>:<detail>`.
  'HISTORICAL_READ_DISABLED',
  'ROLLOUT_DENIED',
  'GENERATION_REJECTED',
] as const
export type WikiPageLimitationCode = (typeof WIKI_PAGE_LIMITATION_CODES)[number]
/**
 * The tail half of a compound limitation code, where that tail IS a closed set: the rollout state
 * behind `HISTORICAL_READ_DISABLED:<state>` and `ROLLOUT_DENIED:<state>`.
 *
 * `GENERATION_REJECTED:<detail>` deliberately has no entry here — its tail is the validator's own
 * free text (the first three schema issues), which cannot be enumerated and must be shown verbatim.
 */
export const WIKI_PAGE_LIMITATION_DETAILS = [
  'decision_applied',
  'decision_missing',
  'decision_invalid',
  'decision_store_unavailable',
  'emergency_disabled',
] as const
export type WikiPageLimitationDetail = (typeof WIKI_PAGE_LIMITATION_DETAILS)[number]
/**
 * The rest of a section that is a bounded VIEW of the page rather than a home for units
 * (`recent_changes`, `sources`). Nothing named here is missing from the page: every unit still
 * renders as an item in its own home section. `more` says how many further entries the view would
 * hold and which units they are, so the view can be paged instead of silently cut.
 *
 * A home section never carries `more`: since renderer v6 home sections are unbounded, so every
 * admitted unit is an item on the page.
 */
export interface WikiSectionOverflow {
  count: number
  unit_ids: string[]
  unit_ids_truncated?: true
}
/**
 * The background regeneration job for one page, as the page reports it.
 *
 * A read never generates (owner ruling):
 * it serves what is stored and enqueues. This block is what makes that honest rather than silent —
 * whether a job is waiting, running or failed, since when, and how far the served page is behind
 * its units. Every field is machine state; the chrome and the chat read render it verbatim.
 */
export interface ObjectWikiRegenerationState {
  /**
   * `queued` — a job exists and has not started (it waits out the unit-change debounce).
   * `running` — a worker claimed it. `failed` — the last attempt failed and no job is pending;
   * the page below is the previous rendering and stays visible. `none` — no job.
   */
  status: 'none' | 'queued' | 'running' | 'failed'
  /**
   * Units whose head moved after the served page was generated: what the page does not yet say.
   * `null` when nothing is stored, because "behind by 0" and "no page yet" are different answers.
   */
  units_newer_than_page: number | null
  queued_at: string | null
  started_at: string | null
  last_error_at: string | null
  last_error_reason: string | null
}
export interface ObjectWikiSemanticReviewEvent {
  candidate_id: string
  outcome: 'reworded' | 'rejected'
  verdict:
    | 'supported'
    | 'embellished'
    | 'wrongly_combined'
    | 'stale'
    | 'source_unavailable'
    | 'missing_material_context'
    | 'current_state_unverified'
    | 'target_language_unverified'
  original_statement: string
  replacement_statement: string | null
  unit_ids: string[]
  source_refs: string[]
}
export interface ObjectWikiSemanticReview {
  schema: 'object_wiki.semantic_review.v1'
  reviewed_at: string
  events: ObjectWikiSemanticReviewEvent[]
}
export interface ObjectWikiGenerationState {
  /**
   * `regenerating` is `stale`/`deterministic` with a job actually queued or running for it — the
   * distinction the owner asked for: a page nobody is rewriting must not look like one that is
   * being rewritten. `in_progress` stays true for every `regenerating` page so pre-0851 readers
   * of this contract keep their meaning.
   */
  state: 'current' | 'stale' | 'regenerating' | 'deterministic' | 'disabled' | 'unavailable'
  in_progress: boolean
  reason: string | null // 'WORKLOAD_DISABLED' | 'GENERATION_REJECTED' | 'ROLLOUT_DENIED' | …
  generated_at: string | null
  fingerprint: string | null // sha256 hex, wiki_input_fingerprint
  prompt_version: string | null
  renderer_version: string
  model: { provider: string; name: string } | null
  llm_items_accepted: number
  llm_items_dropped: Record<string, number>
  deterministic_items: number
  /** Only changed statements are retained; an empty list means every candidate was kept. */
  semantic_review?: ObjectWikiSemanticReview
  regeneration: ObjectWikiRegenerationState
}
/**
 * How much of a subject's material this page was assembled from.
 *
 * The page used to account only for what it had been HANDED: threads carrying no atomic unit were
 * filtered out of the candidate set before any accounting ran, so they could never be reported as
 * omitted and `complete: true` was a statement about the filtered set rather than about the
 * subject. This census is the denominator that makes the verdict falsifiable.
 *
 * `considered = covered + omitted` always holds.
 */
export interface WikiParticipationCensus {
  /** Every thread the subject takes part in, before any filter. */
  considered: number
  /** Threads this page actually read units from. */
  covered: number
  /** `considered - covered`: threads whose content never reached the page. */
  omitted: number
}
/** Contact-only navigation over the canonical eleven Wiki sections. View sections are not counted twice. */
export interface ContactWikiPresentation {
  chapters: Array<{
    key: 'identity' | 'current' | 'decisions' | 'issues' | 'surroundings'
    sections: WikiSectionKey[]
    item_count: number
    items: Array<{ item_key: string; section: WikiSectionKey; ordinal: number }>
  }>
  source_register: {
    count: number
    entries: Array<{
      ordinal: number
      source_ref: string
      label: string
      observed_at: string | null
      href: string | null
    }>
  }
  omissions: { count: number; listed_id_count: number; ids_truncated: boolean }
  raw_units: { count: number; unit_ids: string[] }
}
export interface ContactWikiCollectionPage {
  collection: 'sources' | 'raw_units' | 'omissions'
  projection_id: string | null
  count: number
  entries: ContactWikiPresentation['source_register']['entries'] | string[] | WikiOmission[]
  page_info: { page_size: number; has_more: boolean; next_cursor: string | null }
  complete: boolean
  limitation: 'omission_ids_truncated' | null
}
export interface ObjectWikiPage {
  schema: typeof OBJECT_WIKI_PAGE_SCHEMA
  /** Entries of the stored page that rest on sources this reader cannot open. Absent when none. */
  left_out?: { entries: number }
  subject: {
    object_type: ObjectWikiObjectType
    object_id: string
    object_ref_id: string
    display_name: string
  }
  language: WikiLanguage
  projection: { projection_id: string; head_version: number; unit_set_hash: string } | null
  summary: { statement: string; unit_ids: string[] } | null
  // All eleven keys, always. `more` appears only on the bounded views (`recent_changes`,
  // `sources`); a home section holds every admitted unit it owns (renderer v6).
  sections: Array<{ key: WikiSectionKey; items: WikiItem[]; more?: WikiSectionOverflow }>
  /** Derived presentation only; the canonical sections and projection remain unchanged. */
  contact_presentation?: ContactWikiPresentation
  coverage: {
    unit_count: number
    source_count: number
    contested_count: number
    omitted: WikiOmission[]
    /**
     * Units that ARE on the page but that the model never saw: the writer call narrates a bounded
     * window of the corpus, so the summary and the LLM items can only speak for part of it
     *. Absent or `null` when the whole page is deterministic, or when the
     * window covered every unit. Naming the ids is what lets a reader tell "the summary does not
     * mention this" apart from "SARA does not know this".
     */
    narrative_excluded?: WikiSectionOverflow | null
    /**
     * The virtual-unit providers this page consulted (initiative pages, since AU6 initiative unit
     * supply v1). Absent on pages persisted before it and on contact pages, which have no enabled
     * provider. A provider that failed is listed with `status: 'unavailable'` AND counted in
     * `omitted` under `virtual_units_unavailable`, so `complete` is false.
     */
    virtual_sources?: WikiVirtualSource[]
    /**
    /**
     * The census of the subject's own material, so `complete` has a denominator (ledger issue
     * 0952). `considered` is every thread the subject participates in, `covered` the ones this
     * page actually read units from, `omitted` the difference — and `coverage.omitted` carries
     * the reason class for each part of that difference.
     *
     * `null` for a subject with no participation model (an initiative): a page that cannot count
     * its material must not invent a denominator for it. Absent on pages persisted before this
     * field existed, which is why readers must treat missing and `null` alike.
     */
    participation?: WikiParticipationCensus | null
    /**
     * Who the statements on this page are recorded as belonging to.
     *
     * A sibling of `participation`, not a variant of it, and both must be read: `participation`
     * answers "how much of this person's correspondence did the page look at", `attribution`
     * answers "whose statements are these". A page can be complete on the first and badly
     * misleading on the second.
     *
     * `null`/absent means the page makes no claim either way; see `WikiAttributionCensus`.
     */
    attribution?: WikiAttributionCensus | null
    /**
     * True when no admitted unit is missing from the page AND nothing was excluded before the page
     * could look at it. A bounded VIEW (`recent_changes`, `sources`) reporting `more` does not make
     * a page incomplete — the units it does not list are on the page in their home sections.
     * Neither does `narrative_excluded`, for the same reason: those units render, the summary just
     * does not speak for them.
     */
    complete: boolean
  }
  generation: ObjectWikiGenerationState
  actions: { enabled: boolean; reason: string | null }
  limitations: string[]
  /**
   * `true` when the page's limitation list was cut at `OBJECT_WIKI_MAX_PAGE_LIMITATIONS` (32).
   * `WIKI_PAGE_LIMITATION_CODES` holds more codes than that, so a badly covered page really can
   * carry more caveats than the page lists — and a reader who is shown 32 of them with nothing
   * said is being told the caveats are complete when they are not.
   */
  limitations_truncated?: true
}
// GET /api/knowledge/wiki/:objectType/:objectId?language=de|en
export type ObjectWikiPageResponse =
  | { status: 'ok'; page: ObjectWikiPage }
  | {
      status: 'error'
      error: {
        code:
          | 'WIKI_SUBJECT_NOT_FOUND'
          | 'WIKI_DISABLED'
          | 'WIKI_ROLLOUT_DENIED'
          | 'WIKI_READ_FAILED'
          | 'INVALID_REQUEST'
          | 'AUTH_REQUIRED'
        message: string
      }
    }

/** A passage is quoted only from the cited, still-authorized source version. */
export type WikiEvidencePeekResponse =
  | {
      status: 'ok'
      evidence: {
        projection_id: string
        item_key: string
        claim: string
        source_ref: string
        why_cited:
          | 'supporting'
          | 'contradicting'
          | 'contextual'
          | 'independent_confirmation'
          | 'visual_confirmation'
        original_passage: string
        locator: {
          type: 'text_span'
          start_offset: number
          end_offset: number
          offset_unit: 'utf16_code_unit'
        }
        source_version: string
        source_hash: string
        observed_at: string | null
        href: string | null
      }
    }
  | {
      status: 'unavailable'
      reason:
        | 'not_cited'
        | 'source_unavailable'
        | 'version_changed'
        | 'passage_unavailable'
        | 'projection_changed'
    }

export type WikiItemAction = 'confirm' | 'correct' | 'withdraw'
// POST /api/knowledge/wiki/:objectType/:objectId/items/:itemKey/actions
export interface WikiItemActionRequest {
  request_id: string // client idempotency key; also client_revision_id
  action: WikiItemAction
  unit_id: string // the cited unit the action targets
  expected: {
    projection_id: string
    head_version: number
    unit_set_hash: string
    unit_head: { head_key_hash: string; head_version: number }
  }
  correction_text?: string // required for 'correct', ≤ 4000 chars
  reason_code?: string // ^[A-Z0-9_]{1,80}$, default USER_<ACTION>
}
/** Revert targets an applied revision and fences on the current projection and unit head. */
export interface WikiRevertRequest {
  request_id: string
  expected: WikiItemActionRequest['expected']
}
export interface WikiChangeReport {
  schema: typeof OBJECT_WIKI_CHANGE_REPORT_SCHEMA
  revision_id: string
  action: WikiItemAction | 'revert'
  unit_id: string
  before: {
    support_state: WikiSupportState
    confirmation_state: WikiConfirmationState
    exposure_state: string
    head_version: number
  }
  after: {
    support_state: WikiSupportState
    confirmation_state: WikiConfirmationState
    exposure_state: string
    head_version: number
    superseding_unit_id: string | null
  }
  governed_action_id: string
  operation_id: string
  /**
   * The page is rewritten by a background job, not by the next read (decided 2026-09-05,
   *). Until that job finishes, a read of this page serves the previous rendering
   * with `generation.state = 'regenerating'`.
   */
  projection_regeneration: 'queued_in_background'
  exact_retry: boolean
}
export type WikiItemActionResponse =
  | { status: 'ok'; report: WikiChangeReport; capability?: { revert: 'available' } }
  | {
      status: 'error'
      error: {
        code:
          | 'WIKI_STALE_HEAD'
          | 'WIKI_ACTIONS_DISABLED'
          | 'AU7_STALE_PRECONDITION'
          | 'AU7_IDEMPOTENCY_CONFLICT'
          | 'AU7_DECISION_MISSING'
          | 'WIKI_REVERT_UNAVAILABLE'
          | 'INVALID_REQUEST'
          | 'AUTH_REQUIRED'
          | 'WIKI_ACTION_FAILED'
        message: string
        current?: { projection_id: string; head_version: number }
        capability?: { revert: 'unavailable' }
      }
    }

export interface AtomicUnitCurrentRead {
  ref: string
  value: unknown
  observed_at: string | null
  valid_from: string | null
  valid_until: string | null
  sources: ReadonlyArray<Record<string, unknown> & { source_ref: string }>
  author: unknown
  hops: number
}

/** Current assertion resolved through the same admission as ordinary knowledge reads. */
export interface AtomicUnitCurrentResolutionFields {
  current?: AtomicUnitCurrentRead
  current_state?: 'none' | 'contested' | 'withheld'
  current_reason?: string
  contested_refs?: readonly string[]
}

// POST /api/knowledge/wiki/:objectType/:objectId/revisions/:revisionId/revert   body WikiRevertRequest
// GET  /api/knowledge/wiki/:objectType/:objectId/revisions?item_key=            → { revisions: WikiRevision[] }
export interface WikiRevision extends AtomicUnitCurrentResolutionFields {
  revision_id: string
  item_key: string
  unit_id: string | null
  action: WikiItemAction | 'revert'
  reverts_revision_id: string | null
  status: 'interpreting' | 'applying' | 'applied' | 'rejected' | 'conflicted' | 'failed'
  editor_user_id: string
  /** Authenticated user's approved agent attribution for a governed correction. */
  agent_origin?: {
    agent_label: string
    approval_ref: string
  }
  created_at: string
  applied_at: string | null
  report: WikiChangeReport | null
  /** Immutable statements from the same authorized, completed governed correction. */
  statement_change?: {
    before: string
    after: string
    replacement_unit_id: string
  }
}

// workspace_read domain 'knowledge' — chat only, additive on workspace.read@2.0.0
export interface KnowledgeWorkspaceReadFilter {
  domain: 'knowledge'
  answer_contract:
    | 'fact'
    | 'list'
    | 'aggregate'
    | 'relationship'
    | 'verify'
    | 'explain'
    | 'research'
  read_mode: 'object' | 'search' // search = disclosed refusal until AU5.retrieval
  object_type?: ObjectWikiChatReadObjectType // required for read_mode=object
  record_ref?: string // 'person:<uuid>' | 'initiative:<uuid>' | 'company:<uuid>'
  name?: string // CONTACT only, whole-word; ambiguous → INSUFFICIENT
  section?: WikiSectionKey
  count?: number // 1..100; OMIT IT for the whole page. Set it only to narrow deliberately.
  knowledge_cursor?: string // next_cursor of the previous page, verbatim
  question?: string // recorded, never parsed
}
/**
 * One page item as the model reads it.
 *
 * The subject, the source labels and the unit ids used to be repeated on every record, which cost
 * ~1.75 KB per record and was the reason a page of 147 items could not be delivered. They are
 * carried once in {@link KnowledgeCitationIndex} and referenced here by index, so nothing is
 * dropped and every record still says what it rests on.
 */
export interface KnowledgeItemRecord {
  ref: string // 'wiki_item:<item_key>'
  section: WikiSectionKey
  statement: string
  work_state?: WikiWorkState
  limitations?: string[] // absent = no caveats; nonempty lists are complete unless flagged
  statement_truncated?: true
  limitations_truncated?: true
  support_state: WikiSupportState
  confirmation_state: WikiConfirmationState
  contested?: true // absent = not contested, stated once in the read's limitations
  observed_at: string | null
  valid_until?: string // absent = still holds
  source_index: number[] // into KnowledgeCitationIndex.sources; complete, never trimmed
  unit_index: number[] // into KnowledgeCitationIndex.units; complete, never trimmed
}
/** Oversized items use the existing knowledge continuation. Normal readable records stay intact. */
export interface KnowledgeItemFragmentRecord {
  ref: string // wiki_item:<key>, or wiki_page:<subject-id> for an empty page's metadata
  section?: WikiSectionKey
  /** Concatenate consecutive text ranges then JSON.parse to recover { section, item, page_context }. */
  content_fragment: {
    encoding: 'json'
    offset_unit: 'unicode_code_point'
    offset: number
    end: number
    total: number
    text: string
  }
}

/** The citation tables the records index into, carried once per read on `read_adapter_meta`. */
export interface KnowledgeCitationIndex {
  subject_ref: string // 'person:<uuid>' | 'initiative:<uuid>'
  subject_name: string
  sources: Array<{ index: number; source_ref: string; label: string }>
  units: Array<{ index: number; unit_id: string }>
}
// Executed shapes: 'knowledge.object_page' (direct_lookup); 'knowledge.search_unavailable',
// 'knowledge.aggregate_unavailable', 'knowledge.disabled' (unserved — run no query).

/** Read-only overview of saved wiki heads; summary covers all visible pages. */
export type ObjectWikiOverviewState = 'rewriting' | 'outdated' | 'needs_you' | 'thin' | 'current'
export interface ObjectWikiOverviewPage {
  object_type: 'contact' | 'company' | 'initiative'
  object_id: string
  name: string
  state: ObjectWikiOverviewState
  needs_you_count: number
  unit_count: number | null
}
export interface ObjectWikiOverviewResponse {
  pages: ObjectWikiOverviewPage[]
  summary: Record<ObjectWikiOverviewState, number> & { total: number }
  total: number
  has_more: boolean
  truncated: boolean
}
