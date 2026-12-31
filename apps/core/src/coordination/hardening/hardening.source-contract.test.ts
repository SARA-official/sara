import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const PRODUCTION_FILES = [
  'acceptanceHarness.ts',
  'contracts.ts',
  'featureGates.ts',
  'index.ts',
  'matrix.ts',
]

function source(file: string): string {
  return readFileSync(resolve(__dirname, file), 'utf8')
}

describe('P21 coordination hardening foundation source boundary', () => {
  it.each(PRODUCTION_FILES)(
    '%s has no productive recovery, runtime, persistence, metric exporter, or rollout wiring',
    (file) => {
      expect(source(file)).not.toMatch(
        /from ['"][^'"]*(?:runtime|heartbeat|coreengine|config\/database|kysely|prom-client|featureFlags)[^'"]*['"]/i
      )
      expect(source(file)).not.toMatch(
        /insertInto|updateTable|deleteFrom|setInterval|scheduleSweep|registerMetric|deploy/
      )
    }
  )

  it('leaves every SLO threshold typed and configuration-required with no defaults', () => {
    const contracts = source('contracts.ts')
    expect(contracts).toContain('Record<CoordinationMetric, CoordinationSloThreshold>')
    expect(contracts).toContain('foundation intentionally has no operational defaults')
    expect(contracts).not.toMatch(/DEFAULT_.*(?:SLO|THRESHOLD)|threshold:\s*\d|windowSeconds:\s*\d/)
  })

  it('defines harness ports without implementing a productive recovery sweep', () => {
    const contracts = source('contracts.ts')
    expect(contracts).toContain('CoordinationFaultInjectionPort')
    expect(contracts).toContain('CoordinationChaosExercisePort')
    expect(`${contracts}\n${source('matrix.ts')}`).not.toMatch(
      /RecoverySweep|scanStranded|claimLease/
    )
  })

  it('preserves durable lifecycle operations when creation is disabled', () => {
    const featureGates = source('featureGates.ts')
    expect(featureGates).toContain("input.operation === 'create'")
    expect(featureGates).toContain("reason: 'DURABLE_LIFECYCLE_PRESERVED'")
  })

  it('keeps currently model-facing coordination executors as thin CoreEngine adapters', () => {
    const executorRoot = resolve(__dirname, '../../ai-employees/canonical/tools/executor')
    const executors = [
      readFileSync(resolve(executorRoot, 'subprocessTools.ts'), 'utf8'),
      readFileSync(resolve(executorRoot, 'teamMessageTools.ts'), 'utf8'),
    ]
    for (const executor of executors) {
      expect(executor).toMatch(/coreEngine(?:Subprocess|Mailbox)Authority\.execute/)
      expect(executor).not.toMatch(
        /insertInto|updateTable|deleteFrom|from ['"][^'"]*(?:config\/database|kysely)[^'"]*['"]/
      )
    }
  })

  it('keeps subprocess direct reporting, mailbox, memory, and human interaction hard-denied', () => {
    const policy = readFileSync(
      resolve(__dirname, '../../ai-employees/canonical/subprocess/policy.ts'),
      'utf8'
    )
    for (const tool of [
      'chat_message_create',
      'team_message_send',
      'permanent_memory_promote',
      'person_question_ask',
    ]) {
      expect(policy).toContain(`'${tool}'`)
    }
  })
})
