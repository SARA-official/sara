/** Display data from a completed canonical write. Never a permission or a citation source. */
export interface ConfirmedWriteDisplay {
  identifierLabels: Record<string, string>
  operationLabel: string
}

type Labels = Record<string, unknown>
const record = (value: unknown): Labels | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Labels : null
const name = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value : undefined
const STATES: Record<string, [string, string]> = {
  active: ['aktiv', 'active'], paused: ['pausiert', 'paused'], archived: ['archiviert', 'archived'],
  completed: ['abgeschlossen', 'completed'], backlog: ['Rückstand', 'backlog'], todo: ['offen', 'to do'],
  in_progress: ['in Arbeit', 'in progress'], review: ['in Prüfung', 'in review'], done: ['abgeschlossen', 'done'],
  cancelled: ['abgebrochen', 'cancelled'], created: ['angelegt', 'created'], updated: ['geändert', 'updated'],
  success: ['ausgeführt', 'executed'], activate: ['angelegt', 'created'], none: ['ohne Änderung', 'unchanged'],
  executed: ['ausgeführt', 'executed'], executed_no_effect: ['ohne Wirkung', 'without effect'],
}

export function writeDisplayNames(displayName: unknown, hatName?: unknown): { de: Labels; en: Labels } {
  const names = { ...(name(displayName) ? { name: displayName } : {}), ...(name(hatName) ? { hat_name: hatName } : {}) }
  return { de: { ...names }, en: { ...names } }
}

/** Add labels only; retain all technical fields and the original outcome without alteration. */
export function addConfirmedWriteDisplay(receipt: Labels): Labels {
  if (!['executed', 'executed_no_effect'].includes(String(receipt.outcome)) || receipt.error_code || ['error', 'rejected'].includes(String(receipt.status))) return receipt
  const entity = record(receipt.task) ?? record(receipt.note) ?? record(receipt.contact)
  const after = record(receipt.state_after)
  const existing = record(receipt.display_labels)
  const oldDe = record(existing?.de)
  const displayName = name(oldDe?.name) ?? name(entity?.title) ?? name(entity?.name) ?? name(after?.name)
  const hatName = name(oldDe?.hat_name)
  const kind = receipt.what === 'topic' ? 'initiative' : String(receipt.what ?? '')
  const references: Record<string, string> = {}
  if (displayName && name(receipt.id) && ['task', 'initiative', 'note', 'person', 'custom_entity_record'].includes(kind))
    references[`${kind}:${receipt.id}`] = displayName
  const hatId = after?.hat_id
  if (hatName && name(hatId)) references[`hat:${hatId}`] = hatName
  const state = typeof receipt.state_after === 'string' ? receipt.state_after : after?.status ?? entity?.status
  const labels = (locale: 'de' | 'en', index: 0 | 1): Labels => ({
    ...record(existing?.[locale]), ...(displayName ? { name: displayName } : {}),
    ...(hatName ? { hat_name: hatName } : {}),
    operation: index === 0 ? 'Datenänderung' : 'record change',
    ...(STATES[String(receipt.status)] ? { status: STATES[String(receipt.status)]![index] } : {}),
    ...(STATES[String(state)] ? { state: STATES[String(state)]![index] } : {}),
    ...(STATES[String(receipt.transition)] ? { transition: STATES[String(receipt.transition)]![index] } : {}),
    ...(receipt.outcome === 'executed_no_effect' ? { status: STATES.executed_no_effect![index], transition: STATES.none![index] } : {}),
    references,
  })
  return { ...receipt, display_labels: { de: labels('de', 0), en: labels('en', 1) } }
}

export function confirmedWriteDisplay(receipt: Labels, language?: string): ConfirmedWriteDisplay | null {
  if (!['executed', 'executed_no_effect'].includes(String(receipt.outcome)) || receipt.error_code || ['error', 'rejected'].includes(String(receipt.status))) return null
  const labels = record(record(receipt.display_labels)?.[language && !language.toLowerCase().startsWith('de') ? 'en' : 'de'])
  const refs = record(labels?.references)
  if (!labels || !refs || !name(labels.operation)) return null
  const identifierLabels: Record<string, string> = {}
  for (const [ref, label] of Object.entries(refs)) {
    if (!/^(task|initiative|note|person|hat|custom_entity_record):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref) || !name(label)) continue
    identifierLabels[ref] = label as string
    // Only the confirmed Hat id may also be displayed without a typed prefix.
    if (ref.startsWith('hat:')) identifierLabels[ref.slice(4)] = label as string
  }
  return { identifierLabels, operationLabel: labels.operation as string }
}
