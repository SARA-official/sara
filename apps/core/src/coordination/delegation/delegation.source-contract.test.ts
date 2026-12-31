import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const PRODUCTION_FILES = [
  'contracts.ts',
  'foundation.ts',
  'index.ts',
  'policy.ts',
  'ports.ts',
  'request.ts',
]

function source(file: string): string {
  return readFileSync(resolve(__dirname, file), 'utf8')
}

describe('P17 employee delegation foundation source boundary', () => {
  it.each(PRODUCTION_FILES)(
    '%s has no productive runtime, CoreEngine, persistence, event, or tool wiring',
    (file) => {
      expect(source(file)).not.toMatch(
        /from ['"][^'"]*(?:coreengine|runtime|heartbeat|events|tools|mailbox|subprocess|config\/database|kysely)[^'"]*['"]/i
      )
      expect(source(file)).not.toMatch(/insertInto|updateTable|deleteFrom|emitRuntimeEvent/)
    }
  )

  it('keeps mailbox communication separate from delegation authority', () => {
    const contracts = source('contracts.ts')
    expect(contracts).toContain('Communication is deliberately absent')
    expect(contracts).not.toMatch(/MailboxSendPayload|messageBody|conversationId/)
  })

  it('uses only canonical task and ai_chore work objects', () => {
    const contracts = source('contracts.ts')
    expect(contracts).toContain("type DelegatedWorkObjectType = 'task' | 'ai_chore'")
    expect(contracts).not.toMatch(/delegated_task|team_task|coordination_task/)
  })

  it('exposes active registry and history source ports without persistence ownership', () => {
    const ports = source('ports.ts')
    expect(ports).toContain('ActiveTeamRegistryEligibilityPort')
    expect(ports).toContain('ExistingDelegationSourcePort')
    expect(ports).not.toMatch(/Repository|insert|update|delete/)
  })
})
