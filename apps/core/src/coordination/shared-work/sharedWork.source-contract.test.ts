import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const PRODUCTION_FILES = ['contracts.ts', 'eligibility.ts', 'index.ts', 'intents.ts', 'ports.ts']

function source(file: string): string {
  return readFileSync(resolve(__dirname, file), 'utf8')
}

describe('P19 shared-work foundation source boundary', () => {
  it.each(PRODUCTION_FILES)(
    '%s has no productive runtime, persistence, event, tool, or scheduler wiring',
    (file) => {
      expect(source(file)).not.toMatch(
        /from ['"][^'"]*(?:coreengine|runtime|heartbeat|events|tools|config\/database|kysely)[^'"]*['"]/i
      )
      expect(source(file)).not.toMatch(
        /insertInto|updateTable|deleteFrom|emitRuntimeEvent|registerTool/
      )
    }
  )

  it('requires an atomic row-lock and OCC repository/transaction seam', () => {
    const ports = source('ports.ts')
    expect(ports).toContain('lockTaskForAssignment')
    expect(ports).toContain('assignSelfClaimWithOcc')
    expect(ports).toContain('withSerializableTransaction')
    expect(ports).toContain('SharedWorkAtomicActionPort')
  })

  it('does not give recovery a successor employee selection field', () => {
    const contracts = source('contracts.ts')
    const intents = source('intents.ts')
    expect(contracts).toContain("readonly disposition: 'release'")
    expect(contracts).toContain("readonly disposition: 'escalate'")
    expect(`${contracts}\n${intents}`).not.toMatch(/newEmployeeId|successorEmployeeId|reassignTo/)
  })

  it('keeps discover pure and read-only rather than a semantic scheduler', () => {
    expect(source('eligibility.ts')).toContain('Deterministic filtering only')
    expect(source('eligibility.ts')).not.toMatch(
      /chooseOwner|selectEmployee|assignEmployee|scheduler/i
    )
  })
})
