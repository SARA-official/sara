import { describe, expect, it } from 'vitest'
import {
  isWaitingAssessorActivated,
  runWaitingAssessorHeartbeatStep,
  WAITING_ASSESSOR_ACTIVATION_ENV,
  WAITING_ASSESSOR_LANE,
  WAITING_ASSESSOR_MAX_ACTORS,
  WAITING_ASSESSOR_MAX_CONTACTS_PER_ACTOR,
  type WaitingAssessorRunResult,
} from '../WaitingAssessorLane'
import { getHeartbeatLaneContract } from '../../../../heartbeat/laneContracts'
import { HEARTBEAT_EXPECTED_LANES } from '../../../../heartbeat/types'

const job = () => {
  const lines: string[] = []
  return { log: (line: string) => lines.push(line), lines }
}

const result = (overrides: Partial<WaitingAssessorRunResult> = {}): WaitingAssessorRunResult => ({
  actors: 1,
  contacts: 3,
  inserted: 2,
  closed: 1,
  unchanged: 1,
  unknownThreads: 4,
  errors: 0,
  schemaPending: null,
  ...overrides,
})

describe('contacts.waiting_assessor heartbeat lane', () => {
  it('is a known heartbeat lane with a contract', () => {
    expect(HEARTBEAT_EXPECTED_LANES).toContain(WAITING_ASSESSOR_LANE)
    const contract = getHeartbeatLaneContract(WAITING_ASSESSOR_LANE)
    expect(contract?.processFamily).toBe('heartbeat.contacts_waiting_assessor')
    expect(contract?.executorPath).toBe('services/contacts/attention/WaitingAssessorLane.ts')
    expect(contract?.notes).toContain('contacts-waiting-assessor.ts')
  })

  it('is off unless the activation variable is set to true', () => {
    expect(isWaitingAssessorActivated({})).toBe(false)
    expect(isWaitingAssessorActivated({ [WAITING_ASSESSOR_ACTIVATION_ENV]: 'false' })).toBe(false)
    expect(isWaitingAssessorActivated({ [WAITING_ASSESSOR_ACTIVATION_ENV]: '1' })).toBe(false)
    expect(isWaitingAssessorActivated({ [WAITING_ASSESSOR_ACTIVATION_ENV]: 'true' })).toBe(true)
  })

  it('keeps the per-tick work bounded', () => {
    expect(WAITING_ASSESSOR_MAX_ACTORS).toBeLessThanOrEqual(50)
    expect(WAITING_ASSESSOR_MAX_CONTACTS_PER_ACTOR).toBeLessThanOrEqual(200)
  })

  it('skips without running anything while the lane gate is closed', async () => {
    const log = job()
    let ran = false
    const step = await runWaitingAssessorHeartbeatStep({
      job: log,
      tickNumber: 1,
      enabled: false,
      runAssessor: async () => {
        ran = true
        return result()
      },
    })
    expect(ran).toBe(false)
    expect(step).toMatchObject({
      lane: WAITING_ASSESSOR_LANE,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
      errors: 0,
    })
  })

  it('reports the migration as pending instead of failing', async () => {
    const step = await runWaitingAssessorHeartbeatStep({
      job: job(),
      tickNumber: 2,
      enabled: true,
      runAssessor: async () =>
        result({ contacts: 0, inserted: 0, schemaPending: ['contact_waiting_assessment_run'] }),
    })
    expect(step).toMatchObject({
      status: 'skipped',
      skip_reason: 'waiting_assessor_schema_pending',
      errors: 0,
    })
  })

  it('reports what it wrote', async () => {
    const log = job()
    const step = await runWaitingAssessorHeartbeatStep({
      job: log,
      tickNumber: 3,
      enabled: true,
      runAssessor: async () => result(),
    })
    expect(step).toMatchObject({
      status: 'ran',
      discovered: 3,
      claimed: 2,
      enqueued: 2,
      errors: 0,
    })
    expect(log.lines.join('\n')).toContain('unknown_conversations=4')
  })

  it('turns a thrown error into a failed lane result, never an exception', async () => {
    const step = await runWaitingAssessorHeartbeatStep({
      job: job(),
      tickNumber: 4,
      enabled: true,
      runAssessor: async () => {
        throw new Error('boom')
      },
    })
    expect(step).toMatchObject({
      status: 'failed',
      errors: 1,
      error: 'contacts_waiting_assessor_failed',
    })
  })
})
