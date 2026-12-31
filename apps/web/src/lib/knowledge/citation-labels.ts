/**
 * Human labels for the codes an Atomic Unit cites itself with.
 *
 * The rule these maps exist to keep: a citation a user reads must name *what* it points at, in
 * words, and must never be a bare identifier. A code we do not know yet is shown verbatim rather
 * than guessed at or hidden -- an unlabelled code is still information; an invented label is not.
 *
 * Every map below covers its whole source vocabulary. Most unions are declared in
 * `apps/core/src/config/database.ts`; `trust_tier` is a plain string there and is governed instead
 * by `TrustTierSchema` (`AtomicUnitTypes.ts:613-621`). All of them reach this file unmapped,
 * straight off the read path (`AtomicUnitMemoryInspectionService.ts:360-374`), so a label gap here
 * is a raw code in front of a user. `citation-labels.test.ts` mirrors each vocabulary at its own
 * cited source and fails if a member is missing.
 */

/**
 * `object_ref.object_type`. Not a TypeScript union in core -- the column is a plain string -- so
 * this list is the set of types the Atomic Unit read path actually cites today.
 */
const OBJECT_TYPE_LABELS: Record<string, string> = {
  asset: 'File',
  asset_version: 'File version',
  calendar_event: 'Calendar event',
  chat_message: 'Chat message',
  chat_run: 'Chat run',
  chat_thread: 'Chat thread',
  chat_turn: 'Chat turn',
  company: 'Company',
  contact: 'Contact',
  document: 'Document',
  email_attachment: 'Email attachment',
  email_message: 'Email message',
  email_thread: 'Email thread',
  initiative: 'Initiative',
  note: 'Note',
  prepared_document_page: 'Document page',
  task: 'Task',
  user: 'User',
}

/** `AtomicUnitAssertionLineage.origin_kind`; a plain string in core, so unknown values are common. */
const ORIGIN_KIND_LABELS: Record<string, string> = {
  model: 'Recorded by a model',
  calendar_extraction: 'Read from the calendar',
  chat_extraction: 'Read from a chat',
  document_extraction: 'Read from a document',
  email_extraction: 'Read from an email',
  human_correction: 'Corrected by a user',
  manual_entry: 'Entered by a user',
  system_import: 'Imported by the system',
}

/** `AtomicUnitSourceRole` — `apps/core/src/config/database.ts:7534-7540`. */
const SOURCE_ROLE_LABELS: Record<string, string> = {
  origin: 'Where it was first said',
  derivation: 'Derived from',
  context: 'Context around it',
  canonical_snapshot: 'Canonical record',
  prepared_observation: 'Prepared observation',
  terminal_artifact: 'Final artifact',
}

/** `AtomicUnitEvidenceRole` — `apps/core/src/config/database.ts:7551-7556`. */
const EVIDENCE_ROLE_LABELS: Record<string, string> = {
  supporting: 'Supports it',
  contradicting: 'Contradicts it',
  contextual: 'Context around it',
  independent_confirmation: 'Independently confirms it',
  visual_confirmation: 'Visually confirms it',
}

/** `AtomicUnitEvidenceLocatorType` — `apps/core/src/config/database.ts:7542-7549`. */
const LOCATOR_TYPE_LABELS: Record<string, string> = {
  whole_object: 'The whole record',
  structured_field: 'A single field',
  text_span: 'A passage of text',
  document_page: 'A document page',
  table_cell: 'A table cell',
  event_record: 'An event entry',
  tool_artifact: 'Something a tool produced',
}

/**
 * `TrustTierSchema` — `apps/core/src/services/atomic-units/AtomicUnitTypes.ts:613-621`.
 *
 * Not a union in `database.ts`: the column there is a plain string, so the schema is the only
 * authority for this vocabulary. Mirrored rather than imported because `apps/web` has no import
 * path into `apps/core` (the repo convention is a source-line comment, as in
 * `components/settings/inbound-email/scales.ts:89-91`). `system` and `external` are emitted live by
 * `sourceTrustTier()` at `AtomicUnitDamPreparedRuntime.ts:690-699`.
 */
const TRUST_TIER_LABELS: Record<string, string> = {
  system: 'System',
  first_party: 'First party',
  tenant_internal: 'Internal',
  connected_provider: 'Connected provider',
  external: 'External',
  untrusted: 'Untrusted',
  malicious_suspected: 'Suspected malicious',
}

/** `AtomicUnitSupportState` — `apps/core/src/config/database.ts:7527-7532`. */
const SUPPORT_STATE_LABELS: Record<string, string> = {
  supported: 'Supported by evidence',
  partially_supported: 'Partly supported',
  unknown: 'Support unknown',
  contradicted: 'Contradicted by other evidence',
  not_supported: 'No evidence attached',
}

/** `AtomicUnitAssessmentTable.confirmation_state` — `apps/core/src/config/database.ts:7796-7798`. */
const CONFIRMATION_STATE_LABELS: Record<string, string> = {
  unreviewed: 'Not reviewed yet',
  system_confirmed: 'Confirmed automatically',
  user_confirmed: 'Confirmed by a user',
  user_rejected: 'Rejected by a user',
  review_required: 'Needs a user to review it',
}

const GERMAN_LABELS: Record<string, string> = {
  'Recorded by a model': 'Vom Modell erfasst',
  File: 'Datei', 'File version': 'Dateiversion', 'Calendar event': 'Kalendereintrag',
  'Chat message': 'Chatnachricht', 'Chat run': 'Chatlauf', 'Chat thread': 'Chatverlauf', 'Chat turn': 'Chatbeitrag',
  Company: 'Unternehmen', Contact: 'Kontakt', Document: 'Dokument', 'Email attachment': 'E-Mail-Anhang',
  'Email message': 'E-Mail', 'Email thread': 'E-Mail-Verlauf', Note: 'Notiz', 'Document page': 'Dokumentseite',
  Task: 'Aufgabe', User: 'Benutzer', 'Read from the calendar': 'Aus dem Kalender gelesen',
  'Read from a chat': 'Aus einem Chat gelesen', 'Read from a document': 'Aus einem Dokument gelesen',
  'Read from an email': 'Aus einer E-Mail gelesen', 'Corrected by a user': 'Von einem Benutzer korrigiert',
  'Entered by a user': 'Von einem Benutzer eingetragen', 'Imported by the system': 'Vom System importiert',
  'Where it was first said': 'Ursprüngliche Quelle', 'Derived from': 'Abgeleitet aus',
  'Context around it': 'Zugehöriger Kontext', 'Canonical record': 'Ursprünglicher Datensatz',
  'Prepared observation': 'Aufbereitete Beobachtung', 'Final artifact': 'Abschließendes Ergebnis',
  'Supports it': 'Belegt die Aussage', 'Contradicts it': 'Widerspricht der Aussage',
  'Independently confirms it': 'Bestätigt die Aussage unabhängig', 'Visually confirms it': 'Bestätigt die Aussage visuell',
  'The whole record': 'Vollständiger Datensatz', 'A single field': 'Einzelnes Feld',
  'A passage of text': 'Textstelle', 'A document page': 'Dokumentseite', 'A table cell': 'Tabellenzelle',
  'An event entry': 'Ereigniseintrag', 'Something a tool produced': 'Werkzeugergebnis',
  'First party': 'Eigene Quelle', Internal: 'Intern', 'Connected provider': 'Verbundener Anbieter',
  External: 'Extern', Untrusted: 'Nicht vertrauenswürdig', 'Suspected malicious': 'Möglicherweise schädlich',
  'Supported by evidence': 'Durch Belege gestützt', 'Partly supported': 'Teilweise belegt',
  'Support unknown': 'Beleglage unbekannt', 'Contradicted by other evidence': 'Durch andere Belege widersprochen',
  'No evidence attached': 'Keine Belege vorhanden', 'Not reviewed yet': 'Noch nicht geprüft',
  'Confirmed automatically': 'Automatisch bestätigt', 'Confirmed by a user': 'Von einem Benutzer bestätigt',
  'Rejected by a user': 'Von einem Benutzer abgelehnt', 'Needs a user to review it': 'Prüfung durch einen Benutzer erforderlich',
}

function localize(label: string, locale?: string): string {
  return locale?.startsWith('de') ? GERMAN_LABELS[label] ?? label : label
}

/**
 * Retrieval-representation vocabularies (`AU5 C13-b2`).
 *
 * These four are translated rather than mapped to English here, because the representation section
 * is the only part of `/operations/knowledge` that ships in both locales. So the maps hold *message
 * keys* in the `knowledge` namespace instead of prose, and the same rule as above still holds: a
 * code with no key is shown verbatim, never guessed at and never hidden.
 *
 * Sources, mirrored rather than imported (`apps/web` has no import path into `apps/core`):
 * `owner_kind` and `exposure_state` are `AtomicUnitRepresentationOwnerKind` /
 * `AtomicUnitRepresentationExposureState` in `apps/core/src/config/database.ts`; the artifact,
 * preview, empty-reason and omission vocabularies are declared with the projection in
 * `apps/core/src/services/KnowledgeRetrievalTracePresentationService.ts`.
 * `citation-labels.test.ts` mirrors each vocabulary and fails if a member has no key, or if either
 * catalogue is missing one.
 */
const REPRESENTATION_OWNER_KIND_KEYS: Record<string, string> = {
  stored_unit: 'representations.ownerKind.stored_unit',
  virtual_unit: 'representations.ownerKind.virtual_unit',
}

const REPRESENTATION_EXPOSURE_STATE_KEYS: Record<string, string> = {
  pending: 'representations.exposureState.pending',
  active: 'representations.exposureState.active',
  stale: 'representations.exposureState.stale',
  blocked: 'representations.exposureState.blocked',
  hidden: 'representations.exposureState.hidden',
}

const REPRESENTATION_ARTIFACT_STATUS_KEYS: Record<string, string> = {
  none: 'representations.artifactStatus.none',
  available: 'representations.artifactStatus.available',
  superseded: 'representations.artifactStatus.superseded',
  missing: 'representations.artifactStatus.missing',
  unreadable: 'representations.artifactStatus.unreadable',
}

const REPRESENTATION_EMPTY_REASON_KEYS: Record<string, string> = {
  unit_unknown: 'representations.emptyReason.unit_unknown',
  capability_not_enabled: 'representations.emptyReason.capability_not_enabled',
  store_absent: 'representations.emptyReason.store_absent',
  store_unavailable: 'representations.emptyReason.store_unavailable',
  no_bindings: 'representations.emptyReason.no_bindings',
}

const REPRESENTATION_OMISSION_KEYS: Record<string, string> = {
  rollout_unreadable: 'representations.omission.rollout_unreadable',
  unit_unverified: 'representations.omission.unit_unverified',
  representation_store_absent: 'representations.omission.representation_store_absent',
  representation_store_unavailable: 'representations.omission.representation_store_unavailable',
  binding_invalid: 'representations.omission.binding_invalid',
}

/** The message key for a code, or `null` when the vocabulary does not know it yet. */
function keyed(map: Record<string, string>, code: string | null | undefined): string | null {
  if (!code) return null
  return map[code] ?? null
}

export function representationOwnerKindKey(code: string | null | undefined): string | null {
  return keyed(REPRESENTATION_OWNER_KIND_KEYS, code)
}

export function representationExposureStateKey(code: string | null | undefined): string | null {
  return keyed(REPRESENTATION_EXPOSURE_STATE_KEYS, code)
}

export function representationArtifactStatusKey(code: string | null | undefined): string | null {
  return keyed(REPRESENTATION_ARTIFACT_STATUS_KEYS, code)
}

export function representationEmptyReasonKey(code: string | null | undefined): string | null {
  return keyed(REPRESENTATION_EMPTY_REASON_KEYS, code)
}

export function representationOmissionKey(code: string | null | undefined): string | null {
  return keyed(REPRESENTATION_OMISSION_KEYS, code)
}

/**
 * The embedding revision, in one line a user can compare across representations:
 * "jina-embeddings-v3 · 1024 dims". The provider and the index contract stay out of the line and
 * are shown beside it; what a reader compares is the model and the dimensionality.
 */
export function embeddingRevisionSummary(
  revision: { model?: string | null; dimensions?: number | null } | null | undefined
): string | null {
  if (!revision) return null
  const model = revision.model?.trim()
  if (!model) return null
  return revision.dimensions ? `${model} · ${revision.dimensions}` : model
}

/** The vocabularies above, exported so the mirror test can count them at their source. */
export const REPRESENTATION_LABEL_KEYS = {
  ownerKind: REPRESENTATION_OWNER_KIND_KEYS,
  exposureState: REPRESENTATION_EXPOSURE_STATE_KEYS,
  artifactStatus: REPRESENTATION_ARTIFACT_STATUS_KEYS,
  emptyReason: REPRESENTATION_EMPTY_REASON_KEYS,
  omission: REPRESENTATION_OMISSION_KEYS,
} as const

/** Known code -> human label; anything else falls back to the code itself, never to a guess. */
function labelled(map: Record<string, string>, code: string | null | undefined): string {
  if (!code) return '—'
  return map[code] ?? code
}

export function objectTypeCitationLabel(code: string | null | undefined, locale?: string): string {
  return localize(labelled(OBJECT_TYPE_LABELS, code), locale)
}

export function originKindLabel(code: string | null | undefined, locale?: string): string {
  return localize(labelled(ORIGIN_KIND_LABELS, code), locale)
}

/** Covers both vocabularies: a source carries a source role, an evidence ref an evidence role. */
export function sourceRoleLabel(code: string | null | undefined, locale?: string): string {
  if (!code) return '—'
  return localize(SOURCE_ROLE_LABELS[code] ?? EVIDENCE_ROLE_LABELS[code] ?? code, locale)
}

export function locatorTypeLabel(code: string | null | undefined, locale?: string): string {
  return localize(labelled(LOCATOR_TYPE_LABELS, code), locale)
}

export function trustTierLabel(code: string | null | undefined, locale?: string): string {
  return localize(labelled(TRUST_TIER_LABELS, code), locale)
}

export function supportStateLabel(code: string | null | undefined, locale?: string): string {
  return localize(labelled(SUPPORT_STATE_LABELS, code), locale)
}

export function confirmationStateLabel(code: string | null | undefined, locale?: string): string {
  return localize(labelled(CONFIRMATION_STATE_LABELS, code), locale)
}

/**
 * A short, stable handle for an identifier we are allowed to show but must never show alone.
 * Always rendered behind a human type label, so the reader sees "Email thread · 80000000".
 */
export function shortRef(objectId: string | null | undefined): string {
  if (!objectId) return '—'
  return objectId.length > 8 ? objectId.slice(0, 8) : objectId
}
