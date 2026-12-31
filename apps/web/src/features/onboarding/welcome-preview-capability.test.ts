import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WelcomeConnections } from './model'

const reads = vi.hoisted(() => ({
  models: undefined as unknown as () => Promise<unknown>,
  connections: undefined as unknown as () => Promise<unknown>,
}))
vi.mock('./welcome-preview-data', () => ({
  readScriptedWelcomePreviewData: () => reads.models(),
  readWorkspaceWelcomePreviewData: () => reads.models(),
}))
vi.mock('./welcome-connections', () => ({ readWelcomeConnections: () => reads.connections() }))

import { createWelcomePreviewCapability } from './welcome-preview-capability'

const signal = new AbortController().signal
const model = { id: 'sonnet', label: 'Claude Sonnet', providerLabel: 'Anthropic', supportedEfforts: [] }
const data = { providers: [{ id: 'anthropic', label: 'Anthropic' }], modelsByProvider: new Map([['anthropic', [model]]]), backgroundModels: [] }
const never = () => new Promise<never>(() => undefined)
const connections: WelcomeConnections = { available: ['google'], mailbox: 'pending', calendar: 'pending' }

beforeEach(() => {
  reads.models = async () => data
  reads.connections = async () => connections
})

async function toConnections(mode: 'saas' | 'foss' = 'saas') {
  const capability = createWelcomePreviewCapability(mode, 'scripted', 'de')
  let snapshot = await capability.load(signal)
  snapshot = await capability.run({ type: 'set-name', name: 'Fabian' }, snapshot, signal)
  expect(snapshot.state).toMatchObject({ step: 'connect-model', providers: data.providers })
  snapshot = await capability.run({ type: 'connect-main-model', providerId: 'anthropic', budgetUsd: '25' }, snapshot, signal)
  snapshot = await capability.run({ type: 'confirm-main-model', modelId: 'sonnet', budgetUsd: '25' }, snapshot, signal)
  if (mode === 'saas') return snapshot
  expect(snapshot.state.step).toBe('create-owner')
  return capability.run({ type: 'create-owner', name: 'Fabian', email: 'fabian@example.test', password: 'unused' }, snapshot, signal)
}

describe('the preview', () => {
  it('asks for the name while everything else is still being read', async () => {
    reads.models = never
    reads.connections = never
    const snapshot = await createWelcomePreviewCapability('foss', 'scripted', 'de').load(signal)
    expect(snapshot.state).toMatchObject({ step: 'name', turns: [] })
  })

  it('waits for the connection status only at its step', async () => {
    let arrive = (_: WelcomeConnections) => undefined as void
    reads.connections = () => new Promise<WelcomeConnections>(resolve => { arrive = resolve })
    const quick = await toConnections()
    expect(quick.state).toMatchObject({ step: 'connections', cardLoading: true })
    arrive(connections)
    expect((await quick.rest!).state).toMatchObject({ cardLoading: false, connections })
  })

  it('has the card at once when the status came in the meantime', async () => {
    expect((await toConnections()).state).toMatchObject({ step: 'connections', cardLoading: false, connections })
  })

  it('goes on after the first account of a self-hosted SARA without asking for a mail', async () => {
    const snapshot = await toConnections('foss')
    expect(snapshot.state).toMatchObject({ step: 'connections', canLeave: true, connections })
    expect(snapshot.handoff).toBeUndefined()
  })

  it('reports a failed read where the models are needed and reads again', async () => {
    reads.models = async () => { throw new Error('WELCOME_STATE_UNAVAILABLE') }
    const capability = createWelcomePreviewCapability('saas', 'scripted', 'de')
    const snapshot = await capability.load(signal)
    await expect(capability.run({ type: 'set-name', name: 'Fabian' }, snapshot, signal)).rejects.toThrow('WELCOME_STATE_UNAVAILABLE')
    reads.models = async () => data
    expect((await capability.run({ type: 'set-name', name: 'Fabian' }, snapshot, signal)).state.step).toBe('connect-model')
  })
})
