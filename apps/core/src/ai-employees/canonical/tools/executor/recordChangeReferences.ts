import { createHash } from 'node:crypto'
import { getReferenceStore } from './references'
import type { CanonicalAgentExecutorInput } from './shared'
import { rememberSeenVersion } from './writeVersions'
import { namesAfterWrite, recordNames } from './recordNames'

export const RECORD_CHANGE_REFERENCES_SCHEMA = 'sara.record-change-references.v1' as const
export interface RecordChangeReference {
  canonical_ref: string
  id: string
  handle: string
  kind: string
  read: boolean
  version?: number | string
  source_version?: number | string
  names?: string[]
  tenantId: string
  actorId: string
  runId: string
  turnId: string
  source_tool: string
  source_step?: string
  stale?: boolean
}
interface ReceiptBinding extends RecordChangeReference { paths: string[] }
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const HANDLE = /^record_[a-z_]+_[1-9][0-9]*$/
const record = (v: unknown): Record<string, unknown> | null => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null
const kindOf = (v: unknown): string | null => {
  if (typeof v !== 'string') return null
  const aliases: Record<string, string> = { person: 'contact', contacts: 'contact', companies: 'company', tasks: 'task', notes: 'note', initiatives: 'initiative', custom_entity_record: 'custom_entity_record', record_type: 'entity_type', chat_read_result_step: 'read_result', email: 'email_message', mail: 'email_message', document: 'asset' }
  const value = aliases[v] ?? v
  return ['contact', 'company', 'task', 'note', 'initiative', 'custom_entity_record', 'contact_company', 'entity_type', 'board', 'user_profile', 'hat', 'read_result', 'email_message', 'asset'].includes(value) ? value : null
}
const slotKinds: Record<string, string> = {
  contact_id: 'contact', person_id: 'contact', company_id: 'company', task_id: 'task', parent_task_id: 'task', note_id: 'note',
  initiative_id: 'initiative', entity_type_id: 'entity_type', entity_id: 'custom_entity_record',
  record_id: 'custom_entity_record', company_link_id: 'contact_company', contact_company_id: 'contact_company',
  mail_id: 'email_message', email_message_id: 'email_message', asset_id: 'asset',
  board_id: 'board', assignee_user_profile_id: 'user_profile', user_profile_id: 'user_profile', hat_id: 'hat',
}
// These are source/business text, not structural records. In particular, never parse JSON quoted in text.
const OPAQUE = new Set(['body', 'body_text', 'body_html', 'text', 'content', 'quote', 'source_quote', 'excerpt', 'proof', 'notes', 'description', 'markdown', 'raw', 'initial_markdown', 'metadata'])
const MACHINE = new Set(['record_version', 'version', 'source_version', 'asset_version_id', 'extracted_text_version_id', 'source_hash', 'hash', 'sha256', 'cursor', 'next_cursor', 'page_token', 'continuation_token', 'token', 'tokens', 'idempotency_key', 'etag', 'source_etag'])
const normalizeName = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ')
const pointer = (path: string, key: string | number) => `${path}/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`
function scope(input: CanonicalAgentExecutorInput) {
  const runtime = input.runtime
  return input.userId && runtime?.runId && runtime.chatTurnId
    ? { tenantId: input.tenantId, actorId: input.userId, runId: runtime.runId, turnId: runtime.chatTurnId } : null
}
function inScope(value: RecordChangeReference, current: NonNullable<ReturnType<typeof scope>>) {
  return value.tenantId === current.tenantId && value.actorId === current.actorId && value.runId === current.runId && value.turnId === current.turnId
}
function typedRef(value: unknown): { id: string; kind: string } | null {
  if (typeof value !== 'string') return null
  const at = value.indexOf(':')
  const kind = kindOf(value.slice(0, at))
  const id = value.slice(at + 1)
  return at > 0 && kind && UUID.test(id) ? { id, kind } : null
}
function rootKind(input: CanonicalAgentExecutorInput): string | null {
  const tool = String(input.toolName)
  const payload = record(input.payload)
  if (tool === 'workspace_read' || tool === 'data.query' || tool === 'data_query') return kindOf(payload?.domain ?? payload?.entity)
  if (/^crm_contact_(lookup|read|create|update)/u.test(tool)) return 'contact'
  if (/^company_(lookup|create|update|restore)/u.test(tool)) return 'company'
  if (/^task_/u.test(tool)) return 'task'
  if (/^note_/u.test(tool)) return 'note'
  if (/^initiative_/u.test(tool)) return 'initiative'
  if (/^email_message_/u.test(tool)) return 'email_message'
  if (/^asset_/u.test(tool)) return 'asset'
  if (tool === 'connected_system_read' && ['sara.document.retrieval', 'sara.asset.text.read'].includes(String(payload?.capability_id))) return 'asset'
  return null
}
export const isRead = (tool: string) => ['workspace_read', 'data.query', 'data_query', 'connected_system_read', 'connected_result_read', 'email_message_search_text'].includes(tool) || /_(?:lookup(?:_one|_many)?|read|list|search)$/u.test(tool)
/** Writes whose name or title is the one of the record itself. A result of a task has a title of its own. */
const namesItsRecord = /^(?:task|note|company|initiative|crm_contact)_(?:create|update)$/u
const successful = (obj: Record<string, unknown>) => !obj.error_code && obj.ok !== false &&
  !['error', 'failed', 'denied', 'not_found', 'refused'].includes(String(obj.status ?? '')) &&
  (obj.status !== 'blocked' || (typeof obj.id === 'string' && UUID.test(obj.id) &&
    (typeof obj.title === 'string' || typeof obj.name === 'string')))


/** Mirror the existing model-view numeric-token fence; never round source business numbers. */
function losslessNumbers(raw: string): boolean {
  for (const token of raw.matchAll(/"(?:\\.|[^"\\])*"|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/gu)) {
    if (token[1] !== undefined && JSON.stringify(Number(token[1])) !== token[1]) return false
  }
  return true
}

/** Captures identifiers only from host-returned structured slots; aliases never grant permission. */
export function rememberRecordChangeReferences(input: CanonicalAgentExecutorInput, raw: string, since = Date.now()): string {
  if (!losslessNumbers(raw)) return raw
  let output: unknown
  try { output = JSON.parse(raw) } catch { return raw }
  const root = record(output)
  const current = scope(input)
  if (!root || !current || !successful(root)) return raw
  const tool = String(input.toolName)
  const read = isRead(tool)
  // Unknown tools (especially source text readers) cannot mint arbitrary record identities.
  if (!rootKind(input) && !['workspace_read', 'data.query', 'data_query', 'connected_result_read'].includes(tool)) return raw
  const store = getReferenceStore(input)
  store.recordChangeReferences ??= new Map()
  const bindings = new Map<string, ReceiptBinding>()
  const captureVersion = `observed_capture:${createHash('sha256').update(raw).digest('hex')}`
  const bind = (id: string, kind: string, path: string, row?: Record<string, unknown>) => {
    if (read && row) rememberSeenVersion(input, kind, id, row, since)
    const version = read && row && (typeof row.record_version === 'number' || typeof row.record_version === 'string')
      ? row.record_version : read && row && (typeof row.version === 'number' || typeof row.version === 'string') ? row.version : undefined
    const sourceVersion = read && (row || ['read_result', 'email_message', 'asset'].includes(kind))
      ? row && (typeof row.source_version === 'string' || typeof row.source_version === 'number') ? row.source_version
        : row && typeof row.source_hash === 'string' ? row.source_hash
          : row && kind === 'asset' && typeof (row.asset_version_id ?? row.extracted_text_version_id) === 'string'
            ? (row.asset_version_id ?? row.extracted_text_version_id) as string : captureVersion : undefined
    const canonical = `${kind === 'read_result' ? 'chat_read_result_step' : kind}:${id}`
    const before = read ? [] : [...store.recordChangeReferences!.values()].filter(item => !item.stale && inScope(item, current) && item.canonical_ref === canonical)
    // The name in a request belongs to the record it creates or changes, never to another one the receipt mentions.
    const names = read ? recordNames(row) : namesAfterWrite(row, row === root && namesItsRecord.test(tool) ? record(input.payload) : null, before.flatMap(item => item.names ?? []))
    const alreadyBound = !read ? [...bindings.values()].find(item => item.canonical_ref === canonical) : undefined
    if (alreadyBound) {
      if (!alreadyBound.paths.includes(path)) alreadyBound.paths.push(path)
      // The state after the change stands deeper in the receipt and names the record best.
      const own = recordNames(row), held = store.recordChangeReferences!.get(alreadyBound.handle)
      if (own.length) for (const item of [alreadyBound, held]) if (item) item.names = own
      return
    }
    let existing: RecordChangeReference | undefined
    const step = input.runtime?.stepId ?? input.runtime?.toolCallId
    const priorWrite = !read && step ? [...store.recordChangeReferences!.values()].find(item =>
      !item.stale && inScope(item, current) && item.canonical_ref === canonical && !item.read && item.source_step === step) : undefined
    if (priorWrite) {
      const receipt = { ...priorWrite, paths: [path] }
      bindings.set(priorWrite.handle, receipt)
      return
    }
    for (const item of store.recordChangeReferences!.values()) {
      if (!inScope(item, current) || item.canonical_ref !== canonical || item.stale) continue
      // A successful write fences older read OCC; a changed read version fences its old handle.
      if (!read || (item.read && version !== undefined && item.version !== version) ||
        (item.read && ['email_message', 'asset'].includes(kind) && sourceVersion !== undefined && item.source_version !== sourceVersion)) item.stale = true
      else if (item.read === read) existing = item
    }
    if (!existing) {
      const handle = `record_${kind}_${store.recordChangeReferenceSequence = (store.recordChangeReferenceSequence ?? 0) + 1}`
      existing = { ...current, id, kind, canonical_ref: canonical, handle, read, source_tool: tool, ...(step ? { source_step: step } : {}),
        ...(version !== undefined ? { version } : {}),
        ...(sourceVersion !== undefined ? { source_version: sourceVersion } : {}),
        ...(names.length ? { names: [...new Set(names)] } : {}) }
      store.recordChangeReferences!.set(handle, existing)
    } else if (names.length) existing.names = [...new Set([...(existing.names ?? []), ...names])]
    const receipt = bindings.get(existing.handle) ?? { ...existing, paths: [] }
    if (!receipt.paths.includes(path)) receipt.paths.push(path)
    bindings.set(existing.handle, receipt)
  }
  const walk = (value: unknown, path: string, inherited: string | null) => {
    if (Array.isArray(value)) { value.forEach((child, index) => walk(child, pointer(path, index), inherited)); return }
    const row = record(value)
    if (!row || !successful(row)) return
    const kind = kindOf(row.kind ?? row.entity ?? row.object_type ?? row.domain) ?? inherited
    const ownRef = typedRef(row.record_ref ?? row.person_ref ?? row.ref)
    const fieldDefinition = 'field_type' in row || 'field_key' in row ||
      ('key' in row && ('type' in row || 'entity_type_id' in row))
    const ownKind = fieldDefinition ? null : ownRef?.kind ?? (typeof row.entity_type_id === 'string' && typeof row.id === 'string' && row.id !== row.entity_type_id
      ? 'custom_entity_record' : (kind === 'company' || kind === 'contact_company') && typeof row.company_id === 'string' && typeof row.id === 'string' && row.id !== row.company_id ? 'contact_company' : kind)
    // Prefer the explicit ref over a wrapper's inherited domain.
    const ownId = fieldDefinition ? null : ownRef?.id ?? (typeof row.id === 'string' && UUID.test(row.id) ? row.id :
      ownKind && typeof row[`${ownKind}_id`] === 'string' && UUID.test(row[`${ownKind}_id`] as string) ? row[`${ownKind}_id`] as string : null)
    for (const [key, child] of Object.entries(row)) {
      if (key === 'record_change_references' || OPAQUE.has(key)) continue
      const childPath = pointer(path, key)
      const typed = typedRef(child)
      if (typed && ['record_ref', 'person_ref', 'ref', 'company_ref', 'task_ref', 'contact_ref', 'note_ref', 'initiative_ref', 'source_ref', 'asset_ref', 'email_ref', 'mail_ref'].includes(key)) {
        bind(typed.id, typed.kind, childPath, ownId === typed.id ? row : undefined)
      } else if (typeof child === 'string' && UUID.test(child)) {
        const slotKind = slotKinds[key] ?? (key === 'message_id' && ownKind === 'email_message' ? 'email_message' : key === 'id' ? ownKind : null)
        if (slotKind) bind(child, slotKind, childPath, ownId === child && ownKind === slotKind ? row : undefined)
      } else if (['source_refs', 'evidence_refs'].includes(key) && Array.isArray(child)) {
        child.forEach((item, index) => { const source = typedRef(item)
          if (source) bind(source.id, source.kind, pointer(childPath, index)) })
      } else if (key === 'result' && typeof child === 'string' && !path.split('/').includes('fields') && losslessNumbers(child)) {
        try { walk(JSON.parse(child), pointer(childPath, '@json'), ownKind) } catch { /* Literal non-JSON results remain untouched. */ }
      } else if (key === 'reads' && Array.isArray(child)) {
        const reads = record(input.payload)?.reads
        child.forEach((item, index) => walk(item, pointer(childPath, index),
          Array.isArray(reads) ? kindOf(record(reads[index])?.domain) : null))
      } else {
        const nestedKind = ({ contacts: 'contact', contact: 'contact', companies: 'company', company: 'company',
          tasks: 'task', task: 'task', notes: 'note', note: 'note', initiatives: 'initiative', initiative: 'initiative',
          email_message: 'email_message', message: ownKind === 'email_message' ? 'email_message' : null,
          asset: 'asset', document: 'asset', email_messages: 'email_message', messages: ownKind === 'email_message' ? 'email_message' : null,
          assets: 'asset', documents: 'asset', company_link: 'contact_company', entity_types: 'entity_type', record_types: 'entity_type',
          assignee: 'user_profile', user_profile: 'user_profile',
          result: ownKind, data: ownKind, records: ownKind, record: ownKind, items: ownKind,
          matches: ownKind, rows: ownKind, results: ownKind, identity: ownKind, detail: ownKind,
          state_after: ownKind } as Record<string, string | null>)[key] ?? null
        walk(child, childPath, nestedKind)
      }
    }
  }
  walk(root, '', rootKind(input))
  if (read && input.runtime?.stepId && UUID.test(input.runtime.stepId)) bind(input.runtime.stepId, 'read_result', '')
  if (!bindings.size) return raw
  return JSON.stringify({ ...root, record_change_references: { schema: RECORD_CHANGE_REFERENCES_SCHEMA,
    bindings: [...bindings.values()], omitted: store.recordChangeReferencesOmitted ?? 0,
    recovery: 'If a record handle is unavailable, re-read the same authorized selection. Missing handles or omitted versions grant no write authority.' } })
}

/** Exact name or issued handle only. Raw UUIDs and typed canonical refs never resolve. */
export function resolveRecordChangeReference(input: CanonicalAgentExecutorInput, selector: string,
  expectedKind?: string, options?: { earlierTurns?: boolean }): RecordChangeReference | null {
  const current = scope(input)
  if (!current || typeof selector !== 'string' || !selector.trim() || UUID.test(selector.trim()) || typedRef(selector.trim())) return null
  const kind = expectedKind ? kindOf(expectedKind) : null
  if (expectedKind && !kind) return null
  const values = getReferenceStore(input).recordChangeReferences
  // A read may reuse a handle SARA issued in an earlier turn of the same chat: tenant, actor,
  // freshness and kind still fence it. The name branch below stays on the exact run and turn.
  const eligible = (item: RecordChangeReference) => !item.stale && (options?.earlierTurns
    ? item.tenantId === current.tenantId && item.actorId === current.actorId : inScope(item, current)) &&
    (!kind || item.kind === kind)
  const direct = values?.get(selector.trim())
  // A list and a detail read hash different response bodies even for the same record.
  // Never reuse the superseded receipt. For an earlier-turn read only, resolve its
  // identity to the unique live receipt from that same turn. The reader rechecks access.
  if (options?.earlierTurns && direct?.stale && direct.read && direct.turnId !== current.turnId &&
    direct.tenantId === current.tenantId && direct.actorId === current.actorId &&
    (direct.kind === 'email_message' || direct.kind === 'asset') &&
    String(direct.source_version).startsWith('observed_capture:')) {
    const replacements = [...values!.values()].filter(item => eligible(item) && item.read &&
      inScope(item, direct) && item.kind === direct.kind && item.id === direct.id &&
      item.canonical_ref === direct.canonical_ref && item.version === direct.version &&
      String(item.source_version).startsWith('observed_capture:') && item.source_version !== direct.source_version)
    return replacements.length === 1 ? { ...replacements[0]! } : null
  }
  if (direct) return eligible(direct) ? { ...direct } : null
  if (HANDLE.test(selector.trim())) return null
  const candidates = [...(values?.values() ?? [])].filter(item => !item.stale && inScope(item, current) &&
    (!kind || item.kind === kind) && item.names?.some(name => normalizeName(name) === normalizeName(selector)))
  const distinct = new Map(candidates.map(item => [item.canonical_ref, item]))
  return distinct.size === 1 ? { ...distinct.values().next().value! } : null
}

/** Projects only structural paths attested by the host marker, never business text strings. */
export function projectRecordChangeReferenceView(raw: string): string {
  if (!losslessNumbers(raw)) return raw
  let output: unknown
  try { output = JSON.parse(raw) } catch { return raw }
  const root = record(output)
  const marker = record(root?.record_change_references)
  if (!root || marker?.schema !== RECORD_CHANGE_REFERENCES_SCHEMA || !Array.isArray(marker.bindings)) return raw
  const paths = new Map<string, { id: string; canonical_ref: string; handle: string }>()
  for (const value of marker.bindings) {
    const binding = record(value)
    if (!binding || typeof binding.id !== 'string' || !UUID.test(binding.id) || typeof binding.canonical_ref !== 'string' ||
      typeof binding.handle !== 'string' || !HANDLE.test(binding.handle) || !Array.isArray(binding.paths)) continue
    for (const path of binding.paths) if (typeof path === 'string') paths.set(path, binding as unknown as { id: string; canonical_ref: string; handle: string })
  }
  const readResults = marker.bindings.map(record).filter((binding): binding is Record<string, unknown> =>
    Boolean(binding && binding.kind === 'read_result' && typeof binding.id === 'string' && UUID.test(binding.id) &&
      typeof binding.handle === 'string' && HANDLE.test(binding.handle)))
  const knownBindings = marker.bindings.map(record).filter((binding): binding is Record<string, unknown> =>
    Boolean(binding && typeof binding.id === 'string' && UUID.test(binding.id) && typeof binding.kind === 'string' &&
      typeof binding.handle === 'string' && HANDLE.test(binding.handle)))
  const structuralFallback = (value: unknown, key: string): string | null => {
    const typed = typedRef(value)
    const allowedRef = ['ref', 'record_ref', 'person_ref', 'company_ref', 'task_ref', 'contact_ref', 'note_ref',
      'initiative_ref', 'source_ref', 'asset_ref', 'email_ref', 'mail_ref', 'source_refs', 'evidence_refs'].includes(key)
    const kind = slotKinds[key] ?? (key === 'message_id' ? 'email_message' : allowedRef ? typed?.kind : undefined)
    const id = typeof value === 'string' && UUID.test(value) ? value : allowedRef ? typed?.id : undefined
    if (!id || (key !== 'id' && !kind)) return null
    const matches = knownBindings.filter(binding => binding.id === id && binding.kind !== 'read_result' && (!kind || binding.kind === kind))
    const handles = [...new Set(matches.map(binding => binding.handle as string))]
    return handles.length === 1 ? handles[0]! : null
  }
  const project = (value: unknown, path: string, structuralKey = ''): unknown => {
    const fallback = structuralFallback(value, structuralKey)
    if (fallback) return fallback
    if (/\/reopen\/(?:arguments\/)?record_ref$/.test(path) && typeof value === 'string') {
      const match = /^chat_read_result:([0-9a-f-]{36})(?::[0-9a-f]{64})?$/i.exec(value)
      const alias = match ? readResults.find(binding => binding.id === match[1]) : undefined
      if (alias) return alias.handle
    }
    const binding = paths.get(path)
    if (binding && (value === binding.id || value === binding.canonical_ref || typedRef(value)?.id === binding.id)) return binding.handle
    if (Array.isArray(value)) return value.map((child, index) => project(child, pointer(path, index), structuralKey))
    const row = record(value)
    if (!row) return value
    const result: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(row)) {
      if (key === 'record_change_references' || (!path.split('/').includes('fields') && MACHINE.has(key))) continue
      if (OPAQUE.has(key)) { result[key] = child; continue }
      if (key === 'result' && typeof child === 'string' && !path.split('/').includes('fields') && losslessNumbers(child)) {
        try { result[key] = JSON.stringify(project(JSON.parse(child), pointer(pointer(path, key), '@json'))); continue } catch { /* Keep literal text. */ }
      }
      result[key] = project(child, pointer(path, key), key)
    }
    return result
  }
  const view = project(root, '') as Record<string, unknown>
  if (typeof marker.omitted === 'number' && marker.omitted > 0) view.record_reference_limitations = {
    omitted_bindings: marker.omitted, recovery: marker.recovery,
  }
  return JSON.stringify(view)
}
