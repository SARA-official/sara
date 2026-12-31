import { describe, expect, it } from 'vitest'

import {
  ProjectorStateValidationError,
  compareProjectorStrings,
  createProjectorState,
  reduceHostEvent,
  restoreProjectorState,
  sha256ProjectorJson,
  validateAndHashHostEvent,
  type HostEventV1,
  type JsonObject,
  type ProjectionEngine,
  type ProjectorState,
} from '../src/index.js'

const HOST_ID = '00000000-0000-4000-8000-000000000001'
const PRODUCER_ID = 'codex:test-producer'

const event = (
  sequence: number,
  overrides: Omit<Partial<HostEventV1>, 'producer'> & {
    producer?: Partial<HostEventV1['producer']>
  } = {}
): HostEventV1 => {
  const { producer: producerOverride, ...eventOverrides } = overrides
  return {
    schema_version: 1,
    event_id: `event_${String(sequence).padStart(12, '0')}`,
    event_type: 'counter.incremented.v1',
    occurred_at: `2026-08-15T08:00:${String(sequence % 60).padStart(2, '0')}Z`,
    project_key: 'sara',
    correlation_id: `correlation-${sequence}`,
    data: { amount: sequence },
    ...eventOverrides,
    producer: {
      host_id: producerOverride?.host_id ?? HOST_ID,
      producer_id: producerOverride?.producer_id ?? PRODUCER_ID,
      sequence: producerOverride?.sequence ?? sequence,
      bridge_version: producerOverride?.bridge_version ?? '1.0.0',
    },
  }
}

const counterHandler = {
  project: ({ model, event: hostEvent }: Parameters<ProjectionEngine[string]['project']>[0]) => {
    const previous = typeof model.count === 'number' ? model.count : 0
    const amount = typeof hostEvent.data.amount === 'number' ? hostEvent.data.amount : 0
    return {
      model: { count: previous + amount },
      effects: [{ type: 'counter.updated', payload: { amount } }],
    }
  },
}

const COUNTER_ENGINE: ProjectionEngine = {
  'counter.incremented.v1': counterHandler,
}

const stream = (state: ProjectorState) => {
  expect(state.streams).toHaveLength(1)
  return state.streams[0]!
}

interface MutableConflictEvidence {
  axis: string
  key: string
  envelopes: {
    event_hash: string
    canonical_envelope: string
    event: HostEventV1
  }[]
}

interface MutableConflictRecord {
  conflict_id: string
  incoming_event_hash: string
  evidence: MutableConflictEvidence[]
  stored_result: {
    kind: string
    event_id: string
    event_hash: string
    sequence: number
    conflict_id: string
    axes: string[]
  }
}

interface MutableProjectorSerialization {
  streams: {
    conflicts: MutableConflictRecord[]
    degradation_reasons: string[]
  }[]
}

describe('DEV-504 immutable ledger/projector reducer', () => {
  it('reserves zero as the empty cursor sentinel and rejects zero-based events', () => {
    const initial = createProjectorState()
    const rejected = reduceHostEvent(initial, event(0), COUNTER_ENGINE)

    expect(rejected.result).toMatchObject({
      kind: 'rejected',
      code: 'HOST_EVENT_SEQUENCE_INVALID',
    })
    expect(rejected.state).toBe(initial)
    expect(rejected.state.streams).toEqual([])

    const gap = reduceHostEvent(initial, event(2), COUNTER_ENGINE)
    expect(stream(gap.state).cursors).toEqual({
      received_high_watermark: 2,
      received_through: 0,
      projected_through: 0,
    })
  })

  it('canonicalizes the full envelope and returns the stored result for an exact duplicate', () => {
    const original = event(1, { data: { z: 2, a: 1 } })
    const reordered = event(1, { data: { a: 1, z: 2 } })
    expect(validateAndHashHostEvent(original).event_hash).toBe(
      validateAndHashHostEvent(reordered).event_hash
    )

    const accepted = reduceHostEvent(createProjectorState(), original, COUNTER_ENGINE)
    const duplicate = reduceHostEvent(accepted.state, reordered, COUNTER_ENGINE)

    expect(duplicate.state).toBe(accepted.state)
    expect(duplicate.result).toBe(accepted.result)
    expect(duplicate.emitted_effects).toEqual([])
    expect(stream(duplicate.state).ledger).toHaveLength(1)
    expect(accepted.emitted_effects).toHaveLength(1)
  })

  it('uses an exact total UTF-8 order for Unicode keys and stream identities', () => {
    const composed = 'é'
    const decomposed = 'e\u0301'
    expect(compareProjectorStrings(composed, decomposed)).not.toBe(0)
    expect(Math.sign(compareProjectorStrings(composed, decomposed))).toBe(
      -Math.sign(compareProjectorStrings(decomposed, composed))
    )
    expect(compareProjectorStrings('\ud800', '\ud801')).not.toBe(0)

    const forward = Object.fromEntries([
      [composed, 1],
      [decomposed, 2],
    ])
    const reverse = Object.fromEntries([
      [decomposed, 2],
      [composed, 1],
    ])
    const firstEnvelope = event(1, { data: forward })
    const reorderedEnvelope = event(1, { data: reverse })
    expect(validateAndHashHostEvent(firstEnvelope).event_hash).toBe(
      validateAndHashHostEvent(reorderedEnvelope).event_hash
    )
    const accepted = reduceHostEvent(createProjectorState(), firstEnvelope, COUNTER_ENGINE)
    const duplicate = reduceHostEvent(accepted.state, reorderedEnvelope, COUNTER_ENGINE)
    expect(duplicate.result).toBe(accepted.result)
    expect(duplicate.state).toBe(accepted.state)

    const firstStream = reduceHostEvent(
      createProjectorState(),
      event(1, { producer: { producer_id: composed } }),
      COUNTER_ENGINE
    )
    const secondStream = reduceHostEvent(
      firstStream.state,
      event(1, { producer: { producer_id: decomposed } }),
      COUNTER_ENGINE
    )
    expect(secondStream.state.streams).toHaveLength(2)
    const restored = restoreProjectorState(
      JSON.parse(JSON.stringify(secondStream.state)),
      COUNTER_ENGINE
    )
    expect(restored.state).toEqual(secondStream.state)
    expect(restored.emitted_effects).toEqual([])
  })

  it('rejects descriptor-unsafe JSON without invoking accessors or changing round-trip values', () => {
    let accessorReads = 0
    let proxyTraps = 0
    const accessorData: Record<string, unknown> = {}
    Object.defineProperty(accessorData, 'amount', {
      enumerable: true,
      get() {
        accessorReads += 1
        return 1
      },
    })
    const hiddenData = { amount: 1 }
    Object.defineProperty(hiddenData, 'hidden', { enumerable: false, value: true })
    const inheritedData = Object.assign(Object.create({ inherited: true }), { amount: 1 }) as object
    const extendedArray = [1] as number[] & { extra?: number }
    extendedArray.extra = 2
    const proxyData = new Proxy(
      { amount: 1 },
      {
        getPrototypeOf() {
          proxyTraps += 1
          return Object.prototype
        },
        ownKeys() {
          proxyTraps += 1
          return ['amount']
        },
      }
    )

    const invalidData = [
      { items: new Array(1) },
      accessorData,
      hiddenData,
      inheritedData,
      { items: extendedArray },
      proxyData,
    ]
    for (const data of invalidData) {
      const rejected = reduceHostEvent(
        createProjectorState(),
        event(1, { data: data as JsonObject }),
        COUNTER_ENGINE
      )
      expect(rejected.result).toMatchObject({ kind: 'rejected', code: 'HOST_EVENT_INVALID' })
      expect(rejected.state.streams).toEqual([])
    }
    expect(accessorReads).toBe(0)
    expect(proxyTraps).toBe(0)

    const normalized = validateAndHashHostEvent(event(1, { data: { negative_zero: -0 } }))
    expect(Object.is(normalized.event.data.negative_zero, -0)).toBe(false)
    expect(normalized.event).toEqual(JSON.parse(JSON.stringify(normalized.event)))

    let outcomeAccessorReads = 0
    const unsafeOutcomeEngine: ProjectionEngine = {
      'counter.incremented.v1': {
        project() {
          const unsafeOutcome: Record<string, unknown> = {}
          Object.defineProperty(unsafeOutcome, 'model', {
            enumerable: true,
            get() {
              outcomeAccessorReads += 1
              return { count: 1 }
            },
          })
          return unsafeOutcome as { model: JsonObject }
        },
      },
    }
    const failed = reduceHostEvent(createProjectorState(), event(1), unsafeOutcomeEngine)
    expect(outcomeAccessorReads).toBe(0)
    expect(stream(failed.state).projection.model).toEqual({})
    expect(stream(failed.state).projection.decisions[0]).toMatchObject({ status: 'failed' })
    expect(failed.emitted_effects).toEqual([])
  })

  it('contains hostile thrown errors without invoking descriptors or escaping atomic failure', () => {
    const failureFor = (thrown: unknown) => {
      const engine: ProjectionEngine = {
        'counter.incremented.v1': {
          project() {
            throw thrown
          },
        },
      }
      return reduceHostEvent(createProjectorState(), event(1), engine)
    }
    const expectContainedFailure = (transition: ReturnType<typeof failureFor>) => {
      expect(transition.result).toMatchObject({ kind: 'accepted' })
      expect(stream(transition.state).ledger).toHaveLength(1)
      expect(stream(transition.state).cursors.projected_through).toBe(0)
      expect(stream(transition.state).projection.decisions[0]).toMatchObject({
        status: 'failed',
        attempts: 1,
        message: 'Projection handler failed',
      })
      expect(transition.emitted_effects).toEqual([])
    }

    let accessorReads = 0
    const accessorError = new Error()
    Object.defineProperty(accessorError, 'message', {
      get() {
        accessorReads += 1
        throw new Error('message accessor must not escape')
      },
    })
    expectContainedFailure(failureFor(accessorError))
    expect(accessorReads).toBe(0)

    const nonStringError = new Error()
    Object.defineProperty(nonStringError, 'message', { value: { secret: true } })
    expectContainedFailure(failureFor(nonStringError))

    let proxyTraps = 0
    const proxyError = new Proxy(new Error('proxy secret'), {
      getOwnPropertyDescriptor() {
        proxyTraps += 1
        throw new Error('proxy descriptor trap must not run')
      },
      getPrototypeOf() {
        proxyTraps += 1
        throw new Error('proxy prototype trap must not run')
      },
    })
    expectContainedFailure(failureFor(proxyError))
    expect(proxyTraps).toBe(0)

    const descriptorMethod = Reflect.getOwnPropertyDescriptor(Object, 'getOwnPropertyDescriptor')!
    let descriptorFailures = 0
    let reflectedFailure: ReturnType<typeof failureFor> | undefined
    try {
      Reflect.defineProperty(Object, 'getOwnPropertyDescriptor', {
        ...descriptorMethod,
        value() {
          descriptorFailures += 1
          throw new Error('injected reflection failure')
        },
      })
      reflectedFailure = failureFor(new Error('must use fallback'))
    } finally {
      Reflect.defineProperty(Object, 'getOwnPropertyDescriptor', descriptorMethod)
    }
    expect(descriptorFailures).toBe(1)
    expectContainedFailure(reflectedFailure!)

    const redacted = failureFor(new Error(`line one\r\nline two\0${'x'.repeat(600)}`))
    const redactedDecision = stream(redacted.state).projection.decisions[0]!
    expect(redactedDecision).toMatchObject({ status: 'failed' })
    if (redactedDecision.status !== 'failed') throw new Error('expected failed projection')
    expect(redactedDecision.message).toHaveLength(500)
    expect(redactedDecision.message).not.toMatch(/[\r\n\0]/u)
  })

  it('records durable sorted evidence for sequence and event-ID conflicts', () => {
    const accepted = reduceHostEvent(createProjectorState(), event(1), COUNTER_ENGINE)
    const originalLedger = stream(accepted.state).ledger

    const sequenceConflictEvent = event(1, {
      event_id: 'event_sequence_conflict_0001',
      occurred_at: '2026-08-15T09:00:00Z',
      data: { amount: 99 },
    })
    const sequenceConflict = reduceHostEvent(accepted.state, sequenceConflictEvent, COUNTER_ENGINE)
    expect(sequenceConflict.result).toMatchObject({ kind: 'conflict', axes: ['sequence'] })
    expect(stream(sequenceConflict.state).health).toBe('degraded')
    expect(stream(sequenceConflict.state).ledger).toBe(originalLedger)

    const eventIdConflictEvent = event(2, {
      event_id: event(1).event_id,
      occurred_at: '2026-08-15T09:00:01Z',
      data: { amount: 101 },
    })
    const eventIdConflict = reduceHostEvent(
      sequenceConflict.state,
      eventIdConflictEvent,
      COUNTER_ENGINE
    )
    expect(eventIdConflict.result).toMatchObject({ kind: 'conflict', axes: ['event_id'] })

    for (const conflict of stream(eventIdConflict.state).conflicts) {
      for (const evidence of conflict.evidence) {
        expect(evidence.envelopes).toHaveLength(2)
        const [left, right] = evidence.envelopes
        const comparison =
          compareProjectorStrings(left.event_hash, right.event_hash) ||
          compareProjectorStrings(left.canonical_envelope, right.canonical_envelope)
        expect(comparison).toBeLessThanOrEqual(0)
      }
    }

    const repeated = reduceHostEvent(eventIdConflict.state, eventIdConflictEvent, COUNTER_ENGINE)
    expect(repeated.state).toBe(eventIdConflict.state)
    expect(repeated.result).toBe(eventIdConflict.result)

    const restored = restoreProjectorState(
      JSON.parse(JSON.stringify(eventIdConflict.state)),
      COUNTER_ENGINE
    )
    expect(stream(restored.state).conflicts).toEqual(stream(eventIdConflict.state).conflicts)
    expect(stream(restored.state).health).toBe('degraded')
  })

  it('keys independent streams by both host ID and producer ID', () => {
    const first = event(1)
    const second = event(1, {
      producer: { host_id: '00000000-0000-4000-8000-000000000002' },
    })
    const oneStream = reduceHostEvent(createProjectorState(), first, COUNTER_ENGINE)
    const twoStreams = reduceHostEvent(oneStream.state, second, COUNTER_ENGINE)

    expect(twoStreams.state.streams).toHaveLength(2)
    expect(twoStreams.state.streams.map(({ stream: key }) => key)).toEqual([
      { host_id: HOST_ID, producer_id: PRODUCER_ID },
      { host_id: '00000000-0000-4000-8000-000000000002', producer_id: PRODUCER_ID },
    ])
    expect(twoStreams.state.streams.every(({ conflicts }) => conflicts.length === 0)).toBe(true)
  })

  it('detects full-envelope changes on both conflict axes without replacing the ledger', () => {
    const original = event(1)
    const accepted = reduceHostEvent(createProjectorState(), original, COUNTER_ENGINE)
    const changedOnlyOutsideData = event(1, {
      occurred_at: '2026-08-15T10:30:00Z',
      correlation_id: 'different-correlation',
      producer: { bridge_version: '1.0.1' },
    })

    expect(validateAndHashHostEvent(changedOnlyOutsideData).event_hash).not.toBe(
      validateAndHashHostEvent(original).event_hash
    )
    const conflict = reduceHostEvent(accepted.state, changedOnlyOutsideData, COUNTER_ENGINE)
    expect(conflict.result).toMatchObject({
      kind: 'conflict',
      axes: ['event_id', 'sequence'],
    })
    expect(stream(conflict.state).ledger[0]!.event).toEqual(original)
    expect(stream(conflict.state).conflicts[0]!.evidence.map(({ axis }) => axis)).toEqual([
      'event_id',
      'sequence',
    ])
  })

  it('rederives complete conflict evidence and rejects serialized omissions or mutations', () => {
    const accepted = reduceHostEvent(createProjectorState(), event(1), COUNTER_ENGINE)
    const conflicted = reduceHostEvent(
      accepted.state,
      event(1, {
        occurred_at: '2026-08-15T10:45:00Z',
        correlation_id: 'conflict-reconstruction',
        data: { amount: 500 },
      }),
      COUNTER_ENGINE
    )
    expect(conflicted.result).toMatchObject({
      kind: 'conflict',
      axes: ['event_id', 'sequence'],
    })

    const serialized = (): MutableProjectorSerialization =>
      JSON.parse(JSON.stringify(conflicted.state)) as MutableProjectorSerialization
    const rebindConflictIdentity = (state: MutableProjectorSerialization): void => {
      const targetStream = state.streams[0]!
      const conflict = targetStream.conflicts[0]!
      const conflict_id = sha256ProjectorJson({
        incoming_event_hash: conflict.incoming_event_hash,
        evidence: conflict.evidence.map((item) => ({
          axis: item.axis,
          key: item.key,
          envelopes: item.envelopes.map(({ event_hash, canonical_envelope }) => ({
            event_hash,
            canonical_envelope,
          })),
        })),
      })
      conflict.conflict_id = conflict_id
      conflict.stored_result.conflict_id = conflict_id
      targetStream.degradation_reasons = [`conflict:${conflict_id}`]
    }

    const omitted = serialized()
    omitted.streams[0]!.conflicts[0]!.evidence = omitted.streams[0]!.conflicts[0]!.evidence.filter(
      ({ axis }) => axis === 'sequence'
    )
    omitted.streams[0]!.conflicts[0]!.stored_result.axes = ['sequence']
    rebindConflictIdentity(omitted)
    expect(() => restoreProjectorState(omitted, COUNTER_ENGINE)).toThrow(
      ProjectorStateValidationError
    )

    const reordered = serialized()
    reordered.streams[0]!.conflicts[0]!.evidence.reverse()
    reordered.streams[0]!.conflicts[0]!.stored_result.axes.reverse()
    rebindConflictIdentity(reordered)
    expect(() => restoreProjectorState(reordered, COUNTER_ENGINE)).toThrow(
      ProjectorStateValidationError
    )

    const extraAxis = serialized()
    extraAxis.streams[0]!.conflicts[0]!.stored_result.axes.push('event_id')
    expect(() => restoreProjectorState(extraAxis, COUNTER_ENGINE)).toThrow(
      ProjectorStateValidationError
    )

    const mutatedEvidence = serialized()
    mutatedEvidence.streams[0]!.conflicts[0]!.evidence[0]!.key = 'different-event-id'
    expect(() => restoreProjectorState(mutatedEvidence, COUNTER_ENGINE)).toThrow(
      ProjectorStateValidationError
    )

    const mutatedReasons = serialized()
    mutatedReasons.streams[0]!.degradation_reasons.push('conflict:unexpected')
    expect(() => restoreProjectorState(mutatedReasons, COUNTER_ENGINE)).toThrow(
      ProjectorStateValidationError
    )
  })

  it('keeps gaps pending and drains the newly contiguous suffix exactly once', () => {
    const third = reduceHostEvent(createProjectorState(), event(3), COUNTER_ENGINE)
    expect(stream(third.state).projection.decisions[0]).toMatchObject({ status: 'pending' })
    expect(third.emitted_effects).toEqual([])

    const first = reduceHostEvent(third.state, event(1), COUNTER_ENGINE)
    expect(stream(first.state).cursors).toEqual({
      received_high_watermark: 3,
      received_through: 1,
      projected_through: 1,
    })
    expect(first.emitted_effects).toHaveLength(1)

    const second = reduceHostEvent(first.state, event(2), COUNTER_ENGINE)
    expect(stream(second.state).cursors).toEqual({
      received_high_watermark: 3,
      received_through: 3,
      projected_through: 3,
    })
    expect(second.emitted_effects).toHaveLength(2)
    expect(stream(second.state).projection.model).toEqual({ count: 6 })
    expect(stream(second.state).projection.decisions.map(({ status }) => status)).toEqual([
      'projected',
      'projected',
      'projected',
    ])
  })

  it('rejects unsupported envelope versions but quarantines unsupported event types honestly', () => {
    const initial = createProjectorState()
    const unsupportedEnvelope = reduceHostEvent(
      initial,
      { ...event(1), schema_version: 2 },
      COUNTER_ENGINE
    )
    expect(unsupportedEnvelope.result).toMatchObject({
      kind: 'rejected',
      code: 'HOST_EVENT_SCHEMA_UNSUPPORTED',
    })
    expect(unsupportedEnvelope.state).toBe(initial)

    const unsupportedType = reduceHostEvent(
      initial,
      event(1, { event_type: 'counter.incremented.v2' }),
      COUNTER_ENGINE
    )
    expect(stream(unsupportedType.state).cursors).toEqual({
      received_high_watermark: 1,
      received_through: 1,
      projected_through: 0,
    })
    expect(stream(unsupportedType.state).projection.decisions[0]).toMatchObject({
      status: 'quarantined',
      code: 'EVENT_TYPE_UNSUPPORTED',
    })
    expect(stream(unsupportedType.state).health).toBe('degraded')

    const later = reduceHostEvent(unsupportedType.state, event(2), COUNTER_ENGINE)
    expect(stream(later.state).cursors.received_through).toBe(2)
    expect(stream(later.state).cursors.projected_through).toBe(0)
    expect(stream(later.state).projection.decisions[1]).toMatchObject({ status: 'pending' })

    const upgradedEngine: ProjectionEngine = {
      ...COUNTER_ENGINE,
      'counter.incremented.v2': counterHandler,
    }
    const resumed = restoreProjectorState(JSON.parse(JSON.stringify(later.state)), upgradedEngine)
    expect(stream(resumed.state).cursors.projected_through).toBe(2)
    expect(resumed.resumed_sequences.map(({ sequence }) => sequence)).toEqual([1, 2])
    expect(resumed.emitted_effects).toHaveLength(2)
  })

  it('restores only reachable blocker topology and matches uninterrupted upgraded projection', () => {
    const unsupported = event(1, { event_type: 'counter.incremented.v2' })
    const firstQuarantined = reduceHostEvent(createProjectorState(), unsupported, COUNTER_ENGINE)
    const quarantinedWithLater = reduceHostEvent(firstQuarantined.state, event(2), COUNTER_ENGINE)
    expect(
      stream(quarantinedWithLater.state).projection.decisions.map(({ status }) => status)
    ).toEqual(['quarantined', 'pending'])

    const upgradedEngine: ProjectionEngine = {
      ...COUNTER_ENGINE,
      'counter.incremented.v2': counterHandler,
    }
    const uninterruptedFirst = reduceHostEvent(createProjectorState(), unsupported, upgradedEngine)
    const uninterrupted = reduceHostEvent(uninterruptedFirst.state, event(2), upgradedEngine)
    const upgradedRestore = restoreProjectorState(
      JSON.parse(JSON.stringify(quarantinedWithLater.state)),
      upgradedEngine
    )
    expect(upgradedRestore.state).toEqual(uninterrupted.state)
    expect(upgradedRestore.resumed_sequences.map(({ sequence }) => sequence)).toEqual([1, 2])
    expect(upgradedRestore.emitted_effects).toEqual([
      ...uninterruptedFirst.emitted_effects,
      ...uninterrupted.emitted_effects,
    ])

    const failingEngine: ProjectionEngine = {
      'counter.incremented.v1': {
        project() {
          throw new Error('durable failure')
        },
      },
    }
    const firstFailed = reduceHostEvent(createProjectorState(), event(1), failingEngine)
    const failedWithLater = reduceHostEvent(firstFailed.state, event(2), failingEngine)
    expect(stream(failedWithLater.state).projection.decisions.map(({ status }) => status)).toEqual([
      'failed',
      'pending',
    ])
    const retriedFailure = restoreProjectorState(
      JSON.parse(JSON.stringify(failedWithLater.state)),
      failingEngine
    )
    expect(stream(retriedFailure.state).projection.decisions).toMatchObject([
      { status: 'failed', attempts: 3 },
      { status: 'pending' },
    ])

    const gapped = reduceHostEvent(createProjectorState(), event(2), COUNTER_ENGINE)
    const conflicted = reduceHostEvent(
      gapped.state,
      event(2, {
        event_id: 'event_pending_conflict_0002',
        occurred_at: '2026-08-15T11:00:00Z',
        data: { amount: 200 },
      }),
      COUNTER_ENGINE
    )
    const conflictBlocked = reduceHostEvent(conflicted.state, event(1), COUNTER_ENGINE)
    expect(stream(conflictBlocked.state).projection.decisions.map(({ status }) => status)).toEqual([
      'pending',
      'pending',
    ])
    expect(
      restoreProjectorState(JSON.parse(JSON.stringify(conflictBlocked.state)), COUNTER_ENGINE).state
    ).toEqual(conflictBlocked.state)

    type MutableDecision = Record<string, unknown> & {
      event_hash: string
      event_id: string
      sequence: number
      status: string
    }
    type MutableTopologyState = {
      streams: {
        health: string
        degradation_reasons: string[]
        projection: { decisions: MutableDecision[] }
      }[]
    }
    const serializedQuarantine = (): MutableTopologyState =>
      JSON.parse(JSON.stringify(quarantinedWithLater.state)) as MutableTopologyState
    const sortedReasons = (reasons: string[]): string[] => reasons.sort(compareProjectorStrings)

    const impossibleLaterFailure = serializedQuarantine()
    const laterFailure = impossibleLaterFailure.streams[0]!.projection.decisions[1]!
    impossibleLaterFailure.streams[0]!.projection.decisions[1] = {
      sequence: laterFailure.sequence,
      event_id: laterFailure.event_id,
      event_hash: laterFailure.event_hash,
      status: 'failed',
      attempts: 99,
      code: 'PROJECTION_FAILED',
      message: 'unreachable later failure',
    }
    impossibleLaterFailure.streams[0]!.degradation_reasons = sortedReasons([
      ...impossibleLaterFailure.streams[0]!.degradation_reasons,
      `projection_failed:${laterFailure.event_hash}`,
    ])
    expect(() => restoreProjectorState(impossibleLaterFailure, upgradedEngine)).toThrow(
      ProjectorStateValidationError
    )

    const impossibleLaterQuarantine = serializedQuarantine()
    const laterQuarantine = impossibleLaterQuarantine.streams[0]!.projection.decisions[1]!
    impossibleLaterQuarantine.streams[0]!.projection.decisions[1] = {
      sequence: laterQuarantine.sequence,
      event_id: laterQuarantine.event_id,
      event_hash: laterQuarantine.event_hash,
      status: 'quarantined',
      code: 'EVENT_TYPE_UNSUPPORTED',
      event_type: event(2).event_type,
    }
    impossibleLaterQuarantine.streams[0]!.degradation_reasons = sortedReasons([
      ...impossibleLaterQuarantine.streams[0]!.degradation_reasons,
      `quarantined:${laterQuarantine.event_hash}`,
    ])
    expect(() => restoreProjectorState(impossibleLaterQuarantine, upgradedEngine)).toThrow(
      ProjectorStateValidationError
    )

    const erasedQuarantine = serializedQuarantine()
    const firstPending = erasedQuarantine.streams[0]!.projection.decisions[0]!
    erasedQuarantine.streams[0]!.projection.decisions[0] = {
      sequence: firstPending.sequence,
      event_id: firstPending.event_id,
      event_hash: firstPending.event_hash,
      status: 'pending',
    }
    erasedQuarantine.streams[0]!.health = 'healthy'
    erasedQuarantine.streams[0]!.degradation_reasons = []
    expect(() => restoreProjectorState(erasedQuarantine, upgradedEngine)).toThrow(
      ProjectorStateValidationError
    )

    const erasedFailure = JSON.parse(JSON.stringify(failedWithLater.state)) as MutableTopologyState
    const failedBlocker = erasedFailure.streams[0]!.projection.decisions[0]!
    erasedFailure.streams[0]!.projection.decisions[0] = {
      sequence: failedBlocker.sequence,
      event_id: failedBlocker.event_id,
      event_hash: failedBlocker.event_hash,
      status: 'pending',
    }
    erasedFailure.streams[0]!.health = 'healthy'
    erasedFailure.streams[0]!.degradation_reasons = []
    expect(() => restoreProjectorState(erasedFailure, COUNTER_ENGINE)).toThrow(
      ProjectorStateValidationError
    )
  })

  it('commits ledger/failure atomically without leaking a mutated model, effect, or cursor', () => {
    const failingEngine: ProjectionEngine = {
      'counter.incremented.v1': {
        project(context) {
          ;(context.model as Record<string, unknown>).count = 999
          return {
            model: { count: 999 },
            effects: [{ type: 'should.not.commit', payload: { leaked: true } }],
          }
        },
      },
    }
    const failed = reduceHostEvent(createProjectorState(), event(1), failingEngine)
    const failedStream = stream(failed.state)

    expect(failed.result).toMatchObject({ kind: 'accepted' })
    expect(failedStream.ledger).toHaveLength(1)
    expect(failedStream.cursors).toEqual({
      received_high_watermark: 1,
      received_through: 1,
      projected_through: 0,
    })
    expect(failedStream.projection.model).toEqual({})
    expect(failedStream.projection.decisions[0]).toMatchObject({
      status: 'failed',
      attempts: 1,
    })
    expect(failed.emitted_effects).toEqual([])
    expect(Object.isFrozen(failed.state)).toBe(true)
    expect(Object.isFrozen(failedStream.ledger[0]!.event.data)).toBe(true)
  })

  it('revalidates and rehashes on restart, resumes failures, and never replays prior effects', () => {
    const first = reduceHostEvent(createProjectorState(), event(1), COUNTER_ENGINE)
    const failingEngine: ProjectionEngine = {
      'counter.incremented.v1': {
        project() {
          throw new Error('injected projection failure')
        },
      },
    }
    const secondFailed = reduceHostEvent(first.state, event(2), failingEngine)
    expect(stream(secondFailed.state).cursors.projected_through).toBe(1)

    const calls: number[] = []
    const resumedEngine: ProjectionEngine = {
      'counter.incremented.v1': {
        project(context) {
          calls.push(context.event.producer.sequence)
          return counterHandler.project(context)
        },
      },
    }
    const serialized = JSON.parse(JSON.stringify(secondFailed.state)) as unknown
    const restored = restoreProjectorState(serialized, resumedEngine)

    expect(calls).toEqual([2])
    expect(restored.resumed_sequences).toEqual([
      { stream: { host_id: HOST_ID, producer_id: PRODUCER_ID }, sequence: 2 },
    ])
    expect(restored.emitted_effects).toHaveLength(1)
    expect(stream(restored.state).cursors.projected_through).toBe(2)
    expect(stream(restored.state).projection.model).toEqual({ count: 3 })
    expect(stream(restored.state).projection.decisions[1]).toMatchObject({
      status: 'projected',
      attempts: 2,
    })

    const restoredAgain = restoreProjectorState(
      JSON.parse(JSON.stringify(restored.state)),
      resumedEngine
    )
    expect(calls).toEqual([2])
    expect(restoredAgain.resumed_sequences).toEqual([])
    expect(restoredAgain.emitted_effects).toEqual([])

    const duplicate = reduceHostEvent(restoredAgain.state, event(1), resumedEngine)
    expect(duplicate.state).toBe(restoredAgain.state)
    expect(duplicate.emitted_effects).toEqual([])
    expect(calls).toEqual([2])
  })

  it('rejects restart state whose canonical ledger envelope no longer matches its hash', () => {
    const accepted = reduceHostEvent(createProjectorState(), event(1), COUNTER_ENGINE)
    const tampered = JSON.parse(JSON.stringify(accepted.state)) as {
      streams: { ledger: { event: { data: JsonObject } }[] }[]
    }
    tampered.streams[0]!.ledger[0]!.event.data = { amount: 500 }

    expect(() => restoreProjectorState(tampered, COUNTER_ENGINE)).toThrow(
      ProjectorStateValidationError
    )
  })

  it('prevents terminal status regression and records exact explicit restart evidence', () => {
    const statusHandler = {
      project: ({ event: hostEvent }: Parameters<ProjectionEngine[string]['project']>[0]) => {
        const status = String(hostEvent.data.status)
        const terminal = hostEvent.data.terminal === true
        return {
          model: { status },
          effects: [{ type: 'session.status.updated', payload: { status } }],
          status_changes: [{ entity_id: 'session-1', status, terminal }],
        }
      },
    }
    const normalEngine: ProjectionEngine = {
      'session.status.v1': statusHandler,
    }
    const withRestartEngine: ProjectionEngine = {
      ...normalEngine,
      'session.restarted.v1': { ...statusHandler, restart_event: true },
    }
    const runningEvent = event(1, {
      event_type: 'session.status.v1',
      data: { status: 'running', terminal: false },
    })
    const completedEvent = event(2, {
      event_type: 'session.status.v1',
      data: { status: 'completed', terminal: true },
    })
    const running = reduceHostEvent(createProjectorState(), runningEvent, normalEngine)
    const completed = reduceHostEvent(running.state, completedEvent, normalEngine)

    const forbidden = reduceHostEvent(
      completed.state,
      event(3, {
        event_type: 'session.status.v1',
        data: { status: 'running', terminal: false },
      }),
      normalEngine
    )
    expect(stream(forbidden.state).cursors.projected_through).toBe(2)
    expect(stream(forbidden.state).projection.model).toEqual({ status: 'completed' })
    expect(stream(forbidden.state).projection.decisions[2]).toMatchObject({
      status: 'failed',
      message: expect.stringContaining('Terminal status cannot regress'),
    })
    expect(forbidden.emitted_effects).toEqual([])

    const restarted = reduceHostEvent(
      completed.state,
      event(3, {
        event_type: 'session.restarted.v1',
        data: { status: 'running', terminal: false },
      }),
      withRestartEngine
    )
    expect(stream(restarted.state).cursors.projected_through).toBe(3)
    expect(stream(restarted.state).projection.lifecycle).toEqual([
      { entity_id: 'session-1', status: 'running', terminal: false },
    ])
    expect(stream(restarted.state).projection.decisions[2]).toMatchObject({
      status: 'projected',
      restart_event: true,
      restart_evidence: [
        {
          entity_id: 'session-1',
          from_status: 'completed',
          to_status: 'running',
          event_id: event(3, { event_type: 'session.restarted.v1' }).event_id,
          sequence: 3,
        },
      ],
    })
    const restored = restoreProjectorState(
      JSON.parse(JSON.stringify(restarted.state)),
      withRestartEngine
    )
    expect(restored.emitted_effects).toEqual([])
    expect(stream(restored.state).projection.lifecycle).toEqual(
      stream(restarted.state).projection.lifecycle
    )
  })
})
