import { createHash, timingSafeEqual } from 'node:crypto'

// Dependency-free adapter for @sara/plugin-contracts host protocol v1. Keep all derived schema
// behavior in this file; the frozen parity fixture guards canonical bytes until this host is a
// workspace package that can consume the public runtime entrypoint directly.

export const MAX_INLINE_PAYLOAD_BYTES = 128 * 1024
export const MAX_HOST_EVENT_BATCH_BYTES = 1024 * 1024
export type ContractRecord = Record<string, unknown>
type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const SHA256 = /^[0-9a-f]{64}$/u
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u
const PROJECT = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u
const EVENT_TYPE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*\.v[1-9][0-9]*$/u
const SIGNATURE = /^[A-Za-z0-9+/]{85}[AQgw]==$/u
// Byte-for-byte behavioral derivation of z.string().datetime({ offset: true }) in the frozen
// @sara/plugin-contracts runtime: calendar-valid date, optional seconds/fraction, and Z or a
// colon-delimited offset bounded to 23:59.
const TIMESTAMP =
  /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u
const PATHS: Readonly<Record<string, string>> = Object.freeze({
  heartbeat: '/bridge/v1/heartbeat',
  event_batch: '/bridge/v1/events',
  command_result: '/bridge/v1/commands/result',
  reconciliation_request: '/bridge/v1/reconcile',
})

export const isRecord = (value: unknown): value is ContractRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
export const exact = (
  value: ContractRecord,
  required: readonly string[],
  optional: readonly string[] = []
): boolean => {
  const allowed = new Set([...required, ...optional])
  return (
    required.every((key) => Object.prototype.hasOwnProperty.call(value, key)) &&
    Object.keys(value).every((key) => allowed.has(key))
  )
}
const string = (value: unknown, min: number, max: number, pattern?: RegExp): value is string =>
  typeof value === 'string' &&
  value.length >= min &&
  value.length <= max &&
  (!pattern || pattern.test(value))
const integer = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number =>
  Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max
const timestamp = (value: unknown): value is string => {
  return typeof value === 'string' && TIMESTAMP.test(value)
}
const semver = (value: unknown): value is string => typeof value === 'string' && SEMVER.test(value)
const canonicalBase64 = (value: unknown, bytes: number, pattern: RegExp): value is string => {
  if (typeof value !== 'string' || !pattern.test(value)) return false
  const decoded = Buffer.from(value, 'base64')
  return decoded.length === bytes && decoded.toString('base64') === value
}

const toJson = (value: unknown, ancestors = new WeakSet<object>()): Json => {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'object' || value === undefined) throw new TypeError('INVALID_JSON')
  if (ancestors.has(value)) throw new TypeError('CYCLIC_JSON')
  ancestors.add(value)
  try {
    if (Array.isArray(value)) return value.map((item) => toJson(item, ancestors))
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, toJson(child, ancestors)])
    )
  } finally {
    ancestors.delete(value)
  }
}
const canonicalValue = (value: Json): Json =>
  Array.isArray(value)
    ? value.map(canonicalValue)
    : value !== null && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b, 'en'))
            .map(([key, child]) => [key, canonicalValue(child)])
        )
      : value
export const canonicalizeBridgeJson = (value: unknown): string =>
  JSON.stringify(canonicalValue(toJson(value)))
export const sha256CanonicalBridgeJson = (value: unknown): string =>
  createHash('sha256').update(canonicalizeBridgeJson(value), 'utf8').digest('hex')
export const serializedBytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(toJson(value)), 'utf8')
export const hashesEqual = (left: string, right: string): boolean =>
  SHA256.test(left) &&
  SHA256.test(right) &&
  timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'))

const authValid = (auth: unknown, path: string): auth is ContractRecord =>
  isRecord(auth) &&
  exact(auth, [
    'protocol_version',
    'host_id',
    'method',
    'path',
    'timestamp_unix_ms',
    'nonce',
    'body_sha256',
    'signature_algorithm',
    'key_id',
    'signature',
  ]) &&
  auth.protocol_version === 1 &&
  string(auth.host_id, 36, 36, UUID) &&
  auth.method === 'POST' &&
  auth.path === path &&
  integer(auth.timestamp_unix_ms, 0) &&
  string(auth.nonce, 16, 300) &&
  string(auth.body_sha256, 64, 64, SHA256) &&
  auth.signature_algorithm === 'ed25519' &&
  string(auth.key_id, 1, 200) &&
  canonicalBase64(auth.signature, 64, SIGNATURE)
const jsonRecord = (value: unknown): value is ContractRecord => {
  try {
    return isRecord(toJson(value))
  } catch {
    return false
  }
}
const eventValid = (event: unknown): event is ContractRecord => {
  if (
    !isRecord(event) ||
    !exact(
      event,
      [
        'schema_version',
        'event_id',
        'event_type',
        'occurred_at',
        'producer',
        'project_key',
        'correlation_id',
        'data',
      ],
      ['causation_id']
    ) ||
    event.schema_version !== 1 ||
    !string(event.event_id, 16, 200) ||
    !string(event.event_type, 1, 200, EVENT_TYPE) ||
    !timestamp(event.occurred_at) ||
    !string(event.project_key, 1, 100, PROJECT) ||
    !string(event.correlation_id, 1, 200) ||
    !(
      event.causation_id === undefined ||
      event.causation_id === null ||
      string(event.causation_id, 0, 200)
    ) ||
    !jsonRecord(event.data) ||
    !isRecord(event.producer) ||
    !exact(event.producer, ['host_id', 'producer_id', 'sequence', 'bridge_version']) ||
    !string(event.producer.host_id, 36, 36, UUID) ||
    !string(event.producer.producer_id, 1, 200) ||
    !integer(event.producer.sequence, 1) ||
    !semver(event.producer.bridge_version)
  )
    return false
  return serializedBytes(event) <= MAX_INLINE_PAYLOAD_BYTES
}

export function validateAuthenticatedHostMessage(message: unknown): message is ContractRecord {
  if (
    !isRecord(message) ||
    typeof message.message_type !== 'string' ||
    !authValid(message.auth, PATHS[message.message_type] ?? '')
  )
    return false
  const auth = message.auth
  if (message.host_id !== auth.host_id) return false
  if (message.message_type === 'heartbeat') {
    if (
      !exact(message, [
        'message_type',
        'auth',
        'host_id',
        'sent_at',
        'status',
        'bridge_version',
        'build_sha256',
        'uptime_seconds',
        'active_projects',
        'active_sessions',
        'spool_depth',
        'last_inventory_at',
        'clock_offset_ms',
        'error_summary',
      ])
    )
      return false
    if (
      !timestamp(message.sent_at) ||
      !['ready', 'busy', 'degraded'].includes(String(message.status)) ||
      !semver(message.bridge_version) ||
      !string(message.build_sha256, 64, 64, SHA256) ||
      !integer(message.uptime_seconds, 0) ||
      !integer(message.active_projects, 0, 10_000) ||
      !integer(message.active_sessions, 0, 100_000) ||
      !integer(message.spool_depth, 0, 1_000_000) ||
      !(message.last_inventory_at === null || timestamp(message.last_inventory_at)) ||
      !integer(message.clock_offset_ms, -300_000, 300_000) ||
      !(message.error_summary === null || string(message.error_summary, 0, 1000))
    )
      return false
    return (
      Math.abs(Date.parse(message.sent_at) - Number(auth.timestamp_unix_ms)) <= 60_000 &&
      (message.last_inventory_at === null ||
        Date.parse(message.last_inventory_at) <= Date.parse(message.sent_at))
    )
  }
  if (message.message_type === 'event_batch') {
    if (
      !exact(message, ['message_type', 'batch_id', 'auth', 'host_id', 'sent_at', 'events']) ||
      !string(message.batch_id, 36, 36, UUID) ||
      !timestamp(message.sent_at) ||
      !Array.isArray(message.events) ||
      message.events.length < 1 ||
      message.events.length > 100 ||
      !message.events.every(eventValid)
    )
      return false
    const events = message.events as ContractRecord[]
    const ids = events.map((event) => event.event_id)
    const sequences = events.map((event) => (event.producer as ContractRecord).sequence as number)
    return (
      events.every((event) => (event.producer as ContractRecord).host_id === auth.host_id) &&
      new Set(ids).size === ids.length &&
      new Set(sequences).size === sequences.length &&
      sequences.every((sequence, index) => index === 0 || sequence > sequences[index - 1]!) &&
      serializedBytes(message) <= MAX_HOST_EVENT_BATCH_BYTES
    )
  }
  if (message.message_type === 'reconciliation_request') {
    if (
      !exact(message, [
        'message_type',
        'auth',
        'reconciliation_id',
        'host_id',
        'requested_at',
        'last_acknowledged_sequence',
        'next_local_sequence',
        'pending_event_ids',
        'last_completed_command_id',
      ]) ||
      !string(message.reconciliation_id, 36, 36, UUID) ||
      !timestamp(message.requested_at) ||
      !integer(message.last_acknowledged_sequence, 0) ||
      !integer(message.next_local_sequence, 1) ||
      Number(message.next_local_sequence) <= Number(message.last_acknowledged_sequence) ||
      !Array.isArray(message.pending_event_ids) ||
      message.pending_event_ids.length > 1000 ||
      !message.pending_event_ids.every((id) => string(id, 16, 200)) ||
      new Set(message.pending_event_ids).size !== message.pending_event_ids.length ||
      !(
        message.last_completed_command_id === null ||
        string(message.last_completed_command_id, 36, 36, UUID)
      )
    )
      return false
    return true
  }
  if (message.message_type === 'command_result') {
    const base = [
      'message_type',
      'auth',
      'host_id',
      'command_id',
      'command_payload_sha256',
      'idempotency_key',
      'received_at',
      'updated_at',
    ]
    if (
      !string(message.command_id, 36, 36, UUID) ||
      !string(message.command_payload_sha256, 64, 64, SHA256) ||
      !string(message.idempotency_key, 1, 300) ||
      !timestamp(message.received_at) ||
      !timestamp(message.updated_at) ||
      Date.parse(message.received_at) > Date.parse(message.updated_at)
    )
      return false
    if (message.status === 'accepted' || message.status === 'running')
      return (
        exact(message, [...base, 'status', 'progress']) &&
        (message.progress === null ||
          (typeof message.progress === 'number' &&
            Number.isFinite(message.progress) &&
            message.progress >= 0 &&
            message.progress <= 1))
      )
    if (message.status === 'succeeded')
      return (
        exact(message, [...base, 'status', 'result', 'result_sha256', 'completed_at']) &&
        jsonRecord(message.result) &&
        string(message.result_sha256, 64, 64, SHA256) &&
        hashesEqual(sha256CanonicalBridgeJson(message.result), message.result_sha256) &&
        timestamp(message.completed_at) &&
        Date.parse(message.updated_at) <= Date.parse(message.completed_at)
      )
    if (['failed', 'rejected', 'expired'].includes(String(message.status)))
      return (
        exact(message, [...base, 'status', 'error', 'completed_at']) &&
        isRecord(message.error) &&
        exact(message.error, ['code', 'message', 'retryable']) &&
        string(message.error.code, 1, 200) &&
        string(message.error.message, 1, 1000) &&
        typeof message.error.retryable === 'boolean' &&
        timestamp(message.completed_at) &&
        Date.parse(message.updated_at) <= Date.parse(message.completed_at)
      )
  }
  return false
}

export const buildHostSigningPayload = (auth: ContractRecord): string =>
  [
    'DEVCTRL1',
    auth.method,
    auth.path,
    String(auth.timestamp_unix_ms),
    auth.nonce,
    auth.body_sha256,
    auth.host_id,
  ].join('\n')
export const getCommandSignedBody = (command: ContractRecord): ContractRecord => {
  const signed = { ...command }
  delete signed.signature
  delete signed.signed_body_sha256
  return signed
}

const boundedString = (value: unknown, min: number, max: number, pattern?: RegExp) =>
  string(value, min, max, pattern)
export function validateCommandEnvelope(message: unknown): message is ContractRecord {
  if (
    !isRecord(message) ||
    !isRecord(message.payload) ||
    !exact(message, [
      'message_type',
      'schema_version',
      'command_id',
      'issued_at',
      'expires_at',
      'host_id',
      'project_key',
      'authority',
      'idempotency_key',
      'payload_sha256',
      'signed_body_sha256',
      'signature_algorithm',
      'key_id',
      'signature',
      'command_type',
      'session_key',
      'payload',
    ])
  )
    return false
  if (
    message.message_type !== 'command' ||
    message.schema_version !== 1 ||
    !string(message.command_id, 36, 36, UUID) ||
    !timestamp(message.issued_at) ||
    !timestamp(message.expires_at) ||
    !string(message.host_id, 36, 36, UUID) ||
    !string(message.project_key, 1, 100, PROJECT) ||
    !['operator', 'decider', 'admin', 'system'].includes(String(message.authority)) ||
    !string(message.idempotency_key, 1, 300) ||
    !string(message.payload_sha256, 64, 64, SHA256) ||
    !string(message.signed_body_sha256, 64, 64, SHA256) ||
    message.signature_algorithm !== 'ed25519' ||
    !string(message.key_id, 1, 200) ||
    !canonicalBase64(message.signature, 64, SIGNATURE)
  )
    return false
  const issued = Date.parse(message.issued_at),
    expires = Date.parse(message.expires_at)
  if (
    issued >= expires ||
    expires - issued > 300_000 ||
    serializedBytes(message.payload) > MAX_INLINE_PAYLOAD_BYTES
  )
    return false
  const p = message.payload,
    t = message.command_type
  const session =
    t === 'handoff.request' ||
    (typeof t === 'string' && t.startsWith('session.') && t !== 'session.start')
  if (session ? !boundedString(message.session_key, 1, 300) : message.session_key !== null)
    return false
  if (t === 'adapter.probe')
    return exact(p, ['engine']) && ['claude_code', 'codex', 'custom'].includes(String(p.engine))
  if (t === 'inventory.refresh')
    return (
      exact(p, p.scope === 'project' ? ['scope', 'project_key'] : ['scope']) &&
      ['all', 'project', 'workspace'].includes(String(p.scope)) &&
      (p.scope !== 'project' || boundedString(p.project_key, 1, 100, PROJECT))
    )
  if (t === 'session.start')
    return (
      exact(p, [
        'engine',
        'workspace_key',
        'worktree_key',
        'objective',
        'mode',
        'profile_key',
        'claims',
      ]) &&
      ['claude_code', 'codex'].includes(String(p.engine)) &&
      boundedString(p.workspace_key, 1, 200) &&
      boundedString(p.worktree_key, 1, 200) &&
      boundedString(p.objective, 1, 20_000) &&
      ['headless', 'interactive'].includes(String(p.mode)) &&
      boundedString(p.profile_key, 1, 200, /^[a-z][a-z0-9_-]*$/u) &&
      Array.isArray(p.claims) &&
      p.claims.length <= 100 &&
      p.claims.every((claim) => boundedString(claim, 1, 300))
    )
  if (t === 'session.message')
    return (
      exact(p, ['message_type', 'body', 'structured_payload', 'requires_ack']) &&
      ['instruction', 'decision', 'clarification', 'status_request', 'handoff_request'].includes(
        String(p.message_type)
      ) &&
      boundedString(p.body, 1, 100_000) &&
      jsonRecord(p.structured_payload) &&
      typeof p.requires_ack === 'boolean'
    )
  if (['session.pause', 'session.resume', 'session.stop'].includes(String(t)))
    return (
      exact(p, ['reason', 'grace_ms']) &&
      boundedString(p.reason, 1, 500) &&
      integer(p.grace_ms, 0, 30_000)
    )
  if (t === 'session.snapshot') return exact(p, ['reason']) && boundedString(p.reason, 1, 500)
  if (t === 'artifact.collect')
    return (
      exact(p, ['artifact_type', 'canonical_root', 'limits', 'redaction_profile']) &&
      ['handoff', 'test_report', 'diff_stat', 'log_excerpt'].includes(String(p.artifact_type)) &&
      ['project_workspace', 'project_worktree', 'bridge_runtime'].includes(
        String(p.canonical_root)
      ) &&
      p.redaction_profile === 'default' &&
      isRecord(p.limits) &&
      exact(p.limits, ['max_bytes']) &&
      integer(p.limits.max_bytes, 1, 262_144)
    )
  if (t === 'handoff.request')
    return (
      exact(p, ['format', 'max_bytes']) &&
      ['markdown', 'json'].includes(String(p.format)) &&
      integer(p.max_bytes, 1, 262_144)
    )
  return false
}
