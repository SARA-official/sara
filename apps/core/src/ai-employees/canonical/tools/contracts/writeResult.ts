import { findCanonicalAgentToolRegistryEntry } from '../registry'

const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object'
  && !Array.isArray(value) ? value as Record<string, unknown> : null
const text = (value: unknown): string | null => typeof value === 'string' && value.length > 0 ? value : null

/** Classification is descriptive only. Existing executor admission and confirmation remain authority. */
export function isCanonicalBusinessWrite(toolName: string): boolean {
  const entry = findCanonicalAgentToolRegistryEntry(toolName)
  return Boolean(entry?.metadata.side_effects && entry.handlerKind !== 'runtime_meta'
    && entry.handlerKind !== 'scheduler' && toolName !== 'chat_message_create')
}

const ENTITY_TYPES: Readonly<Record<string, string>> = {
  task: 'task', note: 'note', contact: 'person', company: 'company', initiative: 'topic',
  calendar_event: 'calendar_event', event: 'calendar_event', draft: 'email_message', draft_snapshot: 'email_message',
  artifact: 'document', document: 'document',
}
const NOT_OFFERED_REASONS = new Set(['tool_not_offered_in_current_run', 'native_schema_not_loaded'])
const DISABLED_CODES = new Set(['CONNECTION_WRITE_ACCESS_DISABLED', 'UCONNECTOR_WRITE_ACCESS_DISABLED', 'WRITE_ACCESS_DISABLED'])

/** Add the common receipt fields without turning a prepared command or unknown result into an effect.
 * Reads, the memory follow-up and own replies retain their existing contracts. Result bodies remain
 * intact; only explicitly typed no-effect outcomes replace success-shaped operation status.
 */
export function projectCanonicalWriteResult(toolName: string, _payload: Record<string, unknown>, rawResult: string, refusalCode?: string): string {
  if (!isCanonicalBusinessWrite(toolName)) return rawResult
  let parsed: unknown
  try { parsed = JSON.parse(rawResult) } catch {
    // The native status writer's committed receipt predates the common object contract.
    const ids = Array.isArray(_payload.task_ids) ? _payload.task_ids : []
    if (toolName !== 'task_status_move' || ids.length !== 1 ||
        rawResult !== `OK: moved ${ids.length} task(s) to ${String(_payload.status)}`) return rawResult
    parsed = {status: 'success', task: {id: ids[0], status: _payload.status}}
  }
  const envelope = object(parsed)
  if (!envelope) return rawResult
  const detected = object(envelope.detected)
  const result = object(envelope.result)
  const sources = [envelope, result].filter((value): value is Record<string, unknown> => value !== null)
  let entity: Record<string, unknown> | null = null
  let what: string | null = null
  for (const source of sources) {
    for (const [key, kind] of Object.entries(ENTITY_TYPES)) {
      const candidate = object(source[key])
      if (!candidate || !text(candidate.id)) continue
      entity = candidate
      what = kind
      break
    }
    if (entity) break
  }
  // These native adapters return the canonical target id directly after a confirmed write.
  const internalId = toolName === 'initiative_create' || toolName === 'initiative_update' ? text(envelope.initiative_id)
    : toolName === 'crm_contact_create' || toolName === 'crm_contact_update' ||
      toolName === 'crm_contact_photo_set' ? text(envelope.contact_id)
    : toolName === 'crm_contact_enrich_from_mail' ? text(envelope.contactId) : null
  const filled = Array.isArray(envelope.filled) ? envelope.filled : null
  const enrichment = toolName === 'crm_contact_enrich_from_mail' && filled !== null
  const enriched = enrichment && (filled?.length ?? 0) > 0
  const nativeConfirmed = internalId !== null && (['created', 'updated'].includes(String(envelope.status)) ||
    (toolName === 'crm_contact_photo_set' && envelope.status === 'photo_set') || enriched)
  if (internalId && !what) what = toolName.startsWith('initiative_') ? 'topic' : 'person'
  if (nativeConfirmed && !entity) {
    entity = {id: internalId}
  }
  const code = text(envelope.code) ?? refusalCode ?? text(detected?.write_code) ?? text(envelope.error_code)
  const disabled = [envelope.code, envelope.error_code, detected?.write_code].some(value => DISABLED_CODES.has(String(value)))
  const unconfirmed = envelope.status === 'unconfirmed'
  const denied = !unconfirmed && (typeof envelope.error_code === 'string' || envelope.status === 'error' || envelope.status === 'rejected')
  const notOffered = refusalCode === 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED' || disabled || NOT_OFFERED_REASONS.has(String(detected?.reason))
  // Only a successful canonical receipt containing the affected entity confirms a new effect.
  // A proposal waiting for confirmation is a preparation, never an external execution receipt.
  const draftReceipt = toolName === 'email_draft_create' && text(envelope.draft_id) !== null
    && (text(object(envelope.provider_draft)?.id) !== null || envelope.canonical_receipt === true)
  if (draftReceipt) what = 'email_message'
  const confirmed = nativeConfirmed || draftReceipt || entity !== null && (envelope.status === 'success' || result?.status === 'success')
    && object(envelope.execution)?.status !== 'error'
  const replayedDraft = draftReceipt && envelope.state === 'replayed'
  const outcome = unconfirmed ? 'unconfirmed' : envelope.outcome ?? (enrichment && !enriched ? 'executed_no_effect' : replayedDraft ? 'executed_no_effect' : notOffered ? 'not_offered' : denied ? 'rejected' : confirmed ? 'executed' : null)
  const noEffect = outcome === 'executed_no_effect'
  const id = envelope.id ?? entity?.id ?? internalId ?? envelope.draft_id ?? null
  const projected = {
    ...envelope,
    what: envelope.what ?? what,
    where: envelope.where ?? (draftReceipt ? envelope.draft_ref ?? `email_message:${String(id)}` : what && id ? `${what}:${String(id)}` : null),
    id,
    state_after: envelope.state_after ?? (enrichment ? enriched
      ? Object.fromEntries((filled ?? []).map((field: any) => [field.field, field.value])) : 'unchanged'
      : draftReceipt ? 'draft' : entity?.state ?? entity?.status ?? null),
    transition: noEffect ? null : envelope.transition ?? (confirmed && toolName.endsWith('_create') && envelope.state !== 'updated' ? 'activate' : null),
    ...(outcome ? { outcome } : {}),
    ...(code && (denied || notOffered || unconfirmed && typeof envelope.error_code === 'string') ? { code } : {}),
    ...(unconfirmed ? (typeof envelope.message === 'string' ? { cause_message: envelope.message } : {})
      : disabled ? { message: 'Schreiben ist für diese Verbindung ausgeschaltet. Den Schalter findest du unter Einstellungen > Verbindungen bei der Verbindung.' }
      : notOffered ? { message: 'Dieser Schreibvorgang wird in diesem Lauf nicht angeboten. Die Schreibfreigabe findest du unter Einstellungen > Verbindungen bei der Verbindung.' }
        // Our own refusal of an argument says what to correct. A general sentence in its place left the model, and the
        // diagnostic built from message, without the field. Only the marked refusals: the same codes also carry text
        // that was caught from an adapter or the database.
        : denied && detected?.argument_refusal === true && text(envelope.message) ? {}
        : denied && envelope.code !== 'conflict' ? { message: toolName === 'connected_change_propose'
          ? 'Der Schreibvorgang wurde abgelehnt. Prüfe die Schreibfreigabe unter Einstellungen > Verbindungen bei der Verbindung.'
          : 'Der Schreibvorgang wurde abgelehnt. Es wurde keine Wirkung bestätigt.',
          ...(typeof envelope.message === 'string' ? { cause_message: envelope.message } : {}) } : {}),
    ...(noEffect ? { status: 'executed_no_effect', message: envelope.code === 'already_exists'
      ? 'Das Ergebnis ist bereits vorhanden. Dieser Aufruf blieb ohne Wirkung.'
      // A producer's own explanation of a dedupe (e.g. user_info_send: already informed at <ts>) must reach the model: B read the bare
      // 'ohne Wirkung' as a failed send (2026-11-10 21:10, evidence internal notes).
      : envelope.created === false && typeof envelope.message === 'string' && envelope.message ? envelope.message : 'Der Aufruf blieb ohne Wirkung.',
      ...(object(envelope.execution) ? { execution: { ...object(envelope.execution), status: 'executed_no_effect' } } : {}) } : {}),
  }
  return JSON.stringify(projected)
}
