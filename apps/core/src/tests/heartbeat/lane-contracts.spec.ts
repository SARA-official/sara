import { describe, expect, it } from 'vitest'
import {
  getHeartbeatLaneContract,
  getHeartbeatLaneContractByFamily,
  getHeartbeatLaneContracts,
} from '../../heartbeat/laneContracts'
import { PROCESS_FUTURE_ACTIONS } from '../../processes/processStatusVocabulary'

const requiredFamilies = [
  'heartbeat.connector_fetch',
  'heartbeat.email_spam_scan',
  'heartbeat.email_gate',
  'heartbeat.email_enrich',
  'heartbeat.feed_materialize',
  'heartbeat.asset_extract',
  'heartbeat.object_enrich',
  'heartbeat.activity_aggregate',
  'heartbeat.automation_schedule_dispatch',
  'heartbeat.task_tool_mutation_repair',
  'heartbeat.ai_employee_runtime_reentry',
  'heartbeat.tool_broker_result_retention',
]

describe('heartbeat lane contracts', () => {
  it('covers every known heartbeat lane family', () => {
    for (const family of requiredFamilies) {
      expect(getHeartbeatLaneContractByFamily(family, 'dev'), family).toBeTruthy()
    }
  })

  it('defines lease metadata for queued dry-run lease recovery lanes', () => {
    const contracts = getHeartbeatLaneContracts('dev')
    for (const contract of contracts) {
      if (contract.dryRunActions.includes('release_expired_lease')) {
        expect(contract.executionMode, contract.id).toBe('queued')
        expect(contract.leaseTable, contract.id).toBeTruthy()
        expect(contract.leaseIdField, contract.id).toBeTruthy()
        expect(contract.leaseOwnerField, contract.id).toBeTruthy()
        expect(contract.leaseUntilField, contract.id).toBeTruthy()
        expect(contract.statusField, contract.id).toBeTruthy()
      }
    }
  })

  it('uses the queue names dispatched by the heartbeat tick', () => {
    const expectedQueues = new Map([
      ['connector.fetch', 'queue.heartbeat.connector'],
      ['email.spam_scan', 'queue.heartbeat.spam'],
      ['email.gate', 'queue.heartbeat.gate'],
      ['email.enrich', 'queue.heartbeat.enrich'],
      ['feed.materialize', 'queue.heartbeat.feed'],
      ['asset.extract', 'queue.heartbeat.asset_extract'],
      ['activity.aggregate', 'queue.heartbeat.activity_aggregate'],
      ['object.enrich', 'queue.heartbeat.object_enrich'],
    ])

    for (const [id, queue] of expectedQueues) {
      expect(getHeartbeatLaneContract(id, 'dev')?.queue, id).toBe(queue)
    }
  })

  it('renders the same established Dev/Main queues and isolated Demo queues', () => {
    const kinds = new Map([
      ['connector.fetch', 'connector'],
      ['email.spam_scan', 'spam'],
      ['email.gate', 'gate'],
      ['email.enrich', 'enrich'],
      ['feed.materialize', 'feed'],
      ['asset.extract', 'asset_extract'],
      ['activity.aggregate', 'activity_aggregate'],
      ['object.enrich', 'object_enrich'],
      ['prepared.advance', 'prepared_advance'],
      ['memory.firewall', 'memory_firewall'],
    ] as const)
    for (const id of kinds.keys()) {
      const established = getHeartbeatLaneContract(id, 'dev')?.queue
      expect(getHeartbeatLaneContract(id, 'production')?.queue, `${id}:production`).toBe(
        established
      )
      expect(getHeartbeatLaneContract(id, 'demo')?.queue, `${id}:demo`).toBe(
        established?.replace('queue.', 'queue.demo.')
      )
    }
    expect(getHeartbeatLaneContract('prepared.advance', 'demo')?.queue).toBe(
      'queue.demo.heartbeat.prepared'
    )
  })

  it('does not model asset job scheduling as a lease expiry', () => {
    const contract = getHeartbeatLaneContract('asset.extract', 'dev')

    expect(contract?.leaseTable).toBe('asset_processing_jobs')
    expect(contract?.leaseOwnerField).toBe('locked_by')
    expect(contract?.leaseUntilField).toBeNull()
    expect(contract?.statusField).toBe('status')
    expect(contract?.dryRunActions).toEqual(['retry_failed'])
    expect(contract?.notes).toContain('no lease_until column')
  })

  it('models contact retention as scheduled control with a durable hourly lease', () => {
    const contract = getHeartbeatLaneContract('contacts.purge', 'dev')

    expect(contract?.executionMode).toBe('scheduled_control')
    expect(contract?.queue).toBeNull()
    expect(contract?.leaseTable).toBe('contact_retention_schedule')
    expect(contract?.leaseIdField).toBe('id')
    expect(contract?.leaseOwnerField).toBe('lease_owner')
    expect(contract?.leaseUntilField).toBe('lease_until')
    expect(contract?.expiredLeaseRecovery).toBe('safe_reclaim_after_expiry')
  })

  it('models Tool Broker result retention as bounded scheduled control', () => {
    const contract = getHeartbeatLaneContract('tool_broker.result_retention', 'dev')

    expect(contract?.executionMode).toBe('scheduled_control')
    expect(contract?.queue).toBeNull()
    expect(contract?.leaseTable).toBeNull()
    expect(contract?.executorPath).toBe('toolbroker/ToolBrokerResultRetentionSweepService.ts')
    expect(contract?.notes).toContain('10 tenants and 25 versions per tenant')
  })

  it('keeps inline control lanes out of recovery actions', () => {
    const inlineContracts = getHeartbeatLaneContracts('dev').filter(
      (contract) => contract.executionMode === 'inline_control'
    )

    expect(inlineContracts.length).toBeGreaterThan(0)
    for (const contract of inlineContracts) {
      expect(contract.queue, contract.id).toBeNull()
      expect(contract.leaseTable, contract.id).toBeNull()
      expect(contract.dryRunActions, contract.id).toEqual([])
      expect(contract.expiredLeaseRecovery, contract.id).toBe('not_applicable')
    }
  })

  it('only uses declared future action identifiers', () => {
    const allowed = new Set(PROCESS_FUTURE_ACTIONS)

    for (const contract of getHeartbeatLaneContracts('dev')) {
      for (const action of contract.dryRunActions) {
        expect(allowed.has(action), `${contract.id}:${action}`).toBe(true)
      }
    }
  })

  it('can resolve contracts by id or process family', () => {
    expect(getHeartbeatLaneContract('email.enrich', 'dev')?.processFamily).toBe(
      'heartbeat.email_enrich'
    )
    expect(getHeartbeatLaneContract('heartbeat.email_enrich', 'dev')?.id).toBe('email.enrich')
  })
})
