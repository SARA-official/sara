import { describe, expect, it } from 'vitest'

import { TOOL_BROKER_BACKGROUND_HANDOFF_SCHEMA } from '../../../toolbroker/CaseResearchBrokerService'
import { parseToolBrokerBackgroundHandoff } from './loop'

describe('Canonical-agent typed background handoff', () => {
  it('accepts only the exact runtime-owned handoff envelope', () => {
    const handoff = {
      schema: TOOL_BROKER_BACKGROUND_HANDOFF_SCHEMA,
      broker_run_id: 'broker-run-1',
      workplanner_run_id: 'planner-run-1',
      state: 'queued',
    }
    expect(
      parseToolBrokerBackgroundHandoff(JSON.stringify({ background_handoff: handoff }))
    ).toEqual(handoff)
  })

  it.each([
    'not-json',
    JSON.stringify({ background_handoff: 'queued' }),
    JSON.stringify({
      background_handoff: {
        schema: 'external.untrusted.v1',
        broker_run_id: 'broker-run-1',
        workplanner_run_id: 'planner-run-1',
        state: 'queued',
      },
    }),
    JSON.stringify({
      background_handoff: {
        schema: TOOL_BROKER_BACKGROUND_HANDOFF_SCHEMA,
        broker_run_id: 'broker-run-1',
        state: 'queued',
      },
    }),
  ])('rejects malformed or non-runtime envelopes', (value) => {
    expect(parseToolBrokerBackgroundHandoff(value)).toBeNull()
  })
})
