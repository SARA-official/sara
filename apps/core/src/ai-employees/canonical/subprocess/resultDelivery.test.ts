import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

describe('P11 canonical Heartbeat delivery wiring', () => {
  const triggerSource = readFileSync(join(__dirname, '../../agentTrigger.ts'), 'utf8')

  it('runs after P06 recovery and P07 due waits but before the normal dispatcher', () => {
    const recovery = triggerSource.indexOf('recoverInterruptedAgentRunSteps(')
    const waits = triggerSource.indexOf('processDueAgentSessionWaits(')
    const results = triggerSource.indexOf('processDueSubprocessResultDeliveries(')
    const dispatcher = triggerSource.indexOf('await processAiEmployeeHeartbeatPage(', results)

    expect(recovery).toBeGreaterThan(-1)
    expect(waits).toBeGreaterThan(recovery)
    expect(results).toBeGreaterThan(waits)
    expect(dispatcher).toBeGreaterThan(results)
  })

  it('activates only the delivery consumer and does not activate P10 spawn or P12 cancellation', () => {
    expect(triggerSource).toContain('processDueSubprocessResultDeliveries')
    expect(triggerSource).not.toContain('spawnSubprocess')
    expect(triggerSource).not.toContain('processSubprocessCancellation')
  })
})
