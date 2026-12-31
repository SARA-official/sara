import { describe, expect, it } from 'vitest'

import { normalizeActionLogAgentSource } from './writeActionLog'

describe('normalizeActionLogAgentSource', () => {
  it('keeps agent source when an agent id is available', () => {
    expect(
      normalizeActionLogAgentSource({
        source: 'agent',
        principalType: 'agent',
        principalId: 'agent-1',
      })
    ).toEqual({
      source: 'agent',
      agentId: 'agent-1',
    })
  })

  it('normalizes agent source to ui for human-triggered logs without an agent id', () => {
    expect(
      normalizeActionLogAgentSource({
        source: 'agent',
        principalType: 'human',
        principalId: 'user-1',
        explicitAgentId: null,
      })
    ).toEqual({
      source: 'ui',
      agentId: null,
    })
  })
})
