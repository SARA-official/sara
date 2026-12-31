import { isProxy } from 'node:util/types'

import {
  HostEventValidationError,
  canonicalizeProjectorJson,
  cloneProjectorJson,
  compareProjectorStrings,
  sha256ProjectorJson,
  validateAndHashHostEvent,
  type ValidatedHostEvent,
} from './host-event.js'
import type {
  AcceptedReceipt,
  ConflictAxis,
  ConflictAxisEvidence,
  ConflictEnvelopeEvidence,
  ConflictReceipt,
  ConflictRecord,
  FailedProjectionDecision,
  HostEventV1,
  JsonObject,
  JsonValue,
  LedgerRecord,
  LifecycleStatus,
  PendingProjectionDecision,
  ProjectedEffect,
  ProjectedProjectionDecision,
  ProjectionDecision,
  ProjectionEngine,
  ProjectionHandler,
  ProjectorRestoreTransition,
  ProjectorState,
  ProjectorStreamState,
  ProjectorTransition,
  RestartEvidence,
  StatusChange,
  StreamCursors,
  StreamKey,
} from './types.js'

const SHA256 = /^[0-9a-f]{64}$/u
const MAX_ERROR_MESSAGE_LENGTH = 500
const PROJECTION_ERROR_FALLBACK = 'Projection handler failed'

export class ProjectorStateValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProjectorStateValidationError'
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)

const exactKeys = (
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

const copyJson = (value: unknown, label: string): JsonValue => cloneProjectorJson(value, label)

const copyJsonObject = (value: unknown, label: string): JsonObject => {
  const copied = copyJson(value, label)
  if (!isRecord(copied)) throw new TypeError(`${label} must be an object`)
  return copied as JsonObject
}

const deepFreeze = <T>(value: T, seen = new WeakSet<object>()): T => {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value)) deepFreeze(child, seen)
  return Object.freeze(value)
}

const compareStreamKey = (left: StreamKey, right: StreamKey): number =>
  compareProjectorStrings(left.host_id, right.host_id) ||
  compareProjectorStrings(left.producer_id, right.producer_id)

const sameStream = (left: StreamKey, right: StreamKey): boolean =>
  left.host_id === right.host_id && left.producer_id === right.producer_id

const streamKeyFor = (event: HostEventV1): StreamKey => ({
  host_id: event.producer.host_id,
  producer_id: event.producer.producer_id,
})

const commonDecision = (record: LedgerRecord) => ({
  sequence: record.sequence,
  event_id: record.event_id,
  event_hash: record.event_hash,
})

const computeReceivedCursors = (
  ledger: readonly LedgerRecord[],
  projectedThrough: number
): StreamCursors => {
  const received_high_watermark = ledger.length === 0 ? 0 : ledger[ledger.length - 1]!.sequence
  let received_through = 0
  for (const record of ledger) {
    if (record.sequence !== received_through + 1) break
    received_through = record.sequence
  }
  if (projectedThrough > received_through) {
    throw new ProjectorStateValidationError('projected_through exceeds received_through')
  }
  return { received_high_watermark, received_through, projected_through: projectedThrough }
}

const computeDegradationReasons = (stream: ProjectorStreamState): readonly string[] => {
  const reasons = [
    ...stream.conflicts.map(({ conflict_id }) => `conflict:${conflict_id}`),
    ...stream.projection.decisions.flatMap((decision) =>
      decision.status === 'failed'
        ? [`projection_failed:${decision.event_hash}`]
        : decision.status === 'quarantined'
          ? [`quarantined:${decision.event_hash}`]
          : []
    ),
  ]
  return reasons.sort(compareProjectorStrings)
}

const withComputedHealth = (stream: ProjectorStreamState): ProjectorStreamState => {
  const degradation_reasons = computeDegradationReasons(stream)
  return {
    ...stream,
    health: degradation_reasons.length === 0 ? 'healthy' : 'degraded',
    degradation_reasons,
  }
}

const getProjectionHandler = (
  engine: ProjectionEngine,
  eventType: string
): ProjectionHandler | undefined => {
  if (!Object.prototype.hasOwnProperty.call(engine, eventType)) return undefined
  const handler = engine[eventType]
  return handler !== null && typeof handler === 'object' && typeof handler.project === 'function'
    ? handler
    : undefined
}

const sanitizeProjectionError = (error: unknown): string => {
  let message = PROJECTION_ERROR_FALLBACK
  try {
    if (
      error !== null &&
      (typeof error === 'object' || typeof error === 'function') &&
      !isProxy(error)
    ) {
      const descriptor = Object.getOwnPropertyDescriptor(error, 'message')
      if (
        descriptor !== undefined &&
        Object.prototype.hasOwnProperty.call(descriptor, 'value') &&
        typeof descriptor.value === 'string'
      ) {
        message = descriptor.value
      }
    }
  } catch {
    return PROJECTION_ERROR_FALLBACK
  }
  try {
    return message.replace(/[\r\n\0]/gu, ' ').slice(0, MAX_ERROR_MESSAGE_LENGTH)
  } catch {
    return PROJECTION_ERROR_FALLBACK
  }
}

interface NormalizedProjectionOutcome {
  readonly model: JsonObject
  readonly effects: readonly { readonly type: string; readonly payload: JsonObject }[]
  readonly status_changes: readonly StatusChange[]
}

const normalizeProjectionOutcome = (outcome: unknown): NormalizedProjectionOutcome => {
  const safeOutcome = copyJsonObject(outcome, 'Projection outcome')
  if (!exactKeys(safeOutcome, ['model'], ['effects', 'status_changes'])) {
    throw new TypeError('Projection outcome is invalid')
  }
  const model = copyJsonObject(safeOutcome.model, 'Projection model')
  const effectsInput = safeOutcome.effects ?? []
  if (!Array.isArray(effectsInput)) throw new TypeError('Projection effects are invalid')
  const effects = effectsInput.map((effect) => {
    if (!isRecord(effect) || !exactKeys(effect, ['type', 'payload'])) {
      throw new TypeError('Projection effect is invalid')
    }
    if (typeof effect.type !== 'string' || effect.type.length < 1 || effect.type.length > 200) {
      throw new TypeError('Projection effect type is invalid')
    }
    return {
      type: effect.type,
      payload: copyJsonObject(effect.payload, 'Projection effect payload'),
    }
  })
  const changesInput = safeOutcome.status_changes ?? []
  if (!Array.isArray(changesInput)) throw new TypeError('Projection status changes are invalid')
  const seenEntities = new Set<string>()
  const status_changes = changesInput.map((change) => {
    if (!isRecord(change) || !exactKeys(change, ['entity_id', 'status', 'terminal'])) {
      throw new TypeError('Projection status change is invalid')
    }
    if (
      typeof change.entity_id !== 'string' ||
      change.entity_id.length < 1 ||
      change.entity_id.length > 200 ||
      typeof change.status !== 'string' ||
      change.status.length < 1 ||
      change.status.length > 100 ||
      typeof change.terminal !== 'boolean' ||
      seenEntities.has(change.entity_id)
    ) {
      throw new TypeError('Projection status change is invalid')
    }
    seenEntities.add(change.entity_id)
    return {
      entity_id: change.entity_id,
      status: change.status,
      terminal: change.terminal,
    }
  })
  return { model, effects, status_changes }
}

interface LifecycleApplication {
  readonly lifecycle: readonly LifecycleStatus[]
  readonly restart_evidence: readonly RestartEvidence[]
}

const applyStatusChanges = (
  current: readonly LifecycleStatus[],
  changes: readonly StatusChange[],
  restartEvent: boolean,
  record: LedgerRecord
): LifecycleApplication => {
  const statuses = new Map(current.map((status) => [status.entity_id, status]))
  const restart_evidence: RestartEvidence[] = []
  let reopenedTerminal = false

  for (const change of changes) {
    const previous = statuses.get(change.entity_id)
    const changed =
      previous === undefined ||
      previous.status !== change.status ||
      previous.terminal !== change.terminal
    if (!changed) continue

    if (restartEvent) {
      if (previous === undefined || !previous.terminal || change.terminal) {
        throw new TypeError('Restart event must explicitly reopen an existing terminal entity')
      }
      reopenedTerminal = true
      restart_evidence.push({
        entity_id: change.entity_id,
        from_status: previous.status,
        to_status: change.status,
        event_id: record.event_id,
        event_hash: record.event_hash,
        sequence: record.sequence,
      })
    } else if (previous?.terminal) {
      throw new TypeError('Terminal status cannot regress without an explicit restart event')
    }
    statuses.set(change.entity_id, change)
  }

  if (restartEvent && !reopenedTerminal) {
    throw new TypeError('Restart event did not reopen a terminal entity')
  }
  return {
    lifecycle: [...statuses.values()].sort((left, right) =>
      compareProjectorStrings(left.entity_id, right.entity_id)
    ),
    restart_evidence,
  }
}

interface ProjectionAttempt {
  readonly decision: ProjectedProjectionDecision | FailedProjectionDecision
  readonly model: JsonObject
  readonly lifecycle: readonly LifecycleStatus[]
  readonly effects: readonly ProjectedEffect[]
}

const attemptProjection = (
  stream: ProjectorStreamState,
  record: LedgerRecord,
  previousDecision: ProjectionDecision,
  handler: ProjectionHandler
): ProjectionAttempt => {
  const attempts = previousDecision.status === 'failed' ? previousDecision.attempts + 1 : 1
  const state_sha256_before = sha256ProjectorJson(stream.projection.model)
  try {
    const context = deepFreeze({
      stream: { ...stream.stream },
      model: copyJsonObject(stream.projection.model, 'Projection model'),
      lifecycle: stream.projection.lifecycle.map((status) => ({ ...status })),
      event: copyJson(record.event, 'HostEvent') as unknown as HostEventV1,
      event_hash: record.event_hash,
    })
    const outcome = normalizeProjectionOutcome(handler.project(context))
    const restart_event = handler.restart_event === true
    const lifecycle = applyStatusChanges(
      stream.projection.lifecycle,
      outcome.status_changes,
      restart_event,
      record
    )
    const effects = outcome.effects.map((effect, index): ProjectedEffect => {
      const identity = {
        event_hash: record.event_hash,
        index,
        type: effect.type,
        payload: effect.payload,
      }
      return {
        effect_id: sha256ProjectorJson(identity),
        type: effect.type,
        payload: effect.payload,
      }
    })
    return {
      decision: {
        ...commonDecision(record),
        status: 'projected',
        attempts,
        restart_event,
        state_sha256_before,
        state_sha256_after: sha256ProjectorJson(outcome.model),
        effects,
        status_changes: outcome.status_changes,
        restart_evidence: lifecycle.restart_evidence,
      },
      model: outcome.model,
      lifecycle: lifecycle.lifecycle,
      effects,
    }
  } catch (error) {
    return {
      decision: {
        ...commonDecision(record),
        status: 'failed',
        attempts,
        code: 'PROJECTION_FAILED',
        message: sanitizeProjectionError(error),
      },
      model: stream.projection.model,
      lifecycle: stream.projection.lifecycle,
      effects: [],
    }
  }
}

const replaceDecision = (
  decisions: readonly ProjectionDecision[],
  replacement: ProjectionDecision
): readonly ProjectionDecision[] =>
  decisions.map((decision) => (decision.sequence === replacement.sequence ? replacement : decision))

interface DrainResult {
  readonly stream: ProjectorStreamState
  readonly effects: readonly ProjectedEffect[]
  readonly projected_sequences: readonly number[]
}

const drainContiguousProjection = (
  initial: ProjectorStreamState,
  engine: ProjectionEngine
): DrainResult => {
  if (initial.conflicts.length > 0) {
    return { stream: withComputedHealth(initial), effects: [], projected_sequences: [] }
  }

  let stream = initial
  const effects: ProjectedEffect[] = []
  const projected_sequences: number[] = []
  while (stream.cursors.projected_through < stream.cursors.received_through) {
    const sequence = stream.cursors.projected_through + 1
    const record = stream.ledger.find((candidate) => candidate.sequence === sequence)
    const decision = stream.projection.decisions.find(
      (candidate) => candidate.sequence === sequence
    )
    if (record === undefined || decision === undefined) {
      throw new ProjectorStateValidationError('contiguous ledger decision is missing')
    }
    const handler = getProjectionHandler(engine, record.event.event_type)
    if (handler === undefined) {
      const quarantine: ProjectionDecision = {
        ...commonDecision(record),
        status: 'quarantined',
        code: 'EVENT_TYPE_UNSUPPORTED',
        event_type: record.event.event_type,
      }
      stream = withComputedHealth({
        ...stream,
        projection: {
          ...stream.projection,
          decisions: replaceDecision(stream.projection.decisions, quarantine),
        },
      })
      break
    }

    const attempt = attemptProjection(stream, record, decision, handler)
    if (attempt.decision.status === 'failed') {
      stream = withComputedHealth({
        ...stream,
        projection: {
          ...stream.projection,
          decisions: replaceDecision(stream.projection.decisions, attempt.decision),
        },
      })
      break
    }
    effects.push(...attempt.effects)
    projected_sequences.push(sequence)
    stream = withComputedHealth({
      ...stream,
      cursors: { ...stream.cursors, projected_through: sequence },
      projection: {
        model: attempt.model,
        lifecycle: attempt.lifecycle,
        decisions: replaceDecision(stream.projection.decisions, attempt.decision),
      },
    })
  }
  return { stream, effects, projected_sequences }
}

const envelopeEvidence = (validated: ValidatedHostEvent): ConflictEnvelopeEvidence => ({
  event_hash: validated.event_hash,
  canonical_envelope: validated.canonical_envelope,
  event: validated.event,
})

const ledgerEvidence = (record: LedgerRecord): ConflictEnvelopeEvidence => ({
  event_hash: record.event_hash,
  canonical_envelope: record.canonical_envelope,
  event: record.event,
})

const sortEvidencePair = (
  left: ConflictEnvelopeEvidence,
  right: ConflictEnvelopeEvidence
): readonly [ConflictEnvelopeEvidence, ConflictEnvelopeEvidence] => {
  const comparison =
    compareProjectorStrings(left.event_hash, right.event_hash) ||
    compareProjectorStrings(left.canonical_envelope, right.canonical_envelope)
  return comparison <= 0 ? [left, right] : [right, left]
}

const buildConflict = (
  ledger: readonly LedgerRecord[],
  validated: ValidatedHostEvent
): ConflictRecord | undefined => {
  const bySequence = ledger.find(({ sequence }) => sequence === validated.event.producer.sequence)
  const byEventId = ledger.find(({ event_id }) => event_id === validated.event.event_id)
  const incoming = envelopeEvidence(validated)
  const evidence: ConflictAxisEvidence[] = []
  const differentFrom = (record: LedgerRecord): boolean =>
    record.event_hash !== validated.event_hash ||
    record.canonical_envelope !== validated.canonical_envelope

  if (byEventId !== undefined && differentFrom(byEventId)) {
    evidence.push({
      axis: 'event_id',
      key: validated.event.event_id,
      envelopes: sortEvidencePair(ledgerEvidence(byEventId), incoming),
    })
  }
  if (bySequence !== undefined && differentFrom(bySequence)) {
    evidence.push({
      axis: 'sequence',
      key: String(validated.event.producer.sequence),
      envelopes: sortEvidencePair(ledgerEvidence(bySequence), incoming),
    })
  }
  if (evidence.length === 0) return undefined
  evidence.sort(
    (left, right) =>
      compareProjectorStrings(left.axis, right.axis) || compareProjectorStrings(left.key, right.key)
  )
  const conflictIdentity = {
    incoming_event_hash: validated.event_hash,
    evidence: evidence.map((item) => ({
      axis: item.axis,
      key: item.key,
      envelopes: item.envelopes.map(({ event_hash, canonical_envelope }) => ({
        event_hash,
        canonical_envelope,
      })),
    })),
  }
  const conflict_id = sha256ProjectorJson(conflictIdentity)
  const axes = evidence.map(({ axis }) => axis)
  const stored_result: ConflictReceipt = {
    kind: 'conflict',
    event_id: validated.event.event_id,
    event_hash: validated.event_hash,
    sequence: validated.event.producer.sequence,
    conflict_id,
    axes,
  }
  return {
    conflict_id,
    incoming_event_hash: validated.event_hash,
    evidence,
    stored_result,
  }
}

const emptyStream = (key: StreamKey): ProjectorStreamState => ({
  stream: key,
  health: 'healthy',
  degradation_reasons: [],
  cursors: {
    received_high_watermark: 0,
    received_through: 0,
    projected_through: 0,
  },
  ledger: [],
  conflicts: [],
  projection: { model: {}, lifecycle: [], decisions: [] },
})

export const createProjectorState = (): ProjectorState =>
  deepFreeze({ state_version: 1, streams: [] })

export function reduceHostEvent(
  state: ProjectorState,
  envelope: unknown,
  engine: ProjectionEngine
): ProjectorTransition {
  if (state.state_version !== 1 || !Array.isArray(state.streams)) {
    throw new ProjectorStateValidationError('Projector state is invalid; restore it before use')
  }
  let validated: ValidatedHostEvent
  try {
    validated = validateAndHashHostEvent(envelope)
  } catch (error) {
    const validationError =
      error instanceof HostEventValidationError
        ? error
        : new HostEventValidationError('HOST_EVENT_INVALID', 'HostEvent is invalid')
    return deepFreeze({
      state,
      result: {
        kind: 'rejected',
        code: validationError.code,
        message: validationError.message,
      },
      emitted_effects: [],
    })
  }

  const key = streamKeyFor(validated.event)
  const existingStream = state.streams.find((stream) => sameStream(stream.stream, key))
  const stream: ProjectorStreamState = existingStream ?? emptyStream(key)
  const exactDuplicate = stream.ledger.find(
    (record: LedgerRecord) =>
      record.sequence === validated.event.producer.sequence &&
      record.event_id === validated.event.event_id &&
      record.event_hash === validated.event_hash &&
      record.canonical_envelope === validated.canonical_envelope
  )
  if (exactDuplicate !== undefined) {
    return deepFreeze({ state, result: exactDuplicate.stored_result, emitted_effects: [] })
  }

  const conflict = buildConflict(stream.ledger, validated)
  if (conflict !== undefined) {
    const storedConflict = stream.conflicts.find(
      ({ conflict_id }: ConflictRecord) => conflict_id === conflict.conflict_id
    )
    if (storedConflict !== undefined) {
      return deepFreeze({ state, result: storedConflict.stored_result, emitted_effects: [] })
    }
    const conflictedStream = withComputedHealth({
      ...stream,
      conflicts: [...stream.conflicts, conflict].sort((left, right) =>
        compareProjectorStrings(left.conflict_id, right.conflict_id)
      ),
    })
    const streams = [
      ...state.streams.filter((candidate) => !sameStream(candidate.stream, key)),
      conflictedStream,
    ].sort((left, right) => compareStreamKey(left.stream, right.stream))
    return deepFreeze({
      state: { state_version: 1, streams },
      result: conflict.stored_result,
      emitted_effects: [],
    })
  }

  const stored_result: AcceptedReceipt = {
    kind: 'accepted',
    event_id: validated.event.event_id,
    event_hash: validated.event_hash,
    sequence: validated.event.producer.sequence,
  }
  const ledgerRecord: LedgerRecord = {
    sequence: validated.event.producer.sequence,
    event_id: validated.event.event_id,
    event_hash: validated.event_hash,
    canonical_envelope: validated.canonical_envelope,
    event: validated.event,
    stored_result,
  }
  const ledger = [...stream.ledger, ledgerRecord].sort(
    (left, right) => left.sequence - right.sequence
  )
  const pending: PendingProjectionDecision = {
    ...commonDecision(ledgerRecord),
    status: 'pending',
  }
  const cursors = computeReceivedCursors(ledger, stream.cursors.projected_through)
  const acceptedStream = withComputedHealth({
    ...stream,
    ledger,
    cursors,
    projection: {
      ...stream.projection,
      decisions: [...stream.projection.decisions, pending].sort(
        (left, right) => left.sequence - right.sequence
      ),
    },
  })
  const drained = drainContiguousProjection(acceptedStream, engine)
  const streams = [
    ...state.streams.filter((candidate) => !sameStream(candidate.stream, key)),
    drained.stream,
  ].sort((left, right) => compareStreamKey(left.stream, right.stream))
  return deepFreeze({
    state: { state_version: 1, streams },
    result: stored_result,
    emitted_effects: drained.effects,
  })
}

const assertInteger = (value: unknown, label: string, minimum = 0): number => {
  if (!Number.isSafeInteger(value) || Number(value) < minimum) {
    throw new ProjectorStateValidationError(`${label} is invalid`)
  }
  return Number(value)
}

const assertString = (value: unknown, label: string, minimum = 1, maximum = 500): string => {
  if (typeof value !== 'string' || value.length < minimum || value.length > maximum) {
    throw new ProjectorStateValidationError(`${label} is invalid`)
  }
  return value
}

const assertAcceptedReceipt = (
  value: unknown,
  record: Omit<LedgerRecord, 'stored_result'>
): AcceptedReceipt => {
  if (!isRecord(value) || !exactKeys(value, ['kind', 'event_id', 'event_hash', 'sequence'])) {
    throw new ProjectorStateValidationError('stored accepted result is invalid')
  }
  if (
    value.kind !== 'accepted' ||
    value.event_id !== record.event_id ||
    value.event_hash !== record.event_hash ||
    value.sequence !== record.sequence
  ) {
    throw new ProjectorStateValidationError('stored accepted result does not match its event')
  }
  return {
    kind: 'accepted',
    event_id: record.event_id,
    event_hash: record.event_hash,
    sequence: record.sequence,
  }
}

const rebuildLedger = (value: unknown, stream: StreamKey): readonly LedgerRecord[] => {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ProjectorStateValidationError('ledger is invalid')
  }
  const sequences = new Set<number>()
  const eventIds = new Set<string>()
  const ledger = value.map((item): LedgerRecord => {
    if (
      !isRecord(item) ||
      !exactKeys(item, [
        'sequence',
        'event_id',
        'event_hash',
        'canonical_envelope',
        'event',
        'stored_result',
      ])
    ) {
      throw new ProjectorStateValidationError('ledger record is invalid')
    }
    let validated: ValidatedHostEvent
    try {
      validated = validateAndHashHostEvent(item.event)
    } catch {
      throw new ProjectorStateValidationError('ledger HostEvent is invalid')
    }
    if (
      validated.event.producer.host_id !== stream.host_id ||
      validated.event.producer.producer_id !== stream.producer_id ||
      item.sequence !== validated.event.producer.sequence ||
      item.event_id !== validated.event.event_id ||
      item.event_hash !== validated.event_hash ||
      item.canonical_envelope !== validated.canonical_envelope ||
      sequences.has(validated.event.producer.sequence) ||
      eventIds.has(validated.event.event_id)
    ) {
      throw new ProjectorStateValidationError('ledger canonical identity is invalid')
    }
    sequences.add(validated.event.producer.sequence)
    eventIds.add(validated.event.event_id)
    const base = {
      sequence: validated.event.producer.sequence,
      event_id: validated.event.event_id,
      event_hash: validated.event_hash,
      canonical_envelope: validated.canonical_envelope,
      event: validated.event,
    }
    return { ...base, stored_result: assertAcceptedReceipt(item.stored_result, base) }
  })
  if (ledger.some((record, index) => index > 0 && record.sequence <= ledger[index - 1]!.sequence)) {
    throw new ProjectorStateValidationError('ledger is not sorted')
  }
  return ledger
}

const assertEvidenceEnvelope = (value: unknown, stream: StreamKey): ConflictEnvelopeEvidence => {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['event_hash', 'canonical_envelope', 'event']) ||
    typeof value.event_hash !== 'string' ||
    !SHA256.test(value.event_hash) ||
    typeof value.canonical_envelope !== 'string'
  ) {
    throw new ProjectorStateValidationError('conflict envelope evidence is invalid')
  }
  let validated: ValidatedHostEvent
  try {
    validated = validateAndHashHostEvent(value.event)
  } catch {
    throw new ProjectorStateValidationError('conflict HostEvent evidence is invalid')
  }
  if (
    validated.event.producer.host_id !== stream.host_id ||
    validated.event.producer.producer_id !== stream.producer_id ||
    validated.event_hash !== value.event_hash ||
    validated.canonical_envelope !== value.canonical_envelope
  ) {
    throw new ProjectorStateValidationError('conflict envelope evidence hash is invalid')
  }
  return envelopeEvidence(validated)
}

const rebuildConflicts = (
  value: unknown,
  stream: StreamKey,
  ledger: readonly LedgerRecord[]
): readonly ConflictRecord[] => {
  if (!Array.isArray(value)) throw new ProjectorStateValidationError('conflicts are invalid')
  const conflicts = value.map((item): ConflictRecord => {
    if (
      !isRecord(item) ||
      !exactKeys(item, ['conflict_id', 'incoming_event_hash', 'evidence', 'stored_result']) ||
      typeof item.conflict_id !== 'string' ||
      !SHA256.test(item.conflict_id) ||
      typeof item.incoming_event_hash !== 'string' ||
      !SHA256.test(item.incoming_event_hash) ||
      !Array.isArray(item.evidence) ||
      item.evidence.length < 1 ||
      item.evidence.length > 2
    ) {
      throw new ProjectorStateValidationError('conflict record is invalid')
    }
    const axes = new Set<ConflictAxis>()
    const evidence = item.evidence.map((rawEvidence): ConflictAxisEvidence => {
      if (
        !isRecord(rawEvidence) ||
        !exactKeys(rawEvidence, ['axis', 'key', 'envelopes']) ||
        (rawEvidence.axis !== 'event_id' && rawEvidence.axis !== 'sequence') ||
        typeof rawEvidence.key !== 'string' ||
        !Array.isArray(rawEvidence.envelopes) ||
        rawEvidence.envelopes.length !== 2 ||
        axes.has(rawEvidence.axis)
      ) {
        throw new ProjectorStateValidationError('conflict axis evidence is invalid')
      }
      axes.add(rawEvidence.axis)
      const first = assertEvidenceEnvelope(rawEvidence.envelopes[0], stream)
      const second = assertEvidenceEnvelope(rawEvidence.envelopes[1], stream)
      const sorted = sortEvidencePair(first, second)
      if (
        first.event_hash !== sorted[0].event_hash ||
        first.canonical_envelope !== sorted[0].canonical_envelope ||
        (first.event_hash === second.event_hash &&
          first.canonical_envelope === second.canonical_envelope)
      ) {
        throw new ProjectorStateValidationError('conflict envelopes are not distinct and sorted')
      }
      if (rawEvidence.axis === 'event_id') {
        const anchor = ledger.find(({ event_id }) => event_id === rawEvidence.key)
        if (
          first.event.event_id !== rawEvidence.key ||
          second.event.event_id !== rawEvidence.key ||
          anchor === undefined ||
          ![first, second].some(
            (envelope) =>
              envelope.event_hash === anchor.event_hash &&
              envelope.canonical_envelope === anchor.canonical_envelope
          )
        ) {
          throw new ProjectorStateValidationError('event-ID conflict evidence is invalid')
        }
      } else {
        const sequence = assertInteger(Number(rawEvidence.key), 'sequence conflict key', 1)
        const anchor = ledger.find((record) => record.sequence === sequence)
        if (
          rawEvidence.key !== String(sequence) ||
          first.event.producer.sequence !== sequence ||
          second.event.producer.sequence !== sequence ||
          anchor === undefined ||
          ![first, second].some(
            (envelope) =>
              envelope.event_hash === anchor.event_hash &&
              envelope.canonical_envelope === anchor.canonical_envelope
          )
        ) {
          throw new ProjectorStateValidationError('sequence conflict evidence is invalid')
        }
      }
      return { axis: rawEvidence.axis, key: rawEvidence.key, envelopes: sorted }
    })
    if (
      evidence.some(
        (entry, index) =>
          index > 0 &&
          (compareProjectorStrings(evidence[index - 1]!.axis, entry.axis) ||
            compareProjectorStrings(evidence[index - 1]!.key, entry.key)) >= 0
      )
    ) {
      throw new ProjectorStateValidationError('conflict axes are not uniquely sorted')
    }
    const incomingMatches = evidence.map((entry) =>
      entry.envelopes.filter(({ event_hash }) => event_hash === item.incoming_event_hash)
    )
    if (
      incomingMatches.some((matches) => matches.length !== 1) ||
      incomingMatches.some(
        ([envelope]) => envelope!.canonical_envelope !== incomingMatches[0]![0]!.canonical_envelope
      )
    ) {
      throw new ProjectorStateValidationError('conflict incoming evidence is inconsistent')
    }
    const incoming = incomingMatches[0]?.[0]
    if (incoming === undefined) {
      throw new ProjectorStateValidationError('conflict incoming evidence is missing')
    }
    const expected = buildConflict(ledger, {
      event: incoming.event,
      canonical_envelope: incoming.canonical_envelope,
      event_hash: incoming.event_hash,
    })
    if (expected === undefined) {
      throw new ProjectorStateValidationError('conflict does not differ from the canonical ledger')
    }
    if (
      !isRecord(item.stored_result) ||
      !exactKeys(item.stored_result, [
        'kind',
        'event_id',
        'event_hash',
        'sequence',
        'conflict_id',
        'axes',
      ]) ||
      !Array.isArray(item.stored_result.axes)
    ) {
      throw new ProjectorStateValidationError('stored conflict result is invalid')
    }
    const supplied = copyJson(
      {
        conflict_id: item.conflict_id,
        incoming_event_hash: item.incoming_event_hash,
        evidence,
        stored_result: item.stored_result,
      },
      'conflict record'
    )
    if (
      canonicalizeProjectorJson(supplied) !==
      canonicalizeProjectorJson(copyJson(expected, 'expected conflict record'))
    ) {
      throw new ProjectorStateValidationError(
        'conflict record does not match the conflict rederived from the canonical ledger'
      )
    }
    return expected
  })
  if (
    conflicts.some(
      (conflict, index) =>
        index > 0 &&
        compareProjectorStrings(conflicts[index - 1]!.conflict_id, conflict.conflict_id) >= 0
    )
  ) {
    throw new ProjectorStateValidationError('conflicts are not uniquely sorted')
  }
  return conflicts
}

const assertStatusChanges = (value: unknown): readonly StatusChange[] => {
  if (!Array.isArray(value)) throw new ProjectorStateValidationError('status changes are invalid')
  return normalizeProjectionOutcome({ model: {}, status_changes: value }).status_changes
}

const assertRestartEvidence = (
  value: unknown,
  record: LedgerRecord
): readonly RestartEvidence[] => {
  if (!Array.isArray(value)) throw new ProjectorStateValidationError('restart evidence is invalid')
  return value.map((item) => {
    if (
      !isRecord(item) ||
      !exactKeys(item, [
        'entity_id',
        'from_status',
        'to_status',
        'event_id',
        'event_hash',
        'sequence',
      ]) ||
      item.event_id !== record.event_id ||
      item.event_hash !== record.event_hash ||
      item.sequence !== record.sequence
    ) {
      throw new ProjectorStateValidationError('restart evidence identity is invalid')
    }
    return {
      entity_id: assertString(item.entity_id, 'restart entity ID', 1, 200),
      from_status: assertString(item.from_status, 'restart prior status', 1, 100),
      to_status: assertString(item.to_status, 'restart next status', 1, 100),
      event_id: record.event_id,
      event_hash: record.event_hash,
      sequence: record.sequence,
    }
  })
}

const assertEffects = (value: unknown, record: LedgerRecord): readonly ProjectedEffect[] => {
  if (!Array.isArray(value)) throw new ProjectorStateValidationError('effects are invalid')
  return value.map((item, index) => {
    if (
      !isRecord(item) ||
      !exactKeys(item, ['effect_id', 'type', 'payload']) ||
      typeof item.effect_id !== 'string' ||
      !SHA256.test(item.effect_id)
    ) {
      throw new ProjectorStateValidationError('effect is invalid')
    }
    const type = assertString(item.type, 'effect type', 1, 200)
    let payload: JsonObject
    try {
      payload = copyJsonObject(item.payload, 'effect payload')
    } catch {
      throw new ProjectorStateValidationError('effect payload is invalid')
    }
    const expected = sha256ProjectorJson({
      event_hash: record.event_hash,
      index,
      type,
      payload,
    })
    if (expected !== item.effect_id) throw new ProjectorStateValidationError('effect ID is invalid')
    return { effect_id: expected, type, payload }
  })
}

const rebuildProjection = (
  value: unknown,
  ledger: readonly LedgerRecord[],
  cursors: StreamCursors,
  hasDurableConflict: boolean
): ProjectorStreamState['projection'] => {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['model', 'lifecycle', 'decisions']) ||
    !Array.isArray(value.decisions) ||
    value.decisions.length !== ledger.length
  ) {
    throw new ProjectorStateValidationError('projection is invalid')
  }
  let model: JsonObject
  try {
    model = copyJsonObject(value.model, 'projection model')
  } catch {
    throw new ProjectorStateValidationError('projection model is invalid')
  }
  let lifecycle: readonly LifecycleStatus[] = []
  let previousStateHash = sha256ProjectorJson({})
  let projectedThrough = 0
  const decisions = value.decisions.map((item, index): ProjectionDecision => {
    const record = ledger[index]!
    if (!isRecord(item)) throw new ProjectorStateValidationError('projection decision is invalid')
    const commonValid =
      item.sequence === record.sequence &&
      item.event_id === record.event_id &&
      item.event_hash === record.event_hash
    if (!commonValid)
      throw new ProjectorStateValidationError('projection decision identity is invalid')
    if (item.status === 'pending') {
      if (!exactKeys(item, ['sequence', 'event_id', 'event_hash', 'status'])) {
        throw new ProjectorStateValidationError('pending projection decision is invalid')
      }
      return { ...commonDecision(record), status: 'pending' }
    }
    if (item.status === 'quarantined') {
      if (
        !exactKeys(item, ['sequence', 'event_id', 'event_hash', 'status', 'code', 'event_type']) ||
        item.code !== 'EVENT_TYPE_UNSUPPORTED' ||
        item.event_type !== record.event.event_type
      ) {
        throw new ProjectorStateValidationError('quarantined projection decision is invalid')
      }
      return {
        ...commonDecision(record),
        status: 'quarantined',
        code: 'EVENT_TYPE_UNSUPPORTED',
        event_type: record.event.event_type,
      }
    }
    if (item.status === 'failed') {
      if (
        !exactKeys(item, [
          'sequence',
          'event_id',
          'event_hash',
          'status',
          'attempts',
          'code',
          'message',
        ]) ||
        item.code !== 'PROJECTION_FAILED'
      ) {
        throw new ProjectorStateValidationError('failed projection decision is invalid')
      }
      return {
        ...commonDecision(record),
        status: 'failed',
        attempts: assertInteger(item.attempts, 'projection attempts', 1),
        code: 'PROJECTION_FAILED',
        message: assertString(item.message, 'projection error', 0, MAX_ERROR_MESSAGE_LENGTH),
      }
    }
    if (item.status === 'projected') {
      if (
        !exactKeys(item, [
          'sequence',
          'event_id',
          'event_hash',
          'status',
          'attempts',
          'restart_event',
          'state_sha256_before',
          'state_sha256_after',
          'effects',
          'status_changes',
          'restart_evidence',
        ]) ||
        typeof item.restart_event !== 'boolean' ||
        typeof item.state_sha256_before !== 'string' ||
        !SHA256.test(item.state_sha256_before) ||
        typeof item.state_sha256_after !== 'string' ||
        !SHA256.test(item.state_sha256_after) ||
        record.sequence !== projectedThrough + 1 ||
        item.state_sha256_before !== previousStateHash
      ) {
        throw new ProjectorStateValidationError('projected decision chain is invalid')
      }
      const status_changes = assertStatusChanges(item.status_changes)
      const restart_evidence = assertRestartEvidence(item.restart_evidence, record)
      const applied = applyStatusChanges(lifecycle, status_changes, item.restart_event, record)
      if (
        canonicalizeProjectorJson(copyJson(restart_evidence, 'restart evidence')) !==
        canonicalizeProjectorJson(copyJson(applied.restart_evidence, 'restart evidence'))
      ) {
        throw new ProjectorStateValidationError('restart evidence does not match status changes')
      }
      lifecycle = applied.lifecycle
      previousStateHash = item.state_sha256_after
      projectedThrough = record.sequence
      return {
        ...commonDecision(record),
        status: 'projected',
        attempts: assertInteger(item.attempts, 'projection attempts', 1),
        restart_event: item.restart_event,
        state_sha256_before: item.state_sha256_before,
        state_sha256_after: item.state_sha256_after,
        effects: assertEffects(item.effects, record),
        status_changes,
        restart_evidence,
      }
    }
    throw new ProjectorStateValidationError('projection decision status is invalid')
  })
  if (
    projectedThrough !== cursors.projected_through ||
    sha256ProjectorJson(model) !== previousStateHash
  ) {
    throw new ProjectorStateValidationError('projection cursor or model hash is invalid')
  }
  const firstUnprojectedSequence = cursors.projected_through + 1
  const firstUnprojectedIsReceived = firstUnprojectedSequence <= cursors.received_through
  const firstUnprojected = decisions.find(
    (decision) => decision.sequence === firstUnprojectedSequence
  )
  if (
    decisions.some(
      (decision) =>
        (decision.status === 'failed' || decision.status === 'quarantined') &&
        (!firstUnprojectedIsReceived || decision.sequence !== firstUnprojectedSequence)
    ) ||
    decisions.some(
      (decision) => decision.sequence > firstUnprojectedSequence && decision.status !== 'pending'
    ) ||
    (firstUnprojectedIsReceived && firstUnprojected?.status === 'pending' && !hasDurableConflict)
  ) {
    throw new ProjectorStateValidationError('projection decision topology is unreachable')
  }
  if (!Array.isArray(value.lifecycle)) {
    throw new ProjectorStateValidationError('projection lifecycle is invalid')
  }
  let storedLifecycle: JsonValue
  try {
    storedLifecycle = copyJson(value.lifecycle, 'projection lifecycle')
  } catch {
    throw new ProjectorStateValidationError('projection lifecycle is invalid')
  }
  if (
    canonicalizeProjectorJson(storedLifecycle) !==
    canonicalizeProjectorJson(copyJson(lifecycle, 'projection lifecycle'))
  ) {
    throw new ProjectorStateValidationError('projection lifecycle does not match decisions')
  }
  return { model, lifecycle, decisions }
}

const rebuildStream = (value: unknown): ProjectorStreamState => {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'stream',
      'health',
      'degradation_reasons',
      'cursors',
      'ledger',
      'conflicts',
      'projection',
    ]) ||
    !isRecord(value.stream) ||
    !exactKeys(value.stream, ['host_id', 'producer_id'])
  ) {
    throw new ProjectorStateValidationError('stream state is invalid')
  }
  const stream: StreamKey = {
    host_id: assertString(value.stream.host_id, 'stream host ID', 1, 200),
    producer_id: assertString(value.stream.producer_id, 'stream producer ID', 1, 200),
  }
  const ledger = rebuildLedger(value.ledger, stream)
  const conflicts = rebuildConflicts(value.conflicts, stream, ledger)
  if (
    !isRecord(value.cursors) ||
    !exactKeys(value.cursors, ['received_high_watermark', 'received_through', 'projected_through'])
  ) {
    throw new ProjectorStateValidationError('stream cursors are invalid')
  }
  const projectedThrough = assertInteger(value.cursors.projected_through, 'projected_through')
  const cursors = computeReceivedCursors(ledger, projectedThrough)
  if (
    value.cursors.received_high_watermark !== cursors.received_high_watermark ||
    value.cursors.received_through !== cursors.received_through
  ) {
    throw new ProjectorStateValidationError('received cursors do not match the canonical ledger')
  }
  const projection = rebuildProjection(value.projection, ledger, cursors, conflicts.length > 0)
  const candidate: ProjectorStreamState = {
    stream,
    health: 'healthy',
    degradation_reasons: [],
    cursors,
    ledger,
    conflicts,
    projection,
  }
  const rebuilt = withComputedHealth(candidate)
  if (
    value.health !== rebuilt.health ||
    !Array.isArray(value.degradation_reasons) ||
    canonicalizeProjectorJson(value.degradation_reasons as JsonValue) !==
      canonicalizeProjectorJson(rebuilt.degradation_reasons)
  ) {
    throw new ProjectorStateValidationError('stream health does not match durable decisions')
  }
  return rebuilt
}

/**
 * Reconstructs all derived indexes/cursors from serializable state, revalidates and rehashes every
 * full HostEvent and conflict envelope, then resumes only the first unprojected contiguous suffix.
 * Already projected decisions are not invoked again and their effects are never re-emitted.
 */
export function restoreProjectorState(
  serialized: unknown,
  engine: ProjectionEngine
): ProjectorRestoreTransition {
  let safeSerialized: JsonObject
  try {
    safeSerialized = copyJsonObject(serialized, 'serialized projector state')
  } catch {
    throw new ProjectorStateValidationError('serialized projector state is invalid')
  }
  if (
    !exactKeys(safeSerialized, ['state_version', 'streams']) ||
    safeSerialized.state_version !== 1 ||
    !Array.isArray(safeSerialized.streams)
  ) {
    throw new ProjectorStateValidationError('serialized projector state is invalid')
  }
  const streams = safeSerialized.streams.map(rebuildStream)
  if (
    streams.some(
      (stream, index) =>
        index > 0 && compareStreamKey(streams[index - 1]!.stream, stream.stream) >= 0
    )
  ) {
    throw new ProjectorStateValidationError('serialized streams are not uniquely sorted')
  }

  const emitted_effects: ProjectedEffect[] = []
  const resumed_sequences: { stream: StreamKey; sequence: number }[] = []
  const resumedStreams = streams.map((stream) => {
    const drained = drainContiguousProjection(stream, engine)
    emitted_effects.push(...drained.effects)
    resumed_sequences.push(
      ...drained.projected_sequences.map((sequence) => ({ stream: stream.stream, sequence }))
    )
    return drained.stream
  })
  return deepFreeze({
    state: { state_version: 1, streams: resumedStreams },
    resumed_sequences,
    emitted_effects,
  })
}
