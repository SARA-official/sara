import { beforeEach, describe, expect, it, vi } from 'vitest'

const core = vi.hoisted(() => ({
  progress: {} as Record<string, any>,
  patches: [] as Array<Record<string, any>>,
  keyPosts: [] as Array<Record<string, any>>,
  keyResponses: [] as Array<{ status: number; body: unknown }>,
  // What the chat picker gets: the workspace's models and what a new chat would use.
  presets: { status: 200, body: { models: [] } as unknown },
  confirms: [] as Array<Record<string, any>>,
  confirmError: undefined as string | undefined,
  sent: [] as Array<{ key: string; body: Record<string, any> }>,
  streamError: undefined as string | undefined,
  calls: [] as string[],
  // Holds the connection status back, the slowest read of the setup.
  statusGate: undefined as Promise<void> | undefined,
}))
vi.mock('@/lib/chat-queries', () => ({
  streamChatCompletion: async (input: { onDone: () => void; onError: (m: string, d: { code: string }) => void }) => {
    if (core.streamError) input.onError('failed', { code: core.streamError })
    else {
      core.progress.first_answer_ready = true
      core.progress.first_answer_message_id = 'greeting'
      input.onDone()
    }
    return () => undefined
  },
}))

vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => '' }))
vi.mock('@/lib/api/ai-usage-accounting', () => ({
  AIUsageAccountingRequestError: class extends Error {},
  getAIBudgetPolicy: async () => ({ active: { day: null } }),
  changeAIBudgetPolicy: async () => undefined,
}))
vi.mock('@/lib/api/ai-runtime', () => ({ getAiRuntimeCapabilities: async () => ({ data: { providers: [] } }) }))
vi.mock('@/lib/api/integrations', () => ({
  getIntegrationsStatus: async () => Object.fromEntries(['google', 'microsoft', 'imap'].map(id => [id, { status_access: 'available' }])),
}))
vi.mock('@/lib/auth-utils', () => ({
  getAuthHeaders: async () => ({}),
  // A small Core: it stores decisions the way the real one does.
  authFetch: async (path: string, init: RequestInit = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const answer = (data: unknown, status = 200) => new Response(JSON.stringify({ data }), { status })
    core.calls.push(path)
    if (path === '/api/integrations/status?view=onboarding') await core.statusGate
    if (path === '/api/onboarding/state' && init.method === 'PATCH') {
      core.patches.push(body)
      if (body.reopen_skipped) {
        core.progress.decisions = Object.fromEntries(Object.entries(core.progress.decisions).filter(([, value]) => value !== 'skipped'))
      }
      Object.assign(core.progress.decisions, body.decisions)
      if ('credential_id' in body) core.progress.credential_id = body.credential_id
      return answer({ decisions: core.progress.decisions })
    }
    if (path === '/api/onboarding/state') return answer(structuredClone(core.progress))
    if (path === '/api/user/api-keys' && init.method === 'POST') {
      core.keyPosts.push(body)
      const next = core.keyResponses.shift()
      return next ? new Response(JSON.stringify(next.body), { status: next.status }) : answer({ id: 'key-1' })
    }
    if (path.startsWith('/api/onboarding/decision-model')) return answer({ configured: false, needs_credential: true, model: null, effective_model: null })
    if (path.startsWith('/api/user/supported-providers')) return answer([{ value: 'openai', label: 'OpenAI' }])
    if (path === '/api/onboarding/state/thread') {
      core.progress.thread_id = 'thread'
      return answer({})
    }
    if (path === '/api/onboarding/state/confirm') {
      core.confirms.push(body)
      if (core.confirmError) return new Response(JSON.stringify({ error: { code: core.confirmError } }), { status: 409 })
      return answer({ thread_id: 'thread', message: { idempotency_key: 'onboarding-first:thread', content: 'Fabian', ...body } })
    }
    if (path.startsWith('/api/chat/threads/')) {
      if (init.method !== 'POST') return new Response('[]')
      core.sent.push({ key: (init.headers as Record<string, string>)['idempotency-key'], body })
      return new Response(JSON.stringify({ id: 'message-1' }))
    }
    if (path.startsWith('/api/user/available-models')) {
      return new Response(JSON.stringify({ code: 'MODEL_DISCOVERY_UNAVAILABLE', reason: 'key_rejected' }), { status: 500 })
    }
    if (path.startsWith('/api/chat/engine-presets')) {
      return new Response(JSON.stringify(core.presets.body), { status: core.presets.status })
    }
    if (path.startsWith('/api/integrations')) return new Response('{}', { status: 404 })
    return answer({})
  },
}))

import { createSaasWelcomeCapability } from './welcome-saas-capability'

const signal = new AbortController().signal
const answered = {
  eligible: true, status: 'in_progress', thread_id: 'thread', onboarding_locale: 'de', name_saved: true,
  first_answer_ready: true, first_answer_message_id: 'greeting',
}

async function walk(progress: Record<string, unknown>) {
  core.progress = { ...answered, decisions: {}, ...progress }
  const capability = createSaasWelcomeCapability()
  let snapshot = await capability.load(signal)
  const seen = [snapshot.state.step]
  while (snapshot.state.step !== 'complete') {
    snapshot = await capability.run({ type: 'skip', step: snapshot.state.step as never }, snapshot, signal)
    seen.push(snapshot.state.step)
  }
  return seen
}

beforeEach(() => {
  core.patches = []; core.keyPosts = []; core.keyResponses = []
  core.calls = []; core.statusGate = undefined
  core.confirms = []; core.sent = []; core.confirmError = undefined; core.streamError = undefined
  core.presets = { status: 200, body: { models: [] } }
  window.history.replaceState(null, '', '/welcome')
})

describe('signed-in setup', () => {
  it('walks the self-hosted order when Core names that flow', async () => {
    expect(await walk({ flow: 'foss', can_manage_models: true })).toEqual([
      'connections', 'decision-model', 'background-model', 'website', 'profile-photo', 'complete',
    ])
  })

  it('walks the hosted order for an admin', async () => {
    expect(await walk({ flow: 'saas', can_manage_models: true })).toEqual([
      'connections', 'decision-model', 'website', 'profile-photo', 'background-model', 'complete',
    ])
  })

  it('walks the hosted order for an invited member', async () => {
    expect(await walk({ flow: 'saas', can_manage_models: false })).toEqual(['connections', 'website', 'profile-photo', 'complete'])
  })

  it('keeps skipped steps skipped after a reload', async () => {
    core.progress = { ...answered, flow: 'saas', can_manage_models: true, decisions: { connections: 'skipped', decision_model: 'skipped' } }
    expect((await createSaasWelcomeCapability().load(signal)).state.step).toBe('website')
    expect((await createSaasWelcomeCapability().load(signal)).state.step).toBe('website')
    expect(core.patches).toEqual([])
  })

  it('offers skipped steps again when the person comes back on purpose, once', async () => {
    core.progress = { ...answered, flow: 'saas', can_manage_models: true, decisions: { connections: 'skipped', decision_model: 'accepted' } }
    window.history.replaceState(null, '', '/welcome?resume=1&returnUrl=%2Ftoday')
    const capability = createSaasWelcomeCapability()
    expect((await capability.load(signal)).state.step).toBe('connections')
    expect(window.location.search).toBe('?returnUrl=%2Ftoday')
    core.progress.decisions.connections = 'skipped'
    expect((await capability.load(signal)).state.step).toBe('website')
  })

  it('asks a member without any model to see the admin, never for a key', async () => {
    core.progress = { ...answered, first_answer_ready: false, flow: 'saas', can_manage_models: false, decisions: {} }
    const { state } = await createSaasWelcomeCapability().load(signal)
    expect(state).toMatchObject({ status: 'ask-admin', providers: [], canLeave: true })
  })

  it('says that the key was refused and replaces exactly that key on the next try', async () => {
    core.progress = { ...answered, first_answer_ready: false, flow: 'saas', can_manage_models: true, credential_id: 'key-1', decisions: {} }
    const capability = createSaasWelcomeCapability()
    const snapshot = await capability.load(signal)
    expect(snapshot.state).toMatchObject({ status: 'model-not-ready', problem: 'key' })

    core.keyResponses = [{ status: 409, body: { code: 'tenant_api_key_name_conflict', existing: { id: 'key-1' } } }]
    const action = { type: 'connect-main-model', providerId: 'openai', apiKey: 'second-try', budgetUsd: '25' } as const
    await capability.run(action, snapshot, signal)
    expect(core.keyPosts.map(post => post.replace_existing)).toEqual([undefined, true])

    core.keyPosts = []
    core.keyResponses = [{ status: 409, body: { code: 'tenant_api_key_name_conflict', existing: { id: 'somebody-elses' } } }]
    await expect(capability.run(action, snapshot, signal)).rejects.toThrow('tenant_api_key_name_conflict')
    expect(core.keyPosts).toHaveLength(1)
  })
})

const workspace = (models = ['first', 'workspace-model'], effective = 'workspace-model') => ({
  status: 200,
  body: {
    models: models.map(model => ({ model, label: model.toUpperCase(), provider: 'anthropic' })),
    chat_settings: { effective_selection: { model: effective, effort: 'xhigh' }, controls: { effort: { options: [] } } },
  },
})
const unanswered = {
  ...answered, thread_id: null, first_answer_ready: false, first_answer_message_id: null,
  flow: 'saas', can_manage_models: false, decisions: {},
}

describe('an invited member whose workspace has a model', () => {
  beforeEach(() => {
    core.progress = structuredClone(unanswered)
    core.presets = workspace()
  })

  it('is greeted with the model and effort a new chat uses, not asked for one', async () => {
    const capability = createSaasWelcomeCapability()
    const snapshot = await capability.load(signal)
    expect(snapshot.state).toMatchObject({ step: 'greeting', greetingModel: { id: 'workspace-model', effort: 'xhigh' } })
    expect(core.sent).toEqual([])

    const greeted = await capability.run({ type: 'greet' }, snapshot, signal)
    expect(core.confirms).toEqual([{ model: 'workspace-model', effort: 'xhigh' }])
    expect(core.sent.map(message => message.key)).toEqual(['onboarding-first:thread'])
    expect(greeted.state).toMatchObject({
      step: 'connections', answersWith: { afterTurnId: 'greeting', model: 'WORKSPACE-MODEL', canChange: true },
    })
  })

  it('is not told about changing it where there is only one model', async () => {
    core.presets = workspace(['workspace-model'])
    core.progress = { ...structuredClone(answered), flow: 'saas', can_manage_models: false, decisions: {} }
    expect((await createSaasWelcomeCapability().load(signal)).state.answersWith).toMatchObject({ canChange: false })
  })

  it('leaves the choice with an admin', async () => {
    core.progress.can_manage_models = true
    const { state } = await createSaasWelcomeCapability().load(signal)
    expect(state.step).toBe('select-model')
    expect(state.greetingModel).toBeUndefined()
  })

  it('retries the failed greeting without a second one', async () => {
    const capability = createSaasWelcomeCapability()
    const snapshot = await capability.load(signal)
    core.streamError = 'AI_BUDGET_EXCEEDED'
    await expect(capability.run({ type: 'greet' }, snapshot, signal)).rejects.toThrow('AI_BUDGET_EXCEEDED')

    core.streamError = undefined
    core.progress.failed_first_turn_id = 'turn-1'
    const greeted = await capability.run({ type: 'greet', again: true }, snapshot, signal)
    expect(core.confirms[1]).toMatchObject({ retry_of_turn_id: 'turn-1' })
    expect(new Set(core.sent.map(message => message.key))).toEqual(new Set(['onboarding-first:thread']))
    expect(greeted.state.step).toBe('connections')

    // A second tab that still waits reads the answer instead of writing another one.
    core.sent = []
    await capability.run({ type: 'greet', again: true }, snapshot, signal)
    expect(core.sent).toEqual([])
  })

  it('goes on when another tab answered first', async () => {
    const capability = createSaasWelcomeCapability()
    const snapshot = await capability.load(signal)
    core.confirmError = 'ONBOARDING_FIRST_ANSWER_READY'
    core.progress.first_answer_ready = true
    core.progress.first_answer_message_id = 'greeting'
    expect((await capability.run({ type: 'greet' }, snapshot, signal)).state.step).toBe('connections')
  })

  it('is sent to the admin when the model is gone', async () => {
    const capability = createSaasWelcomeCapability()
    const snapshot = await capability.load(signal)
    core.confirmError = 'CHAT_MODEL_UNAVAILABLE'
    core.presets = workspace(['first'])
    expect((await capability.run({ type: 'greet' }, snapshot, signal)).state).toMatchObject({ step: 'greeting', status: 'ask-admin' })
  })

  it('can try again when the workspace model could not be read', async () => {
    core.presets = { status: 500, body: {} }
    const capability = createSaasWelcomeCapability()
    const snapshot = await capability.load(signal)
    expect(snapshot.state).toMatchObject({ step: 'greeting', status: 'model-not-ready' })

    core.presets = workspace()
    expect((await capability.run({ type: 'greet', again: true }, snapshot, signal)).state.step).toBe('connections')
  })
})

describe('what a step waits for', () => {
  it('asks for the name after the onboarding state alone', async () => {
    core.progress = { ...unanswered, name_saved: false }
    const snapshot = await createSaasWelcomeCapability().load(signal)
    expect(snapshot.state.step).toBe('name')
    expect(core.calls).toEqual(['/api/onboarding/state'])
  })

  it('shows the greeting and the mailbox question before the connection status is there', async () => {
    let open = () => undefined as void
    core.statusGate = new Promise<void>(resolve => { open = resolve })
    core.progress = { ...answered, flow: 'saas', can_manage_models: false, decisions: {} }
    const quick = await createSaasWelcomeCapability().load(signal)
    expect(quick.state).toMatchObject({ step: 'connections', cardLoading: true })
    open()
    const full = await quick.rest!
    expect(full.state).toMatchObject({ step: 'connections', cardLoading: false })
    expect(full.state.connections).toBeDefined()
  })

  it('does not read the connection status for a step that does not show it', async () => {
    core.progress = { ...answered, flow: 'saas', can_manage_models: true, decisions: { connections: 'skipped', decision_model: 'skipped' } }
    const snapshot = await createSaasWelcomeCapability().load(signal)
    expect(snapshot.state.step).toBe('website')
    expect(snapshot.rest).toBeUndefined()
    expect(core.calls.filter(path => path.startsWith('/api/integrations'))).toEqual([])
  })

  it('confirms the model an admin connected before the greeting, and only for an admin', async () => {
    core.presets = workspace()
    core.progress = { ...answered, flow: 'saas', can_manage_models: true, decisions: {}, main_model: 'first' }
    const { state } = await createSaasWelcomeCapability().load(signal)
    expect(state.connectedModel).toEqual({ label: 'FIRST', beforeTurnId: 'greeting' })
    expect(state.answersWith).toBeUndefined()

    core.progress.can_manage_models = false
    expect((await createSaasWelcomeCapability().load(signal)).state.connectedModel).toBeUndefined()
  })
})
