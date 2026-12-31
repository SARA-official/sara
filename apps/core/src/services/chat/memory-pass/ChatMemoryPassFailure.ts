import type { AtomicUnitCandidateRecordFactoryErrorCode } from '../../atomic-units/AtomicUnitCandidateRecordFactory'

// Exhaustive at the factory boundary; adding a permanent factory code requires an explicit diagnostic.
const factoryCodes = {
  CANDIDATE_INVALID: true, CANDIDATE_NOT_PENDING: true, TENANT_MISMATCH: true,
  WORKSPACE_UNSUPPORTED: true, OBJECT_REF_UNRESOLVED: true, OBJECT_REF_MISMATCH: true,
  SOURCE_CONTEXT_MISSING: true, SOURCE_CONTEXT_MISMATCH: true, SOURCE_POLICY_BLOCKED: true,
  FUTURE_TIMESTAMP: true, TIMESTAMP_INVALID: true, DUPLICATE_ADDRESS: true,
  FINGERPRINT_MISMATCH: true, FINGERPRINT_CONTRACT_MISMATCH: true,
  CONDITION_PERSISTENCE_UNAVAILABLE: true, ADDITIONAL_SCOPE_PERSISTENCE_UNAVAILABLE: true,
  ENCRYPTION_BOUNDARY_REQUIRED: true, ORIGIN_FENCE_INVALID: true, JSON_INVALID: true,
} satisfies Record<AtomicUnitCandidateRecordFactoryErrorCode, true>

// Only code-owned constants enter receipts/logs. Never retain provider messages or SQL text.
const postgresCodes = new Set(['23514','42501','40001','40P01','42703','42P01','23503','23505','57014','55P03','25P02'])
const knownCodes = new Set([...postgresCodes, ...Object.keys(factoryCodes), 'TIMEOUT','PROVIDER_ERROR','SCHEMA_INVALID',
  'CHAT_NOTE_SPLIT_QUOTE_INVALID','CHAT_NOTE_SPLIT_SOURCE_INCOMPLETE','CHAT_NOTE_SPLIT_SOURCE_CONTINUATION_INVALID',
  'CHAT_NOTE_SPLIT_TOOL_LOCATOR_UNAVAILABLE','CHAT_NOTE_SPLIT_SOURCE_REF_TOO_LONG',
  'CHAT_NOTE_SPLIT_REQUIRES_S9','CHAT_NOTE_SPLIT_SCOPE_INVALID','CHAT_NOTE_SPLIT_SOURCE_UNAVAILABLE',
  'CHAT_NOTE_SPLIT_SOURCE_CHANGED','CHAT_NOTE_SPLIT_ORIGINALS_INVALID','CHAT_NOTE_SPLIT_PROPOSAL_INVALID',
  'CHAT_NOTE_SPLIT_COVERAGE_INCOMPLETE','CHAT_NOTE_SPLIT_AUTHORITY_REQUIRED','CHAT_NOTE_SPLIT_ORIGINAL_CHANGED',
  'CHAT_NOTE_SPLIT_PART_NOT_COMMITTED','CHAT_NOTE_SPLIT_CORRECTION_INCOMPLETE',
  'PROVIDER_OUTPUT_LIMIT_REQUIRED','AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING',
  'MEMORY_PASS_RECOVERY_INELIGIBLE','MEMORY_PASS_RECOVERY_NOT_FOUND','MEMORY_PASS_RECOVERY_DISABLED',
  'ATOMIC_UNIT_FINGERPRINT_INVALID_INPUT','TENANT_KEY_MISSING','TENANT_KEY_CORRUPT','TENANT_KEY_CONFLICT',
  'CHAT_ATOMIC_UNIT_ABOUT_KIND_UNSUPPORTED',
  'MEMORY_PASS_SCHEMA_INVALID','MEMORY_PASS_UNCONFIRMED','MEMORY_PASS_NO_PROPOSALS','EMBEDDING_PROVIDER_CREDENTIAL_MISSING',
  'MEMORY_PASS_PROPOSAL_APPLY_CONFLICT','MEMORY_PASS_PROPOSAL_PENDING','MEMORY_PASS_PROPOSAL_SCOPE_MISMATCH','MEMORY_PASS_PROPOSAL_SOURCE_UNAVAILABLE',
  'MEMORY_REPRESENTATION_NOT_COMPLETED','MEMORY_REPRESENTATION_NOT_READY','MEMORY_NEIGHBOR_UNIT_UNAVAILABLE',
  'ATOMIC_REPRESENTATION_OWNER_CHANGED','ATOMIC_REPRESENTATION_GENERATION_CHANGED',
  'MEMORY_NEIGHBOR_HEAD_CHANGED','MEMORY_PASS_WRITE_DISABLED','MEMORY_PASS_LEASE_INVALID',
  'MEMORY_PASS_SOURCE_FENCE_INVALID','MEMORY_PASS_THREAD_ARCHIVED','MEMORY_PASS_ACCESS_DENIED',
  'MEMORY_PASS_WIRE_UNAVAILABLE','MEMORY_PASS_WIRE_SCOPE_MISMATCH','MEMORY_PASS_WIRE_INVALID',
  'MEMORY_PASS_WIRE_TOOLS_INVALID','MEMORY_PASS_REPLY_UNAVAILABLE','MEMORY_PASS_MODEL_RESULT_MISSING',
  'MEMORY_PASS_SOURCE_ATTEMPT_UNAVAILABLE','MEMORY_PASS_MODEL_PROTOCOL_CHANGED','MEMORY_PASS_MODEL_BINDING_UNAVAILABLE',
  'MEMORY_PASS_CATALOGUE_VARIANT_REQUIRED','MEMORY_PASS_COMPILED_TOOL_REQUIRED',
  'MEMORY_PASS_DELTA_SOURCE_UNAVAILABLE','MEMORY_PASS_DELTA_SOURCE_CHANGED','MEMORY_PASS_DELTA_SOURCE_MISMATCH',
  'MEMORY_PASS_LOGICAL_SOURCE_UNAVAILABLE','MEMORY_PASS_DELTA_IMAGE_CARRIER_INVALID',
  'COMPACTION_REQUIRES_CHAT_NOTE_ONLY','ATOMIC_UNIT_FENCE_LOST','ATOMIC_UNIT_IDEMPOTENCY_CONFLICT',
  'CHAT_NOTE_MAIL_SOURCE_INVALID','CHAT_ATOMIC_UNIT_MODEL_OUTPUT_INVALID',
  'CHAT_ATOMIC_UNIT_ALREADY_SAVED_MATCH_INVALID','CHAT_ATOMIC_UNIT_SOURCE_SPAN_INVALID',
  'CHAT_ATOMIC_UNIT_SOURCE_QUOTE_MISMATCH','CHAT_ATOMIC_UNIT_SOURCE_FENCE_INVALID',
  'CHAT_ATOMIC_UNIT_CHECKPOINT_FENCE_REJECTED','CHAT_EXPLICIT_STATEMENT_SEMANTIC_MERGE_INVARIANT',
  'MEMORY_SOURCE_TARGET_CHANGED','CHAT_EXPLICIT_PREFERENCE_DUPLICATE_MERGE_INVALID',
  'CHAT_ATOMIC_UNIT_SEMANTIC_MERGE_INVARIANT','RUN_STATEMENT_SEMANTIC_MERGE_STALE',
  'CHAT_EXPLICIT_PREFERENCE_LABEL_NOT_REGISTERED','CHAT_EXPLICIT_PREFERENCE_REGISTRY_CANDIDATE_MISMATCH',
  'WORKING_NOTE_LABEL_NOT_REGISTERED','WORKING_NOTE_REGISTRY_CANDIDATE_MISMATCH',
  'CHAT_ATOMIC_UNIT_SUBJECT_UNRESOLVED','CHAT_ATOMIC_UNIT_LABEL_NOT_SCOPED',
  'CHAT_ATOMIC_UNIT_REGISTRY_CANDIDATE_MISMATCH','CHAT_ATOMIC_UNIT_CONFIDENCE_MISSING'])

// 57014 (statement timeout / query canceled) is transient host contention on the capped atomic-unit transaction; retried like a lock conflict.
export const memoryPassConflictCodes = new Set(['55P03', '40001', '40P01', '57014'])

/** Prepared-job attempts are one-based: initial pass plus at most five backed-off retries. */
export function memoryPassConflictRetryAt(code: string | null, attempt: number, now = Date.now()): Date | null | undefined {
  if (!code || !memoryPassConflictCodes.has(code)) return undefined
  const delays = [5_000, 30_000, 120_000, 300_000, 600_000]
  const delay = delays[attempt - 1]
  return delay === undefined ? null : new Date(now + delay)
}

/** Reconciliation wraps PG conflicts; its enclosing transaction owns the retry. */
export function memoryPassPostgresCode(error: unknown): string | null {
  let current = error
  for (let depth=0;depth<6 && current && typeof current==='object';depth++) {
    const record = current as { code?: unknown; cause?: unknown }
    if (typeof record.code==='string' && postgresCodes.has(record.code)) return record.code
    current = record.cause
  }
  return null
}

export function memoryPassFailureCode(error: unknown): string | null {
  const postgres = memoryPassPostgresCode(error)
  if (postgres) return postgres
  let current = error
  for (let depth=0;depth<6 && current && typeof current==='object';depth++) {
    const record = current as { name?: unknown; code?: unknown; cause?: unknown; message?: unknown }
    if (record.message === 'calling the transaction method for a Transaction is not supported')
      return 'MEMORY_PASS_NESTED_TRANSACTION'
    if (record.name === 'AtomicUnitFingerprintError' && record.code === 'INVALID_INPUT')
      return 'ATOMIC_UNIT_FINGERPRINT_INVALID_INPUT'
    if (typeof record.message === 'string' && record.message.startsWith('CHAT_ATOMIC_UNIT_ABOUT_KIND_UNSUPPORTED:'))
      return 'CHAT_ATOMIC_UNIT_ABOUT_KIND_UNSUPPORTED'
    for (const code of [record.code,record.message])
      if (typeof code==='string' && knownCodes.has(code)) return code
    current = record.cause
  }
  return null
}

/**
 * Code-owned diagnostic detail an error may carry as `failureDetail` (for example both sides of a
 * protocol comparison). Only short identifier-shaped strings survive; provider/SQL text never does.
 */
export function memoryPassFailureDetail(error: unknown): Record<string, string | string[]> | null {
  const raw = error && typeof error === 'object' ? (error as { failureDetail?: unknown }).failureDetail : undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const detail: Record<string, string | string[]> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(0, 8))
    if (key === 'fields' && Array.isArray(value) && value.every(item => typeof item === 'string' && /^[A-Za-z0-9._:/@+\-]{1,120}$/.test(item))) detail[key] = value
    else if (/^[a-z][a-z0-9_]{0,48}$/.test(key) && typeof value === 'string' && /^[A-Za-z0-9._:/@+-]{1,120}$/.test(value)) detail[key] = value
  return Object.keys(detail).length ? detail : null
}

/** Keep only source-relative identifiers or numeric offsets from the compiled application. */
export function memoryPassFailureLocations(error: unknown): string[] {
  if (!(error instanceof Error)) return []
  const frames = (error.stack ?? '').split('\n').filter(line => /^\s+at /.test(line))
  const locations: string[] = []
  for (const frame of frames) {
    const match = /\/apps\/core\/(?:src\/([A-Za-z0-9_./-]+\.ts:\d+:\d+)|dist\/((?:workers\/cli|index)\.js:\d+:\d+))\)?$/u.exec(frame)
    if (match) locations.push(match[1] ?? match[2]!)
    if (locations.length === 3) break
  }
  return locations
}
