import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const PRODUCTION_FILES = [
  'circuitBreaker.ts',
  'completion.ts',
  'contracts.ts',
  'idle.ts',
  'index.ts',
  'ports.ts',
  'review.ts',
]

function source(file: string): string {
  return readFileSync(resolve(__dirname, file), 'utf8')
}

describe('P18 completion/review/idle foundation source boundary', () => {
  it.each(PRODUCTION_FILES)(
    '%s has no productive runtime, CoreEngine, persistence, event, or tool wiring',
    (file) => {
      expect(source(file)).not.toMatch(
        /from ['"][^'"]*(?:coreengine|runtime|heartbeat|events|tools|mailbox|subprocess|config\/database|kysely)[^'"]*['"]/i
      )
      expect(source(file)).not.toMatch(/insertInto|updateTable|deleteFrom|emitRuntimeEvent|enqueue/)
    }
  )

  it('keeps existing review and required/incorporated sources behind typed read ports', () => {
    const ports = source('ports.ts')
    expect(ports).toContain('ExistingReviewSourcePort')
    expect(ports).toContain('RequiredAndIncorporatedSourcePort')
    expect(ports).toContain('loadPersistedIncorporationEvidence')
    expect(ports).not.toMatch(/Repository|createReview|saveReview|insert|update|delete/)
  })

  it('does not define a canonical review table or productive event/tool surface', () => {
    const sourceBundle = PRODUCTION_FILES.map(source).join('\n')
    expect(sourceBundle).not.toMatch(/CREATE TABLE|agent_work_review|team_review_request\s*:/i)
    expect(sourceBundle).not.toMatch(/emit|registerTool|executeAction/)
  })

  it('marks idle evaluation as mutation-free in every result contract', () => {
    expect(source('contracts.ts')).toContain("readonly stateMutation: 'none'")
    expect(source('idle.ts')).not.toMatch(/(?:status|state)\s*=(?!=)|\.push\([^)]*event/i)
  })

  it('never uses locale-sensitive ordering for durable blocker lists or fingerprints', () => {
    expect(source('completion.ts')).not.toContain('localeCompare')
    expect(source('idle.ts')).not.toContain('localeCompare')
    expect(source('completion.ts')).toContain(
      'leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0'
    )
  })
})
