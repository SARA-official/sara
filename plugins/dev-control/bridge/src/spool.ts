export type SpoolState = 'pending' | 'in_flight' | 'acknowledged' | 'dead_letter'

export interface SpoolRecord<T> {
  readonly id: string
  readonly idempotencyKey: string
  readonly payloadSha256: string
  readonly payload: T
  readonly state: SpoolState
  readonly attempts: number
  readonly availableAt: number
  readonly leaseId: string | null
  readonly leaseExpiresAt: number | null
  readonly fencingToken: number
  readonly failureCode: string | null
}

export interface SequencedSpoolRecord<T> extends SpoolRecord<T> {
  readonly sequence: number
  readonly createdAt: number
}

export type SpoolTransition =
  | {
      readonly type: 'claim'
      readonly now: number
      readonly leaseId: string
      readonly leaseExpiresAt: number
    }
  | {
      readonly type: 'acknowledge'
      readonly now: number
      readonly leaseId: string
      readonly fencingToken: number
    }
  | {
      readonly type: 'retry'
      readonly leaseId: string
      readonly fencingToken: number
      readonly now: number
      readonly availableAt: number
      readonly failureCode: string
    }
  | {
      readonly type: 'dead_letter'
      readonly now: number
      readonly leaseId: string
      readonly fencingToken: number
      readonly failureCode: string
    }
  | { readonly type: 'release_expired'; readonly now: number }

export class InvalidSpoolTransition extends Error {
  constructor(
    readonly state: SpoolState,
    readonly transition: SpoolTransition['type']
  ) {
    super(`Invalid spool transition: ${state} -> ${transition}`)
    this.name = 'InvalidSpoolTransition'
  }
}

const SHA256 = /^[0-9a-f]{64}$/u
const STATES = new Set<SpoolState>(['pending', 'in_flight', 'acknowledged', 'dead_letter'])
const boundedText = (value: unknown, maximum: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= maximum
const safeCounter = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export const durableSpoolRecordIsValid = <T>(record: SpoolRecord<T>): boolean => {
  if (
    !boundedText(record.id, 300) ||
    !boundedText(record.idempotencyKey, 300) ||
    typeof record.payloadSha256 !== 'string' ||
    !SHA256.test(record.payloadSha256) ||
    !STATES.has(record.state) ||
    !safeCounter(record.attempts) ||
    !safeCounter(record.availableAt) ||
    !safeCounter(record.fencingToken) ||
    !(record.failureCode === null || boundedText(record.failureCode, 200))
  )
    return false
  if (record.state === 'in_flight') {
    return boundedText(record.leaseId, 300) && safeCounter(record.leaseExpiresAt)
  }
  if (record.leaseId !== null || record.leaseExpiresAt !== null) return false
  if (record.state === 'acknowledged') return record.failureCode === null
  if (record.state === 'dead_letter') return record.failureCode !== null
  return true
}

const transitionFieldsAreValid = (transition: SpoolTransition): boolean => {
  if (!safeCounter(transition.now)) return false
  if ('leaseId' in transition && !boundedText(transition.leaseId, 300)) return false
  if ('fencingToken' in transition && !safeCounter(transition.fencingToken)) return false
  if ('leaseExpiresAt' in transition && !safeCounter(transition.leaseExpiresAt)) return false
  if ('availableAt' in transition && !safeCounter(transition.availableAt)) return false
  if ('failureCode' in transition && !boundedText(transition.failureCode, 200)) return false
  return true
}

export function transitionSpoolRecord<T>(
  record: SpoolRecord<T>,
  transition: SpoolTransition
): SpoolRecord<T> {
  if (!durableSpoolRecordIsValid(record) || !transitionFieldsAreValid(transition)) {
    throw new InvalidSpoolTransition(record.state, transition.type)
  }
  if (
    transition.type === 'claim' &&
    record.state === 'pending' &&
    transition.now >= record.availableAt &&
    transition.leaseExpiresAt > transition.now &&
    record.attempts < Number.MAX_SAFE_INTEGER &&
    record.fencingToken < Number.MAX_SAFE_INTEGER
  ) {
    return Object.freeze({
      ...record,
      state: 'in_flight',
      attempts: record.attempts + 1,
      fencingToken: record.fencingToken + 1,
      leaseId: transition.leaseId,
      leaseExpiresAt: transition.leaseExpiresAt,
    })
  }
  if (
    record.state === 'in_flight' &&
    transition.type === 'release_expired' &&
    record.leaseExpiresAt !== null &&
    transition.now >= record.leaseExpiresAt
  ) {
    return Object.freeze({
      ...record,
      state: 'pending',
      availableAt: transition.now,
      leaseId: null,
      leaseExpiresAt: null,
    })
  }
  if (
    record.state !== 'in_flight' ||
    transition.type === 'claim' ||
    transition.type === 'release_expired' ||
    transition.leaseId !== record.leaseId ||
    transition.fencingToken !== record.fencingToken ||
    record.leaseExpiresAt === null ||
    transition.now >= record.leaseExpiresAt
  ) {
    throw new InvalidSpoolTransition(record.state, transition.type)
  }
  if (transition.type === 'acknowledge') {
    return Object.freeze({
      ...record,
      state: 'acknowledged',
      leaseId: null,
      leaseExpiresAt: null,
      failureCode: null,
    })
  }
  if (transition.type === 'retry') {
    if (transition.availableAt < transition.now)
      throw new InvalidSpoolTransition(record.state, transition.type)
    return Object.freeze({
      ...record,
      state: 'pending',
      availableAt: transition.availableAt,
      leaseId: null,
      leaseExpiresAt: null,
      failureCode: transition.failureCode,
    })
  }
  return Object.freeze({
    ...record,
    state: 'dead_letter',
    leaseId: null,
    leaseExpiresAt: null,
    failureCode: transition.failureCode,
  })
}

export function classifySpoolEnqueue<T>(
  existing: SpoolRecord<T> | undefined,
  candidate: Pick<SpoolRecord<T>, 'idempotencyKey' | 'payloadSha256'>
): 'created' | 'duplicate' | 'idempotency_conflict' {
  if (!existing) return 'created'
  if (existing.idempotencyKey !== candidate.idempotencyKey) return 'created'
  return existing.payloadSha256 === candidate.payloadSha256 ? 'duplicate' : 'idempotency_conflict'
}

export interface DurableSpool<T> {
  enqueue(record: SpoolRecord<T>): Promise<'created' | 'duplicate' | 'idempotency_conflict'>
  claim(input: {
    readonly now: number
    readonly limit: number
    readonly leaseId: string
    readonly leaseExpiresAt: number
  }): Promise<readonly SequencedSpoolRecord<T>[]>
  transition(id: string, transition: SpoolTransition): Promise<SequencedSpoolRecord<T>>
  /**
   * Reads the durable outcome for an ID after reopening the store. Callers use this after an
   * indeterminate mutating operation; the original store is deliberately closed in that case.
   */
  reconcile(id: string): Promise<SequencedSpoolRecord<T> | null>
  depth(states: readonly SpoolState[]): Promise<number>
  close(): Promise<void>
}

export interface OutboundTransportPort<TPayload, TAcknowledgement> {
  send(payload: TPayload, idempotencyKey: string): Promise<TAcknowledgement>
}
