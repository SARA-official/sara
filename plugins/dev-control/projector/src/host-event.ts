import { createHash } from 'node:crypto'
import { isProxy } from 'node:util/types'

import type { HostEventV1, JsonObject, JsonValue } from './types.js'

const MAX_INLINE_PAYLOAD_BYTES = 128 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u
const PROJECT_KEY = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u
const EVENT_TYPE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*\.v[1-9][0-9]*$/u
const TIMESTAMP =
  /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|(?:02)-(?:0[1-9]|1\d|2[0-8])))T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u

const REQUIRED_EVENT_KEYS = [
  'schema_version',
  'event_id',
  'event_type',
  'occurred_at',
  'producer',
  'project_key',
  'correlation_id',
  'data',
] as const
const OPTIONAL_EVENT_KEYS = ['causation_id'] as const
const PRODUCER_KEYS = ['host_id', 'producer_id', 'sequence', 'bridge_version'] as const

export class HostEventValidationError extends Error {
  constructor(
    readonly code:
      | 'HOST_EVENT_INVALID'
      | 'HOST_EVENT_SCHEMA_UNSUPPORTED'
      | 'HOST_EVENT_SEQUENCE_INVALID',
    message: string
  ) {
    super(message)
    this.name = 'HostEventValidationError'
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)

const hasExactKeys = (
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = []
): boolean => {
  const allowed = new Set([...required, ...optional])
  return (
    required.every((key) => Object.prototype.hasOwnProperty.call(value, key)) &&
    Object.keys(value).every((key) => allowed.has(key))
  )
}

const boundedString = (
  value: unknown,
  minimum: number,
  maximum: number,
  pattern?: RegExp
): value is string =>
  typeof value === 'string' &&
  value.length >= minimum &&
  value.length <= maximum &&
  (pattern === undefined || pattern.test(value))

const dataDescriptor = (
  descriptor: PropertyDescriptor | undefined
): descriptor is PropertyDescriptor & {
  value: unknown
} => descriptor !== undefined && Object.prototype.hasOwnProperty.call(descriptor, 'value')

const invalidJson = (label: string, detail: string): TypeError =>
  new TypeError(`${label} ${detail}`)

/**
 * Copies only descriptor-safe JSON. Accessors, sparse arrays, extra array properties, symbols,
 * hidden properties, exotic prototypes, cycles, and non-JSON primitives are rejected without
 * invoking user-defined property accessors. Negative zero is normalized to its JSON round-trip
 * representation so handlers observe the same value before and after serialization.
 */
export const cloneProjectorJson = (
  value: unknown,
  label = 'Projector JSON',
  ancestors = new WeakSet<object>()
): JsonValue => {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return Object.is(value, -0) ? 0 : value
  if (typeof value !== 'object' || value === undefined) {
    throw invalidJson(label, 'contains non-JSON data')
  }
  if (isProxy(value)) {
    throw invalidJson(label, 'contains an unsupported proxy')
  }
  if (ancestors.has(value)) {
    throw invalidJson(label, 'contains cyclic data')
  }
  const array = Array.isArray(value)
  const prototype = Object.getPrototypeOf(value)
  if (
    (array && prototype !== Array.prototype) ||
    (!array && prototype !== Object.prototype && prototype !== null)
  ) {
    throw invalidJson(label, 'contains an unsupported object')
  }

  const descriptors = Object.getOwnPropertyDescriptors(value) as Record<
    PropertyKey,
    PropertyDescriptor | undefined
  >
  const keys = Reflect.ownKeys(descriptors)
  ancestors.add(value)
  try {
    if (array) {
      const length = descriptors.length
      if (
        !dataDescriptor(length) ||
        length.enumerable !== false ||
        !Number.isSafeInteger(length.value) ||
        Number(length.value) < 0 ||
        keys.length !== Number(length.value) + 1
      ) {
        throw invalidJson(label, 'contains a sparse or extended array')
      }
      return Array.from({ length: Number(length.value) }, (_, index) => {
        const descriptor = descriptors[String(index)]
        if (!dataDescriptor(descriptor) || descriptor.enumerable !== true) {
          throw invalidJson(label, 'contains a sparse or unsafe array element')
        }
        return cloneProjectorJson(descriptor.value, label, ancestors)
      })
    }

    return Object.fromEntries(
      keys.map((key) => {
        const descriptor = descriptors[key]
        if (
          typeof key !== 'string' ||
          !dataDescriptor(descriptor) ||
          descriptor.enumerable !== true
        ) {
          throw invalidJson(label, 'contains an accessor, symbol, or hidden property')
        }
        return [key, cloneProjectorJson(descriptor.value, label, ancestors)]
      })
    )
  } finally {
    ancestors.delete(value)
  }
}

const compareCodeUnits = (left: string, right: string): number => {
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const difference = left.charCodeAt(index) - right.charCodeAt(index)
    if (difference !== 0) return difference
  }
  return left.length - right.length
}

/** UTF-8 byte order with an exact code-unit tie-break for ill-formed surrogate strings. */
export const compareProjectorStrings = (left: string, right: string): number => {
  if (left === right) return 0
  const byteOrder = Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
  return byteOrder !== 0 ? byteOrder : compareCodeUnits(left, right)
}

const canonicalizeValue = (value: JsonValue): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalizeValue).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([left], [right]) => compareProjectorStrings(left, right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalizeValue(child)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

export const canonicalizeProjectorJson = (value: JsonValue): string =>
  canonicalizeValue(cloneProjectorJson(value))

export const sha256ProjectorJson = (value: JsonValue): string =>
  createHash('sha256').update(canonicalizeProjectorJson(value), 'utf8').digest('hex')

export interface ValidatedHostEvent {
  readonly event: HostEventV1
  readonly canonical_envelope: string
  readonly event_hash: string
}

export function validateAndHashHostEvent(input: unknown): ValidatedHostEvent {
  let safeEnvelope: JsonValue
  try {
    safeEnvelope = cloneProjectorJson(input, 'HostEvent')
  } catch {
    throw new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent contains non-JSON data')
  }
  if (!isRecord(safeEnvelope)) {
    throw new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent must be an object')
  }
  const envelope = safeEnvelope
  if (envelope.schema_version !== 1) {
    throw new HostEventValidationError(
      'HOST_EVENT_SCHEMA_UNSUPPORTED',
      'HostEvent schema_version is unsupported'
    )
  }
  if (!hasExactKeys(envelope, REQUIRED_EVENT_KEYS, OPTIONAL_EVENT_KEYS)) {
    throw new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent keys are invalid')
  }
  if (!boundedString(envelope.event_id, 16, 200)) {
    throw new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent event_id is invalid')
  }
  if (!boundedString(envelope.event_type, 1, 200, EVENT_TYPE)) {
    throw new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent event_type is invalid')
  }
  if (
    !boundedString(envelope.occurred_at, 1, 100, TIMESTAMP) ||
    !Number.isFinite(Date.parse(envelope.occurred_at))
  ) {
    throw new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent occurred_at is invalid')
  }
  if (!isRecord(envelope.producer) || !hasExactKeys(envelope.producer, PRODUCER_KEYS)) {
    throw new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent producer is invalid')
  }
  if (!boundedString(envelope.producer.host_id, 36, 36, UUID)) {
    throw new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent host_id is invalid')
  }
  if (!boundedString(envelope.producer.producer_id, 1, 200)) {
    throw new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent producer_id is invalid')
  }
  if (!Number.isSafeInteger(envelope.producer.sequence) || Number(envelope.producer.sequence) < 1) {
    throw new HostEventValidationError(
      'HOST_EVENT_SEQUENCE_INVALID',
      'HostEvent sequence must be positive and one-based'
    )
  }
  if (!boundedString(envelope.producer.bridge_version, 1, 200, SEMVER)) {
    throw new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent bridge_version is invalid')
  }
  if (!boundedString(envelope.project_key, 1, 100, PROJECT_KEY)) {
    throw new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent project_key is invalid')
  }
  if (!boundedString(envelope.correlation_id, 1, 200)) {
    throw new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent correlation_id is invalid')
  }
  if (
    envelope.causation_id !== undefined &&
    envelope.causation_id !== null &&
    !boundedString(envelope.causation_id, 0, 200)
  ) {
    throw new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent causation_id is invalid')
  }
  if (!isRecord(envelope.data)) {
    throw new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent data must be an object')
  }

  const data = envelope.data as JsonObject
  const event: HostEventV1 = {
    schema_version: 1,
    event_id: envelope.event_id,
    event_type: envelope.event_type,
    occurred_at: envelope.occurred_at,
    producer: {
      host_id: envelope.producer.host_id,
      producer_id: envelope.producer.producer_id,
      sequence: Number(envelope.producer.sequence),
      bridge_version: envelope.producer.bridge_version,
    },
    project_key: envelope.project_key,
    correlation_id: envelope.correlation_id,
    ...(envelope.causation_id !== undefined &&
    Object.prototype.hasOwnProperty.call(envelope, 'causation_id')
      ? { causation_id: envelope.causation_id as string | null }
      : {}),
    data,
  }
  if (Buffer.byteLength(JSON.stringify(event), 'utf8') > MAX_INLINE_PAYLOAD_BYTES) {
    throw new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent exceeds its byte limit')
  }
  const canonical_envelope = canonicalizeProjectorJson(event as unknown as JsonValue)
  return {
    event,
    canonical_envelope,
    event_hash: createHash('sha256').update(canonical_envelope, 'utf8').digest('hex'),
  }
}
