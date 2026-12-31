import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const coreRoot = join(__dirname, '..')
const tick = readFileSync(join(coreRoot, 'heartbeat/tickJob.ts'), 'utf8')
const legacy = readFileSync(join(__dirname, 'AiEmployeeChatRunRecoveryService.ts'), 'utf8')

describe('P06 and legacy chat recovery ordering', () => {
  it('runs canonical P06 recovery/reentry before legacy chat recovery', () => {
    const p06 = tick.indexOf('processAiEmployeeRuntimeReentry({ limit: 50 })')
    const legacyRecovery = tick.indexOf('recoverStuckChatRuns()')
    expect(p06).toBeGreaterThanOrEqual(0)
    expect(legacyRecovery).toBeGreaterThan(p06)
  })

  it('fails closed for open or recovery-blocked durable step state in every legacy lane', () => {
    expect(legacy).toContain('hasOpenDurableStepRecoveryState')
    expect(legacy).toContain(".where('status', 'in', ['running', 'unknown'])")
    expect(legacy).toContain("decision_state?.startsWith('recovery_blocked')")
    expect(legacy.match(/await hasOpenDurableStepRecoveryState\(/g)?.length).toBe(3)
  })

  it('does not add a chat ask surface while guarding recovery', () => {
    expect(legacy).not.toContain('createAsk(')
    expect(legacy).not.toContain('person_question_ask')
  })
})
