import { describe, expect, it } from 'vitest'
vi.mock('../../../config/env', () => ({
  env: new Proxy({ SARA_CORE_API_ONLY: true }, { get: (target, key) => target[key as keyof typeof target] ?? false }),
  workerQueueGateValues: ['asset_extract'],
  heartbeatLaneGateValues: ['email'],
  preparedAdvanceWorkLaneGateValues: ['email'],
  DEMO_ASSET_PROCESSING_TENANT_ID: '00000000-0000-4000-8000-000000000001',
}))
vi.mock('../runtime/loopToolSupport', () => ({ isMutatingTool: (name: string) => name === 'presentation_revise' }))
import { isMutatingTool } from '../runtime/loopToolSupport'
import { getCanonicalAgentToolRegistryEntry } from './registry'
import { exposedToolSchemas, presentationReviseSchema } from './schemas'

describe('presentation_revise registration', () => {
  it('is one actor-scoped Chat mutation with an exact artifact and optional template key', () => {
    const entry = getCanonicalAgentToolRegistryEntry('presentation_revise')
    expect(entry.scopes).toEqual(['chat'])
    expect(entry.handlerKind).toBe('canonical_agent_native')
    expect(entry.coreEngineIntent).toBeUndefined()
    expect(entry.schema).toBe(presentationReviseSchema)
    expect(exposedToolSchemas.presentation_revise).toBe(presentationReviseSchema)
    expect(isMutatingTool('presentation_revise')).toBe(true)
    expect(presentationReviseSchema.safeParse({ artifact_id: 'art_1', instruction: 'Folie 3 kürzer' }).success).toBe(true)
    expect(presentationReviseSchema.safeParse({ artifact_id: 'art_1', instruction: 'Titel ändern in Plan', template: 'minutes' }).success).toBe(true)
    expect(presentationReviseSchema.safeParse({ artifact_id: 'art_1', instruction: 'x', owner_user_id: 'spoof' }).success).toBe(false)
  })
})
