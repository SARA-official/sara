import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

const CAPTURE_SOURCES = [
  'src/services/DecisionObservationService.ts',
  'src/services/ActionApprovalService.ts',
  'src/services/review-center/ReviewCenterService.ts',
]

describe('decision observation deterministic capture boundary', () => {
  it('adds no model provider, model gateway, or generation call to capture paths', () => {
    const source = CAPTURE_SOURCES.map((path) => readFileSync(path, 'utf8')).join('\n')
    for (const forbidden of [
      'OpenAI',
      'Anthropic',
      'AIService',
      'ModelGateway',
      'chat.completions',
      'responses.create',
      'generateText(',
      'generateObject(',
    ]) {
      expect(source).not.toContain(forbidden)
    }
  })

  it('keeps the SQL read contract newest-first with a deterministic tie break', () => {
    const source = readFileSync('src/services/DecisionObservationService.ts', 'utf8')
    expect(source).toContain(".where('tenant_id', '=', input.tenantId)")
    expect(source).toContain(".orderBy('occurred_at', 'desc')")
    expect(source).toContain(".orderBy('decision_id', 'desc')")
  })
})
