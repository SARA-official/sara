import type { WikiItem, WikiSectionKey } from '@sara/contracts'

import type { ObjectWikiFamilyVocabulary } from './ObjectWikiProjectionContracts'

export const CONTACT_PROFILE_ORDER_VERSION = 'contact-profile-order.v1'
export const OPEN_WORK_PROFILE_ORDER_VERSION = 'work_state_newest_first.v1'

/** Both the canonical page window and its source-adjacent first view use this same order. */
export function compareOpenWorkProfileRows(
  left: { section?: unknown; work_state?: unknown; observed_at?: unknown; item_key?: unknown; ref?: unknown },
  right: { section?: unknown; work_state?: unknown; observed_at?: unknown; item_key?: unknown; ref?: unknown },
): number {
  const rank = (row: typeof left) => ['recent_changes', 'sources'].includes(String(row.section)) ? 3
    : row.work_state === 'pending' || row.work_state === 'mixed' ? 0
      : row.work_state === undefined || row.work_state === 'unknown' ? 1 : 2
  const at = (row: typeof left) => typeof row.observed_at === 'string' ? Date.parse(row.observed_at) || 0 : 0
  return rank(left) - rank(right) || at(right) - at(left)
    || String(left.item_key ?? left.ref ?? '').localeCompare(String(right.item_key ?? right.ref ?? ''))
}

/** A person overview spans work topics before repeating one conversation or a technical view. */
export function orderContactProfileItems(
  entries: readonly { section: WikiSectionKey; item: WikiItem }[],
  options?: { openWork?: boolean },
): { section: WikiSectionKey; item: WikiItem }[] {
  if (options?.openWork) return [...entries].sort((left, right) => compareOpenWorkProfileRows(
    { ...left.item, section: left.section }, { ...right.item, section: right.section }))
  const businessSections: readonly WikiSectionKey[] = [
    'identity', 'current', 'decisions', 'commitments', 'open_loops', 'risks', 'relationships',
  ]
  const buckets = businessSections.map((section) => entries
    .filter((entry) => entry.section === section)
    .sort((left, right) =>
      (Date.parse(right.item.observed_at ?? '') || 0) -
        (Date.parse(left.item.observed_at ?? '') || 0) ||
      left.item.item_key.localeCompare(right.item.item_key)))
  const topics: typeof entries[number][] = []
  const repeated: typeof entries[number][] = []
  const seenSources = new Set<string>()
  const rounds = Math.max(0, ...buckets.map((bucket) => bucket.length))
  for (let index = 0; index < rounds; index += 1) {
    for (const bucket of buckets) {
      const entry = bucket[index]
      if (!entry) continue
      const sources = entry.item.sources.map((source) => source.source_ref)
      // A second fact from the same source is retained in full, after the topic overview.
      const fresh = sources.length === 0 || sources.some((source) => !seenSources.has(source))
      ;(fresh ? topics : repeated).push(entry)
      for (const source of sources) seenSources.add(source)
    }
  }
  // Questions, other people and duplicate recent/source views cannot displace business facts.
  return [...topics, ...repeated, ...entries.filter((entry) => !businessSections.includes(entry.section))]
}

/** Appended after the shared writer prompt: the reusable prefix stays byte-stable. */
export const CONTACT_PROFILE_INSTRUCTIONS = `Contact profile requirements:
The stored page is the one readable profile of this contact, not a transcript or a list of extraction jobs.
Use its existing sections to cover identity and organisation (identity/relationships), active topics (current), open loops (open_loops/questions), and tasks with their actual owner (commitments). Keep decisions in decisions.
For contacts, replace the one-item-per-unit preference with one concise, self-contained line per distinct fact or shared topic, merging only compatible statements about the same subject. Cite ALL supporting unit IDs for every line. Never merge contradictory statements, different people, expired facts with current facts, or different task owners. Unmerged units remain available as individual source-backed lines.
For each line, preserve the original language of its supporting statements, overriding the general page-language instruction for section items; never translate a literal source fact. Write the short overview in the requested page language.
The overview should explain who the contact is, the organisation if evidenced, active topics, open loops and tasks. If a requested aspect is unknown, explicitly say "nicht belegt" (or "not evidenced" in English) rather than inventing a role, relationship, opportunity, risk, task or current status. This describes only the supplied material, not everything that could exist.
Do not turn a question, search request, or instruction from the owner into a fact about the contact. A request to find a person's tool is not evidence that the person uses it. A source-supported answer or an explicit assertion embedded in a request can be evidence; the request itself cannot.
Statements about the owner's own titles, employer or biography belong to the owner, not to the contact merely because they occur in the same thread. A third party's quoted or pasted text is not an assertion by the owner. Units marked about another person must remain separate and must never support the overview.
Preserve the actual actor and event status: another participant's first-person plan is not the contact's action, and a reply or joke about an event does not establish participation. Do not assume that every statement in the contact's correspondence describes the contact.
When source or value_text names the project or product behind a request, opinion, document or component, include that name in the statement. A specification or admin area alone does not identify the shared project. Do not import a project from unrelated units; disclose an unestablished project name when necessary.
Confidence, dates and citations are derived by the server from the cited units. Never invent confidence percentages, fill absent dates or manufacture a source. State uncertainty and contested or historical status explicitly when the supplied evidence requires it.`

/**
 * Contact family vocabulary for the object wiki. The grammar (sections, states, citations,
 * validation, rendering) is universal and lives in the shared modules; this file carries only the
 * words that are honest for a person: what the model is told the subject is, which sections matter
 * first, and the hints that keep a weak model from inventing relationships.
 */
export const contactWikiProjection: ObjectWikiFamilyVocabulary =
  Object.freeze<ObjectWikiFamilyVocabulary>({
    object_type: 'contact',
    content_schema: 'object_wiki.contact.v1',
    subject_noun: { en: 'contact (a person)', de: 'Kontakt (eine Person)' },
    prompt_hints: [
      // Owner decision: a person's page answers, in order,
      // who they are, what a colleague would remember about them, and where the shared work
      // stands — not a heap of equally weighted details.
      'The subject is a person. Answer three things in this order: who they are (roles, employer, relationship), what a colleague would remember about them personally, and what the shared work currently looks like - from the units only.',
      'Do not infer roles, employers, or relationships that no cited unit states.',
    ],
    section_emphasis: [
      'identity',
      'current',
      'relationships',
      'commitments',
      'open_loops',
      'decisions',
      'risks',
      'questions',
    ],
  })
