import { createHash } from 'node:crypto'
import { sql, type RawBuilder } from 'kysely'

import { redactSensitiveForPersistence } from '../services/logging/SensitiveLogRedaction'
import { databaseJson } from '../utils/textCut'

export const TOOL_BROKER_PERSISTENCE_PARTIAL_SCHEMA =
  'sara.toolbroker.persistence-partial.v1' as const
export const TOOL_BROKER_RUN_RESULT_MAX_BYTES = 64 * 1024
export const TOOL_BROKER_RUN_METADATA_MAX_BYTES = 32 * 1024
export const TOOL_BROKER_PROGRESS_EVENT_MAX_BYTES = 16 * 1024
export const INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA =
  'sara.asset.internal-tool-broker-result.v1' as const
export const INTERNAL_TOOL_BROKER_RESULT_KIND = 'tool_broker_result' as const
export const TOOL_BROKER_RESULT_RETENTION_POLICY = 'tool-broker-result-30d-v1' as const
export const TOOL_BROKER_RESULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000
export const TOOL_BROKER_RESULT_ORPHAN_GRACE_MS = 60 * 60 * 1_000

/** Canonical SQL fence that hides internal Broker backing assets from every public reader. */
export function internalToolBrokerResultExclusionPredicate(assetId: string): RawBuilder<boolean> {
  return sql<boolean>`NOT EXISTS (
    SELECT 1
    FROM public.asset_versions internal_version
    WHERE internal_version.asset_id = ${sql.ref(assetId)}
      AND internal_version.metadata ->> 'schema' = ${INTERNAL_TOOL_BROKER_RESULT_ASSET_SCHEMA}
  )`
}

export const TOOL_BROKER_RESULT_BACKING_REFERENCE_SCHEMA =
  'sara.toolbroker.result-backing-reference.v1' as const

export interface ToolBrokerResultBackingReference {
  schema: typeof TOOL_BROKER_RESULT_BACKING_REFERENCE_SCHEMA
  asset_version_id: string
  sha256: string
  size_bytes: number
  expires_at: string
  retention_policy: string
}

export interface SerializedToolBrokerPersistenceValue {
  value: unknown
  bytes: Buffer
  byte_length: number
  sha256: string
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * The one serialization used both for the JSONB budget decision and for immutable oversize
 * backing. Sensitive persistence redaction deliberately happens before the bytes are measured so
 * the backing can never become a way around the existing credential-containment boundary.
 */
export function serializeToolBrokerPersistenceValue(
  value: unknown
): SerializedToolBrokerPersistenceValue {
  const safe = redactSensitiveForPersistence(value)
  const bytes = Buffer.from(databaseJson(safe), 'utf8')
  return {
    value: safe,
    bytes,
    byte_length: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

const STABLE_REFERENCE_KEYS = new Set([
  'ref',
  'record_ref',
  'source_ref',
  'object_ref',
  'evidence_ref',
  'asset_ref',
  'document_ref',
  'message_ref',
  'thread_ref',
])

function collectStableReferences(value: unknown): string[] {
  const references: string[] = []
  const seen = new Set<string>()

  const visit = (candidate: unknown, depth: number): void => {
    if (depth > 8 || candidate === null || candidate === undefined) return
    if (Array.isArray(candidate)) {
      for (const item of candidate.slice(0, 2_000)) visit(item, depth + 1)
      return
    }
    if (typeof candidate !== 'object') return
    for (const [key, nested] of Object.entries(candidate as Record<string, unknown>)) {
      if (STABLE_REFERENCE_KEYS.has(key) && typeof nested === 'string') {
        const normalized = nested.trim().slice(0, 500)
        if (normalized && !seen.has(normalized)) {
          seen.add(normalized)
          references.push(normalized)
          if (references.length >= 256) return
        }
      }
      visit(nested, depth + 1)
      if (references.length >= 256) return
    }
  }

  visit(value, 0)
  return references
}

function boundedResumeState(record: Record<string, unknown>): Record<string, unknown> | null {
  const result = asRecord(record.result)
  const resultContinuation = asRecord(result.continuation)
  const adapterContinuation = asRecord(asRecord(result.read_adapter_meta).continuation)
  const coverage = asRecord(result.coverage)
  const cursor =
    typeof record.next_cursor === 'string'
      ? record.next_cursor
      : typeof record.cursor === 'string'
        ? record.cursor
        : typeof resultContinuation.token === 'string'
          ? resultContinuation.token
          : typeof adapterContinuation.token === 'string'
            ? adapterContinuation.token
            : null
  const hasMore =
    typeof record.has_more === 'boolean'
      ? record.has_more
      : typeof record.hasMore === 'boolean'
        ? record.hasMore
        : typeof coverage.has_more === 'boolean'
          ? coverage.has_more
          : null
  const supported =
    typeof resultContinuation.supported === 'boolean'
      ? resultContinuation.supported
      : typeof adapterContinuation.supported === 'boolean'
        ? adapterContinuation.supported
        : null
  if (!cursor && hasMore === null && supported === null) return null
  return {
    cursor,
    has_more: hasMore,
    ...(supported === null ? {} : { supported }),
  }
}

/**
 * Final persistence boundary for Tool Broker JSON. Oversized data becomes a
 * structured partial with stable references and resume state; raw provider
 * payload prefixes are never copied into the compacted envelope.
 */
export function enforceToolBrokerPersistenceBudget(input: {
  value: unknown
  maxBytes: number
  field: string
  backing?: ToolBrokerResultBackingReference
}): unknown {
  const maxBytes = Math.max(1_024, Math.floor(input.maxBytes))
  const serialized = serializeToolBrokerPersistenceValue(input.value)
  const safe = serialized.value
  const originalBytes = serialized.byte_length
  if (originalBytes <= maxBytes) return safe

  const safeRecord = asRecord(safe)
  const references = collectStableReferences(safe)
  const resume = boundedResumeState(safeRecord)
  const output: Record<string, unknown> = {
    schema: TOOL_BROKER_PERSISTENCE_PARTIAL_SCHEMA,
    status: 'partial',
    partial: true,
    field: input.field.slice(0, 160),
    truncation: {
      reason: 'max_persisted_bytes_exceeded',
      max_bytes: maxBytes,
      original_bytes: originalBytes,
      original_sha256: serialized.sha256,
      top_level_keys: Object.keys(safeRecord)
        .slice(0, 64)
        .map((key) => key.slice(0, 120)),
      omitted_raw_payload: true,
    },
    references,
    resume,
    ...(input.backing ? { backing: input.backing } : {}),
  }

  while (byteLength(output) > maxBytes && references.length > 0) references.pop()
  if (byteLength(output) <= maxBytes) return output

  const minimal = {
    schema: TOOL_BROKER_PERSISTENCE_PARTIAL_SCHEMA,
    status: 'partial',
    partial: true,
    field: input.field.slice(0, 160),
    truncation: {
      reason: 'max_persisted_bytes_exceeded',
      max_bytes: maxBytes,
      original_bytes: originalBytes,
      omitted_raw_payload: true,
    },
    resume,
    ...(input.backing ? { backing: input.backing } : {}),
  }
  if (byteLength(minimal) <= maxBytes) return minimal

  const compact = {
    schema: TOOL_BROKER_PERSISTENCE_PARTIAL_SCHEMA,
    status: 'partial',
    partial: true,
    truncation: {
      reason: 'max_persisted_bytes_exceeded',
      max_bytes: maxBytes,
      original_bytes: originalBytes,
      omitted_raw_payload: true,
    },
    resume,
    ...(input.backing ? { backing: input.backing } : {}),
  }
  if (byteLength(compact) <= maxBytes) return compact

  const withoutResume = {
    ...compact,
    truncation: {
      ...compact.truncation,
      resume_state_omitted: resume !== null,
    },
    resume: null,
  }
  if (byteLength(withoutResume) <= maxBytes) return withoutResume

  // maxBytes is clamped to at least 1 KiB, so the explicit omission envelope
  // above always fits. Keep this return for type-level exhaustiveness.
  return withoutResume
}
