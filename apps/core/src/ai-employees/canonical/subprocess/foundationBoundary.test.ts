import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const foundationSources = ['contracts.ts', 'policy.ts', 'state.ts', 'validation.ts', 'index.ts']

describe('P10 subprocess foundation source boundary', () => {
  it('remains a pure domain with no productive runtime, mailbox, registry, or persistence wiring', () => {
    const source = foundationSources
      .map((file) => readFileSync(join(__dirname, file), 'utf8'))
      .join('\n')

    expect(source).not.toMatch(
      /coreengine|AgentSessionService|Heartbeat|emitRuntimeEvent|\/runtime|mailbox|\/registry/i
    )
    expect(source).not.toMatch(/getDatabase|insertInto|updateTable|deleteFrom|executeQuery/)
  })
})
