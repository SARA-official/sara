import { describe, expect, it } from 'vitest'
import { getProcessRegistry, processRegistry } from './processRegistry'
import {
  PROCESS_ACTION_RISKS,
  PROCESS_CLASSIFICATIONS,
  PROCESS_FUTURE_ACTIONS,
} from './processStatusVocabulary'

describe('processRegistry', () => {
  it('has unique ids and allowed vocabulary', () => {
    const ids = new Set<string>()

    for (const entry of processRegistry) {
      expect(ids.has(entry.id)).toBe(false)
      ids.add(entry.id)
      expect(PROCESS_CLASSIFICATIONS).toContain(entry.classification)

      for (const futureAction of entry.futureActions) {
        expect(PROCESS_FUTURE_ACTIONS).toContain(futureAction.id)
        expect(PROCESS_ACTION_RISKS).toContain(futureAction.risk)
        expect(futureAction.implemented).toBe(false)
      }
    }
  })

  it('covers the required foundation process families', () => {
    expect(processRegistry.map((entry) => entry.id)).toEqual(
      expect.arrayContaining([
        'runtime.web',
        'runtime.core',
        'runtime.worker',
        'heartbeat.tick',
        'heartbeat.connector_fetch',
        'heartbeat.asset_extract',
        'import.google',
        'import.imap',
        'import.microsoft',
        'asset.processing',
        'knowledge.job',
        'communication.rebuild',
        'agentic.run',
        'automation.run',
        'legacy.queue_ingest',
      ])
    )
  })

  it('expands interactive queue observers without duplicating compatibility names', () => {
    const registry = getProcessRegistry(
      ['queue.dev.ai_employee.run', 'queue.ai_employee.run', 'queue.ai_employee.run'],
      'dev'
    )
    const aiEmployee = registry.find((entry) => entry.id === 'ai_employee.run')

    expect(aiEmployee?.queues).toEqual(['queue.dev.ai_employee.run', 'queue.ai_employee.run'])
  })

  it('renders heartbeat queue ownership for each runtime while preserving Dev/Main names', () => {
    const getWorkerQueues = (runtime: 'dev' | 'production' | 'demo') =>
      getProcessRegistry([], runtime).find((entry) => entry.id === 'runtime.worker')?.queues ?? []
    const devQueues = getWorkerQueues('dev').filter((queue) => queue.includes('heartbeat.'))
    const productionQueues = getWorkerQueues('production').filter((queue) =>
      queue.includes('heartbeat.')
    )
    const demoQueues = getWorkerQueues('demo').filter((queue) => queue.includes('heartbeat.'))

    expect(productionQueues).toEqual(devQueues)
    expect(demoQueues).toEqual(
      expect.arrayContaining(devQueues.map((queue) => queue.replace('queue.', 'queue.demo.')))
    )
    expect(demoQueues).toHaveLength(devQueues.length + 1)
    expect(demoQueues).toContain('queue.demo.heartbeat.prepared')
    expect(demoQueues).toContain('queue.demo.heartbeat.prepared.wiki')
    expect(demoQueues).toContain('queue.demo.heartbeat.memory_firewall')
    expect(demoQueues.every((queue) => queue.startsWith('queue.demo.'))).toBe(true)
  })
})
