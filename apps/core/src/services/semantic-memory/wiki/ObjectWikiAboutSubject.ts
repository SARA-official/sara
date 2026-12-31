import type { WikiAttributionCensus } from '@sara/contracts'

import { ContactSubjectQualifierSetSchema } from '../../atomic-units/AtomicUnitTypes'

/**
 * Who a `person.*` unit is ABOUT, as the wiki reads it (owner decision
 * — "Dritte-Fakten separieren").
 *
 * Its own module rather than a block inside `ObjectWikiProjectionContracts` because that file is
 * already at the <600-line bound the semantic-memory architecture fence enforces, and because
 * this is one closed question — "is this statement about the page subject?" — with one input, the
 * unit's stored qualifiers. Nothing here imports the rest of the wiki, so the dependency runs one
 * way: the contracts and the renderer read this, it reads nothing back.
 */

/** The about-subject a unit carries; `null` for every unit written before renderer v5. */
export interface WikiAboutSubject {
  readonly binding: 'author' | 'participant' | 'named_unbound'
  readonly subject_object_ref_id: string | null
  readonly subject_name: string | null
  /** Read-time links; the immutable producer qualifier is retained unchanged. */
  readonly object_ref_ids?: readonly string[]
}

/**
 * Reads the `person_subject.v1` about-subject qualifier off a stored unit's qualifiers.
 *
 * Returns `null` for anything else — the empty set every pre-0854 person unit carries, an
 * `action.v1` set, an unparseable payload. `null` means "this page cannot tell", and every
 * consumer treats it exactly as it did before the marker existed. That is what keeps the
 * already-stored person units rendering unchanged until the re-harvest lands.
 */
export function readWikiAboutSubject(
  qualifiers: unknown,
  objectRefIds: readonly string[] = []
): WikiAboutSubject | null {
  const parsed = ContactSubjectQualifierSetSchema.safeParse(qualifiers)
  // An explicit person subject remains authoritative. Authorship links do not turn a
  // statement about another person into a statement about the mail's author.
  if (parsed.success) return {
    binding: parsed.data.fields.binding,
    subject_object_ref_id: parsed.data.fields.subject_object_ref_id ?? null,
    subject_name: parsed.data.fields.subject_name ?? null,
  }
  if (objectRefIds.length) return { binding: 'participant', subject_object_ref_id: null,
    subject_name: null, object_ref_ids: [...new Set(objectRefIds)] }
  return null
}

/**
 * `qualifiers` minus the about-subject marker, for the `key: value` text a deterministic
 * statement appends. The marker is rendered structurally (its own section, and the name in front
 * of the statement), so repeating it as `fields: {...}` inside the same line would be noise — and
 * a unit that carries it must produce the same qualifier text as one that does not, or every
 * pre-0854 page would change the moment its units are re-harvested.
 */
export function withoutWikiAboutSubject(qualifiers: unknown, objectRefIds: readonly string[] = []): unknown {
  if (objectRefIds.length && qualifiers && typeof qualifiers === 'object' && !Array.isArray(qualifiers)) {
    const statement = qualifiers as Record<string, unknown>
    if (statement.schema_id === 'statement.v1' && statement.fields && typeof statement.fields === 'object' && !Array.isArray(statement.fields)) {
      const { subject_unresolved: _unresolved, subject_candidates: _candidates, ...fields } = statement.fields as Record<string, unknown>
      return { ...statement, fields }
    }
  }
  if (!ContactSubjectQualifierSetSchema.safeParse(qualifiers).success) return qualifiers
  return { schema_id: 'empty.v1', schema_version: 1, fields: {} }
}

/**
 * The page subject, as the about-subject question needs to see it: its `object_ref` id, and every
 * email address the tenant records for it.
 *
 * The addresses are what make the question answerable at all on today's data. Measured in the
 * owner tenant 2026-09-08: of 166 stored about-subject markers, **zero** carry
 * `subject_object_ref_id` — participants bind to contacts through `email_contact_link`, which
 * holds 21 rows tenant-wide and none for the 158 messages that produced units — while **151**
 * record an email address in `subject_name`. An address is an identity: comparing it against the
 * addresses the subject actually posts from decides "is this about the page subject?" exactly,
 * with no name guessing. `addresses` empty (or the field absent upstream) means the page has no
 * way to decide, and every email-shaped marker degrades to `unresolved` rather than to a guess.
 */
export interface WikiSubjectIdentity {
  readonly object_ref_id: string
  /** Normalized (`normalizeWikiAddress`) addresses of the page subject. May be empty. */
  readonly addresses: ReadonlySet<string>
}

/**
 * An address in the one form both sides are compared in: trimmed and lower-cased. `null` for a
 * value that is not address-shaped, which is how a recorded human NAME is told apart from a
 * recorded address without parsing either.
 */
export function normalizeWikiAddress(value: string | null | undefined): string | null {
  if (!value) return null
  const trimmed = value.trim().toLowerCase()
  if (trimmed.length === 0 || trimmed.length > 320) return null
  const at = trimmed.indexOf('@')
  if (at <= 0 || at !== trimmed.lastIndexOf('@') || at === trimmed.length - 1) return null
  if (/\s/u.test(trimmed)) return null
  return trimmed
}

/** Where a single statement on the page belongs. See `WikiAttributionCensus` for the meanings. */
export type WikiUnitAttribution = 'subject' | 'other' | 'unresolved' | 'unattributed'

/**
 * Who one unit is recorded as being about.
 *
 * Everything here is decided from what the producer WROTE DOWN. Nothing is parsed out of the
 * statement, and nothing is inferred from the fact that a unit reached this page: reaching the
 * page only means the subject took part in the conversation, which is exactly the confusion this
 * census exists to end.
 *
 * The order of the branches is the order of decreasing certainty:
 * 1. no marker at all -> `unattributed`. Every work-state unit (`email.*`, `chat.*`) is here, and
 *    so is every `person.*` unit written before the marker existed.
 * 2. `named_unbound` -> `other`. The producer said the person is not a listed participant.
 * 3. a contact ref -> compared with the page subject's. Exact, when it is present.
 * 4. an address -> compared with the subject's own addresses. Exact when the page knows them,
 *    `unresolved` when it does not.
 * 5. a bare name with no ref -> `unresolved`. A name is not an identity; matching it against the
 *    subject's display name would be a guess, and a guess in this direction quietly re-attributes
 *    somebody else's statement to the page subject.
 */
export function wikiUnitAttribution(
  unit: { readonly label_key: string; readonly about_subject: WikiAboutSubject | null },
  subject: WikiSubjectIdentity
): WikiUnitAttribution {
  const about = unit.about_subject
  if (!about) return 'unattributed'
  if (about.object_ref_ids?.length) {
    return about.object_ref_ids.includes(subject.object_ref_id) ? 'subject' : 'other'
  }
  if (about.binding === 'named_unbound') return 'other'
  if (about.subject_object_ref_id) {
    return about.subject_object_ref_id === subject.object_ref_id ? 'subject' : 'other'
  }
  const address = normalizeWikiAddress(about.subject_name)
  if (!address) return 'unresolved'
  if (subject.addresses.size === 0) return 'unresolved'
  return subject.addresses.has(address) ? 'subject' : 'other'
}

/**
 * Whether a unit states something about somebody other than the page subject. Only `person.*`
 * units can be: the marker exists nowhere else, and the work-state labels describe the shared
 * work, not a person.
 *
 * Deliberately conservative in both directions, and unchanged in that respect since ledger issue
 * 0854 — only `other` moves a statement out of the subject's sections:
 * - no marker -> NOT third party. The unit renders where it renders today.
 * - `named_unbound` -> third party. The producer said the person is not a listed participant.
 * - a resolved contact ref -> third party exactly when it differs from the page subject.
 * - an address that is not one the page subject posts from -> third party. This is the branch
 *   0854 could not reach: it wanted a resolved contact and there are none, so 18 statements the
 *   producer had recorded as being about a different participant rendered under the subject's own
 *   headings (measured 2026-09-08, owner tenant, contact `217d8c59`; 136 for the co-participant
 *   on the same 111 threads). An address comparison is exact, so this is not the guess 0854
 *   refused to make.
 * - anything the page cannot decide (`unresolved`) -> NOT third party. "Cannot tell" must not move
 *   knowledge out of the subject's page on a guess; it stays where the page put it before, and
 *   the census says out loud that the page cannot tell.
 */
export function isWikiThirdPartyUnit(
  unit: { readonly label_key: string; readonly about_subject: WikiAboutSubject | null },
  subject: WikiSubjectIdentity
): boolean {
  if (!unit.label_key.startsWith('person.')) return false
  return wikiUnitAttribution(unit, subject) === 'other'
}

/**
 * The page's attribution census: the same four-way question asked of every unit on the page.
 *
 * Counted over ALL units, not only `person.*` ones — the headline this exists to disclose is the
 * work-state majority. Measured 2026-09-08 in the owner tenant: on the main test contact's page,
 * 692 of 858 statements (81%) carry no record of who said them, 539 of them because
 * `EmailAtomicUnitSemanticCompiler` discards the resolved person for every non-`person.*` label.
 */
export function countWikiAttribution(
  units: ReadonlyArray<{
    readonly label_key: string
    readonly about_subject: WikiAboutSubject | null
  }>,
  subject: WikiSubjectIdentity
): WikiAttributionCensus {
  const census: WikiAttributionCensus = {
    total: units.length,
    subject: 0,
    other: 0,
    unresolved: 0,
    unattributed: 0,
  }
  for (const unit of units) {
    census[wikiUnitAttribution(unit, subject)] += 1
  }
  return census
}
