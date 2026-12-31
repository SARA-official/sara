import type { WikiAssignableSection } from '@sara/contracts'

import type { UnitType } from '../../atomic-units/AtomicUnitTypes'

/**
 * Where one Atomic Unit belongs on a wiki page — the page's section map, and nothing else.
 *
 * Its own module rather than a block inside `ObjectWikiProjectionContracts` for the reason
 * `ObjectWikiAboutSubject` was split out: that module sits just under the
 * <600 physical line bound the semantic-memory architecture fence enforces on every member, and
 * this table only grows as the label vocabulary does. It is also one closed question — "which
 * section is this unit's home?" — with two inputs, the unit's type and its label key. Nothing here
 * imports the rest of the wiki, so the dependency runs one way.
 *
 * The renderer, the generator prompt and the validator all read THIS table, so the deterministic
 * fallback, the model's instructions and the served page cannot disagree about where a fact lives.
 */

/** Sections the MODEL may assign (design section C). */
export const WIKI_ASSIGNABLE_SECTIONS = [
  'identity',
  'current',
  'decisions',
  'commitments',
  'open_loops',
  'risks',
  'relationships',
  'questions',
] as const satisfies readonly WikiAssignableSection[]

/** Section map by unit_type, design section C. */
export const WIKI_SECTION_BY_UNIT_TYPE: Readonly<Record<UnitType, WikiAssignableSection>> = {
  fact: 'current',
  observation: 'current',
  state: 'current',
  metric: 'current',
  preference: 'current',
  requirement: 'current',
  constraint: 'current',
  correction: 'current',
  decision: 'decisions',
  rejected_option: 'decisions',
  commitment: 'commitments',
  next_action: 'commitments',
  open_question: 'questions',
  hypothesis: 'questions',
  blocker: 'risks',
  risk: 'risks',
  opportunity: 'open_loops',
  recommendation: 'open_loops',
  relationship: 'relationships',
}

/**
 * The one declared home section of a label key (renderer v6).
 *
 * Renderer v3 routed every `person.*` label to `identity` by prefix. That was right for three of
 * the four person labels and wrong for the fourth: measured 2026-09-05 on the real contact page,
 * all 28 `person.relation` units sat in `identity` while `relationships` — a section the page
 * always renders — stayed empty, so the page had a heading for how this person relates to others
 * and put the answer somewhere else. `person.relation` is registered with unit_type
 * `relationship` (AtomicLabelRegistry), which `WIKI_SECTION_BY_UNIT_TYPE` already maps to
 * `relationships`; the prefix rule was overriding the registry rather than extending it.
 *
 * An exact table rather than a prefix, so a new label declares its home deliberately instead of
 * inheriting one from its name. A label that is not listed falls back to its unit_type — the
 * behaviour every non-person label already had.
 */
export const WIKI_SECTION_BY_LABEL_KEY: Readonly<Record<string, WikiAssignableSection>> = {
  // Who the subject IS: the identity frame that must not compete with work state for room
  // (the §27 follow-up proposed).
  'person.attribute': 'identity',
  'person.biography_event': 'identity',
  'person.style_note': 'identity',
  // How the subject relates to others — the section its unit_type already declares.
  'person.relation': 'relationships',
}

export function sectionForUnitType(unitType: string): WikiAssignableSection {
  return WIKI_SECTION_BY_UNIT_TYPE[unitType as UnitType] ?? 'current'
}

/**
 * Deterministic home section of one unit: its declared label home, otherwise its unit_type.
 *
 * This is the MODEL-assignable section, so it never returns `environment`: the writer keeps
 * assigning a subject section, and the renderer decides afterwards, from the unit's about-subject
 * (`isWikiThirdPartyUnit`, ObjectWikiAboutSubject), whether the statement belongs to the page
 * subject at all. A third-party fact therefore reaches `environment` from server state, never from
 * the model's section choice.
 */
export function sectionForUnit(unitType: string, labelKey: string): WikiAssignableSection {
  return WIKI_SECTION_BY_LABEL_KEY[labelKey] ?? sectionForUnitType(unitType)
}

/**
 * The section rule as one line of prompt text, generated from the table above so the writer can
 * never be told a mapping the renderer does not use (the prompt used to carry
 * a hand-written copy of the v3 prefix rule).
 */
export function describeWikiSectionRule(): string {
  const byLabel = Object.entries(WIKI_SECTION_BY_LABEL_KEY)
    .map(([labelKey, section]) => `${labelKey} -> ${section}`)
    .join('; ')
  const bySection = new Map<WikiAssignableSection, string[]>()
  for (const [unitType, section] of Object.entries(WIKI_SECTION_BY_UNIT_TYPE)) {
    bySection.set(section, [...(bySection.get(section) ?? []), unitType])
  }
  const byType = [...bySection.entries()]
    .map(([section, unitTypes]) => `${unitTypes.join(', ')} -> ${section}`)
    .join('; ')
  return `These label_keys have a fixed section regardless of unit_type: ${byLabel}. Every other unit follows its unit_type: ${byType}.`
}
