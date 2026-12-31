import { describe, expect, it, vi } from 'vitest'
// Keep Store first: preloading the planner would mask the production import cycle.
import { EvidenceResearchStore } from './EvidenceResearchStore'
import { WorkPlannerService } from './WorkPlannerService'

vi.hoisted(() => { process.env.SARA_RUNTIME_ENVIRONMENT = 'dev' })

describe('Research store entry point', () => {
  it('loads the canonical store before the planner without a circular initialization failure', () => {
    expect(typeof WorkPlannerService).toBe('function')
    expect(new EvidenceResearchStore({} as never)).toBeInstanceOf(EvidenceResearchStore)
  })
})
