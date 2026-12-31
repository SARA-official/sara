/** B-57 S0-M: glossary keys of the RAIL parameters (SPEC-B57 §1, §3, §5.2 S0 "corrected 12:20").
 * ONE form for every domain: a thing, filters as field - comparison - value, a handle, a page.
 * Read only by S1-S3 (catalogue, execute dispatcher, data.query). NOBODY imports it yet, so there is
 * no behaviour change. It never renames or translates the 23 legacy tools; they stay raw (R-30)
 * until S4 replaces them. Keys are English, lower case, with underscores. The comparison set is
 * closed (planner release 31.10.); add no further comparisons. `participant` is a field, not a comparison.
 *
 * Reuse, no second path: the rails sit on the existing small form (get_my_capabilities = search,
 * capability_use = execute; code-mode-plan-20261028/KURZFASSUNG.md, BESTAND.md §1). Whether the
 * rails keep those two tool symbols is decided in S1; this file only records that they are the base.
 */
export interface RailTerm {
  readonly definition: string
}

function term(definition: string): RailTerm {
  return Object.freeze({ definition })
}

export const RAIL_CONTRACT = Object.freeze({
  /** The two doors. `existing_symbol` is the live tool that already is this door in small form. */
  rail: Object.freeze({
    search: term('Find out what exists and what can be done: the catalogue and data queries. Existing small form: get_my_capabilities.'),
    execute: term('Carry out one catalogued operation under the unchanged approval rules. Existing small form: capability_use.'),
  }),
  /** Parameters of the one query form (R-01, R-04, R-13, R-14, R-17; SPEC §5.2 S3). */
  parameter: Object.freeze({
    query: term('Literal search text matched against capability descriptions, never business data.'),
    entity: term('The kind of thing queried: a store key from the glossary registry (for example knowledge_unit, email_message).'),
    filter: term('A list of conditions, each exactly field - comparison - value. Filters apply before paging.'),
    field: term('Which attribute a condition tests: a glossary field key such as state, subject_type, created_at, changed_at, source_time, content_date, or a participant field (from, to, participant).'),
    comparison: term('How a condition compares the field with the value; one of the comparison keys below.'),
    value: term('The value to compare with. Times carry an explicit zone (Europe/Vienna); never a word such as "today".'),
    select: term('Which result fields to return, by glossary field key.'),
    order_by: term('The field that orders the result, with direction asc or desc.'),
    handle: term('A stable reference of the form <glossary-type>:<id> that resolves back to exactly one object (R-13).'),
    page: term('Paging of one query: cursor from the previous result and page size. A result states has_more, never silently stops.'),
    section: term('Optional named part of an object, the same name on every read path or a named reason why it is unsupported (R-17).'),
    operation: term('The catalogued operation an execute call carries out; its effect class is set by the host, never by the model.'),
  }),
  /** Comparisons of `field - comparison - value`: the released, closed set (gte/lte for inclusive date bounds, in for type sets). */
  comparison: Object.freeze({
    eq: term('The field equals the value.'),
    gte: term('The field is greater than or equal to the value (times: not before).'),
    text: term('The field contains the text; a textual filter, not a language classifier.'),
    ne: term('The field differs from the value.'),
    lt: term('The field is less than the value (times: before).'),
    lte: term('The field is less than or equal to the value (times: not after).'),
    gt: term('The field is greater than the value (times: after).'),
    in: term('The field equals one of the listed values.'),
  }),
  /** Fields that only exist in the participant dimension of mail (R-01): separate, never a fallback. */
  participant_field: Object.freeze({
    from: term('The sender of a message.'),
    to: term('The recipient of a message.'),
    participant: term('Anyone involved; its own comparison dimension, never a fallback for from or to.'),
  }),
})

export type RailGroup = keyof typeof RAIL_CONTRACT

/** Every key of the rail contract; the audit script treats these as approved glossary keys. */
export function railContractKeys(): string[] {
  return Object.values(RAIL_CONTRACT).flatMap(group => Object.keys(group))
}

export function isRailKey(group: RailGroup, key: string): boolean {
  return Object.hasOwn(RAIL_CONTRACT[group], key)
}
