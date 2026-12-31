/** B-57 S0: semantic vocabulary, not the existing tool-name glossary renderer.
 * SPEC-B57-Werkzeugvertrag §§3, 6 E-3/E-4. No runtime consumer before 5.38 K4.
 * Aliases are exact historical metadata values, never classifiers for source prose.
 */
export interface GlossaryTerm {
  readonly definition: string
  readonly display: Readonly<{ en: string; de: string }>
  readonly aliases: readonly string[]
}

function term(definition: string, display: GlossaryTerm['display'], aliases: string[] = []): GlossaryTerm {
  return Object.freeze({ definition, display: Object.freeze(display), aliases: Object.freeze(aliases) })
}

export const MODEL_GLOSSARY = Object.freeze({
  store: Object.freeze({
    knowledge_unit: term('One sourced statement or preference about a subject, with state and lifecycle.', { en: 'Knowledge entry', de: 'Wissenseintrag' }, ['atomic_unit', 'atomic_unit_head']),
    working_note: term('A working note, not evidence about the world.', { en: 'Working note', de: 'Arbeitsnotiz' }, ['sara.working_note']),
    b_result: term('A stored result of background work awaiting editorial processing.', { en: 'Background result', de: 'Hintergrundergebnis' }),
    notification: term('One internal notification for the requesting user.', { en: 'Notification', de: 'Mitteilung' }),
    note: term('Free Markdown text written for the user.', { en: 'Note', de: 'Notiz' }),
    chat_thread: term('A conversation; evidence, not durable memory.', { en: 'Chat', de: 'Chat' }),
    chat_message: term('One message in a conversation.', { en: 'Chat message', de: 'Chat-Nachricht' }),
    email_message: term('One email.', { en: 'Email', de: 'Mail' }),
    email_thread: term('A related conversation of emails.', { en: 'Email thread', de: 'Mail-Verlauf' }),
    calendar_event: term('One calendar entry.', { en: 'Calendar entry', de: 'Termin' }),
    task: term('One task.', { en: 'Task', de: 'Aufgabe' }),
    document: term('A file with extracted text.', { en: 'Document', de: 'Dokument' }, ['asset']),
    person: term('A contact.', { en: 'Contact', de: 'Kontakt' }, ['contact']),
    company: term('A company or organisation.', { en: 'Company', de: 'Firma' }, ['organisation']),
    topic: term('A project, initiative or subject area.', { en: 'Initiative', de: 'Initiative' }, ['initiative', 'project']),
  }),
  subject_type: Object.freeze({
    user_profile: term('The signed-in user as a subject of knowledge.', { en: 'Your profile', de: 'Du (Profil)' }, ['user', 'about_me']),
    person: term('A contact as a subject of knowledge.', { en: 'Contact', de: 'Kontakt' }, ['contact']),
    company: term('A company or organisation as a subject.', { en: 'Company', de: 'Firma' }, ['organisation']),
    topic: term('A project, initiative or subject area.', { en: 'Initiative', de: 'Initiative' }, ['initiative', 'project']),
    chat_thread: term('A conversation as a subject of knowledge.', { en: 'Chat', de: 'Chat' }),
    workspace: term('The workspace as a whole; not the signed-in user.', { en: 'Workspace', de: 'Arbeitsbereich' }),
  }),
  state: Object.freeze({
    active: term('Currently valid and used.', { en: 'Active', de: 'aktiv' }, ['activated']),
    superseded: term('Replaced by a newer entry, retaining its successor link.', { en: 'Superseded', de: 'ersetzt' }),
    withdrawn: term('Withdrawn by the user and retained as history.', { en: 'Withdrawn', de: 'zurückgezogen' }, ['retracted', 'inactive', 'invalidated']),
    trashed: term('Reversibly removed to trash.', { en: 'In trash', de: 'im Papierkorb' }, ['trash']),
    expired: term('Past its validity period.', { en: 'Expired', de: 'abgelaufen' }),
    contested: term('The validity is disputed.', { en: 'Contested', de: 'strittig' }),
  }),
  transition: Object.freeze({
    user_correct: term('The user corrected an entry; its predecessor is superseded.', { en: 'Corrected', de: 'korrigiert' }),
    user_withdraw: term('The user withdrew this entry.', { en: 'Withdrawn', de: 'zurückgezogen' }, ['USER_WITHDRAW', 'user_retract', 'retract', 'unit_retract']),
    supersede: term('A newer entry replaced this entry.', { en: 'Replaced by', de: 'ersetzt durch' }),
    activate: term('This entry became active.', { en: 'Created', de: 'angelegt' }, ['activated']),
  }),
  coverage: Object.freeze({
    complete: term('The source was exhausted within the stated query.', { en: 'Complete', de: 'vollständig' }),
    partial: term('Only part of the source was covered.', { en: 'Partial', de: 'teilweise' }),
    deadline: term('The time limit was reached; examined is the actual checked count.', { en: 'Time limit reached', de: 'Zeitgrenze erreicht' }, ['deadline_unserved']),
    unknown: term('The extent of source coverage is unknown.', { en: 'Unknown', de: 'unbekannt' }),
  }),
  completeness: Object.freeze({
    complete: term('The result is complete for the stated query.', { en: 'Complete', de: 'vollständig' }),
    partial: term('The result is a partial result.', { en: 'Partial', de: 'teilweise' }),
    unknown: term('Result completeness is unknown.', { en: 'Unknown', de: 'unbekannt' }),
  }),
  connection_state: Object.freeze({
    connected: term('The connection is linked and reachable; not a write permission.', { en: 'Connected', de: 'verbunden' }),
    disconnected: term('The connection is not linked or reachable.', { en: 'Disconnected', de: 'getrennt' }),
  }),
  effect: Object.freeze({
    read: term('Read data without changing it.', { en: 'Read', de: 'lesen' }),
    write_internal: term('Write internal data under the existing approval policy.', { en: 'Write internally', de: 'intern schreiben' }),
    write_external: term('Write to a connected system under the existing approval policy.', { en: 'Write externally', de: 'extern schreiben' }),
    send: term('Send externally; human confirmation remains required.', { en: 'Send', de: 'senden' }),
    delete: term('Delete under the existing approval policy.', { en: 'Delete', de: 'löschen' }),
  }),
  outcome: Object.freeze({
    not_offered: term('The operation is absent from the catalogue or disabled.', { en: 'Not offered', de: 'nicht angeboten' }),
    rejected: term('The operation was refused with a named reason.', { en: 'Rejected', de: 'abgelehnt' }),
    executed_no_effect: term('The operation ran but did not achieve the requested effect.', { en: 'Executed without effect', de: 'ohne Wirkung ausgeführt' }),
    executed: term('The operation ran and its effect was confirmed.', { en: 'Executed', de: 'ausgeführt' }),
  }),
})

export type GlossaryGroup = keyof typeof MODEL_GLOSSARY

export class GlossaryMappingError extends Error {
  constructor(readonly code: 'UNKNOWN_TERM' | 'UNKNOWN_FIELD' | 'INVALID_METADATA' | 'FIELD_CONFLICT' | 'RETIRED_STORE') {
    super(`MODEL_GLOSSARY_${code}`)
    this.name = 'GlossaryMappingError'
  }
}

export function resolveGlossaryTerm(group: GlossaryGroup, value: string): string {
  if (group === 'store' && ['ai_knowledge_record', 'knowledge_record', 'legacy_knowledge_record'].includes(value)) {
    // E-3 supersedes the earlier draft's legacy store. This does not delete or read data.
    throw new GlossaryMappingError('RETIRED_STORE')
  }
  const entries: Readonly<Record<string, GlossaryTerm>> = MODEL_GLOSSARY[group]
  if (Object.hasOwn(entries, value)) return value
  const match = Object.entries(entries).find(([, entry]) => entry.aliases.includes(value))
  if (!match) throw new GlossaryMappingError('UNKNOWN_TERM')
  return match[0]
}

type FieldValue = GlossaryGroup | 'reference' | 'count' | 'flag' | 'identity' | 'time'
type EntityDisplay = Readonly<Partial<Record<keyof typeof MODEL_GLOSSARY.store, Readonly<{ en: string; de: string }>>>>
/** `entityDisplay` lets one key carry a different label per entity; the key itself stays the same (R-11). */
function field(value: FieldValue, definition: string, display: GlossaryTerm['display'], aliases: string[] = [],
  entityDisplay: EntityDisplay = {}) {
  return Object.freeze({ ...term(definition, display, aliases), value, entityDisplay: Object.freeze(entityDisplay) })
}

/** Fields and values are defined here, not separately in each adapter or display. */
export const MODEL_GLOSSARY_FIELDS = Object.freeze({
  store: field('store', 'The kind of stored object.', { en: 'Store', de: 'Ablage' }),
  subject_type: field('subject_type', 'The kind of subject the entry concerns.', { en: 'Subject type', de: 'Subjektart' }),
  state: field('state', 'The lifecycle state, not the outcome of an operation.', { en: 'State', de: 'Zustand' }),
  state_after: field('state', 'The lifecycle state after the confirmed operation.', { en: 'State after', de: 'Zustand danach' }),
  transition: field('transition', 'The confirmed lifecycle transition.', { en: 'Transition', de: 'Übergang' }),
  what: field('store', 'The kind of object actually affected.', { en: 'What', de: 'Was' }),
  where: field('reference', 'The stable reference of the object actually affected.', { en: 'Where', de: 'Wo' }),
  reference: field('reference', 'Stable semantic type and original object identity.', { en: 'Reference', de: 'Verweis' }),
  id: field('identity', 'The original identity; never a translated source value.', { en: 'Identity', de: 'Identität' }),
  examined: field('count', 'Candidates actually checked, including rejected candidates.', { en: 'Examined', de: 'geprüft' }, ['examined_count']),
  returned: field('count', 'Entries contained in this result.', { en: 'Returned', de: 'geliefert' }, ['returned_count']),
  omitted: field('count', 'Checked entries visibly omitted with a reason and handle; not examined minus returned.', { en: 'Omitted', de: 'ausgelassen' }, ['omitted_count']),
  source_total: field('count', 'Size of the source; null when unknown.', { en: 'Source size', de: 'Größe der Quelle' }),
  occurrences: field('count', 'Number of recorded occurrences of the same reported issue.', { en: 'Occurrences', de: 'Vorkommen' }),
  coverage: field('coverage', 'How much of the source this query covered.', { en: 'Coverage', de: 'Abdeckung' }),
  completeness: field('completeness', 'Whether this result is complete for this query.', { en: 'Completeness', de: 'Vollständigkeit' }),
  absence_proven: field('flag', 'Absence is proven only with complete exhausted coverage.', { en: 'Absence proven', de: 'Abwesenheit belegt' }),
  has_more: field('flag', 'Further pages are available.', { en: 'More pages', de: 'weitere Seiten' }, ['hasMore']),
  connection_state: field('connection_state', 'Connection reachability, separate from write permission.', { en: 'Connection', de: 'Verbindung' }),
  read_enabled: field('flag', 'Reading is enabled for this operation.', { en: 'Reading enabled', de: 'Lesen an' }),
  write_enabled: field('flag', 'The write switch is enabled; it does not waive approval.', { en: 'Writing enabled', de: 'Schreiben an' }, ['write_access_enabled']),
  write_flow_ready: field('flag', 'The governed approval flow exists; this is not the write switch.', { en: 'Approval flow ready', de: 'Freigabe-Ablauf bereit' }, ['controlled_writes_ready']),
  effect: field('effect', 'Host-owned effect classification from the operation registry.', { en: 'Effect', de: 'Wirkung' }),
  outcome: field('outcome', 'The actual operation outcome.', { en: 'Outcome', de: 'Ergebnis' }),
  canonical_receipt: field('flag', 'The canonical writer confirmed this receipt against durable state.', { en: 'Canonical receipt', de: 'Kanonische Quittung' }),
  redacted: field('flag', 'Sensitive content was redacted before persistence.', { en: 'Redacted', de: 'Geschwärzt' }),
  // One key per meaning across ALL entities (R-11). created_at replaces learned_at (E-4 name, same meaning).
  created_at: field('time', 'When this object entered SARA, whatever the entity.', { en: 'Created at', de: 'angelegt am' }, ['learned_at'], {
    knowledge_unit: { en: 'Learned at', de: 'aufgenommen am' },
    task: { en: 'Created at', de: 'angelegt am' },
  }),
  changed_at: field('time', 'When this object was last changed.', { en: 'Changed at', de: 'geändert am' }),
  content_date: field('time', 'The date the content concerns, not the ingestion date.', { en: 'Content date', de: 'betrifft Datum' }),
  source_time: field('time', 'When the source originated.', { en: 'Source time', de: 'Quelle vom' }),
})
