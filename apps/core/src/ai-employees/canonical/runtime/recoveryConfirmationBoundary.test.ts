import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const service = readFileSync(join(__dirname, '../../../services/AgentSessionService.ts'), 'utf8')
const recovery = readFileSync(join(__dirname, 'stepRecovery.ts'), 'utf8')

describe('per-step structured recovery confirmation', () => {
  it('deduplicates recovery asks by exact run, step, and tool call rather than session', () => {
    expect(service).toContain('recovery?.run_id === params.recovery?.runId')
    expect(service).toContain('recovery?.step_id === params.recovery?.stepId')
    expect(service).toContain('candidate.tool_call_id === params.toolCallId')
    expect(recovery).not.toContain('if (openAsks.length > 0) return null')
    expect(recovery).toContain('for (const error of plan.sideEffectUnknownErrors)')
  })

  it('accepts only the two structured choices and forbids prose fallback', () => {
    expect(service).toContain("params.answer !== 'confirm_completed'")
    expect(service).toContain("params.answer !== 'confirm_not_executed'")
    expect(service).toContain('prose is not a recovery confirmation')
    const proseResolver = service.slice(
      service.indexOf('async resolveAsksFromTaskComment'),
      service.indexOf('async resolveStepRecoveryConfirmation')
    )
    expect(proseResolver).toContain('sara.step-recovery.confirmation.v1')
  })
})
