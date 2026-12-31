import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('CoreEngine spine guardrails', () => {
  it('does not import coordinator runtimes/services directly', () => {
    const coreEnginePath = join(process.cwd(), 'src/coreengine/coreEngine.ts')
    const source = readFileSync(coreEnginePath, 'utf8')

    const bannedImports = [
      'AutomationService',
      'AgenticEngineService',
      'WorkflowRuntimeService',
      '../services/AutomationService',
      '../services/AgenticEngineService',
      '../services/WorkflowRuntimeService',
    ]

    for (const banned of bannedImports) {
      expect(source).not.toContain(banned)
    }
  })
})
