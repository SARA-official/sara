import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import {
  createAiRuntimeBinding, createAiRuntimeProfile, getAiRuntimeBindings, getAiRuntimeCapabilities,
  getAiRuntimeProfiles, getAiRuntimeWorkloads, updateAiRuntimeBinding, updateAiRuntimeProfile,
} from '@/lib/api/ai-runtime'
import { WorkloadModelSettings } from './WorkloadModelSettings'

vi.mock('next-intl', () => ({
  useFormatter: () => ({ dateTime: (value: Date) => value.toISOString() }),
  useTranslations: () => Object.assign((key: string) => key, { has: () => false, rich: (key: string) => key }),
}))
vi.mock('@/lib/api/current-tenant', () => ({ getCurrentTenant: vi.fn() }))
vi.mock('@/design-system', async (importOriginal) => {
  const select = ({ id, label, value, options, onValueChange, disabled }: any) => (
    <select id={id} aria-label={label} value={value ?? ''} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}>
      {options.map((option: any) => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
    </select>
  )
  return { ...(await importOriginal<typeof import('@/design-system')>()), Combobox: select, OptionSelect: select }
})
vi.mock('@/lib/api/ai-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/ai-runtime')>()),
  getAiRuntimeCapabilities: vi.fn(), getAiRuntimeProfiles: vi.fn(), getAiRuntimeBindings: vi.fn(), getAiRuntimeWorkloads: vi.fn(),
  updateAiRuntimeProfile: vi.fn(), createAiRuntimeProfile: vi.fn(), updateAiRuntimeBinding: vi.fn(), createAiRuntimeBinding: vi.fn(),
}))

const deepseek = 'tokenplan/deepseek-v4.1-flash-1214'
const flash = 'tokenplan/qwen3.8-flash'
const off = { thinking_enabled: false, reasoning_enabled: false, reasoning_effort: null, thinking_config: {} }
const on = { ...off, thinking_enabled: true, reasoning_enabled: true }

/** A small stand-in for Core: profiles and bindings are stored, the projection follows from them. */
let profiles: any[]
let bindings: any[]
const text = (model: string, label: string) => ({
  provider: 'tokenplan', protocol: 'openai_chat_completions', model, label, supportsThinking: true, supportsReasoning: true,
  supportedThinkingModes: ['enabled', 'disabled'],
  thinkingLevels: [{ level: 'low', param: 'reasoning_effort', value: 'low' }],
})

function effective(runtimeKey: string, inheritedThinking = on) {
  const own = bindings.find((item) => item.runtime_key === runtimeKey && item.is_active)
  const binding = own ?? bindings.find((item) => item.runtime_key === 'global.default')
  const profile = profiles.find((item) => item.id === binding.profile_id)
  const { thinking_enabled, reasoning_enabled, reasoning_effort, thinking_config } = profile
  return {
    status: 'resolved', profile_id: profile.id, profile_key: profile.profile_key, binding_id: binding.id,
    provider: profile.provider, model: profile.model, warnings: [], resolution_trace: [],
    source: own ? 'runtime_profile_binding' : 'workspace_default',
    thinking: own ? { thinking_enabled, reasoning_enabled, reasoning_effort, thinking_config } : inheritedThinking,
  }
}

const stored = (key: string) => {
  const profile = profiles.find((item) => item.profile_key === key)
  return { ...effective('global.default'), profile_id: profile.id, profile_key: key, model: profile.model,
    binding_id: null, source: 'stored_profile' }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getCurrentTenant).mockResolvedValue({ role: 'admin' } as any)
  profiles = [{ id: 'standard', profile_key: 'default.fast_chat', provider: 'tokenplan', model: deepseek,
    protocol: 'openai_chat_completions', ...on, temperature: null, max_tokens: null, top_p: null, tool_mode: 'auto',
    response_format: {}, runtime_flags: {}, capability: text(deepseek, 'DeepSeek') },
  { id: 'chat', profile_key: 'chat_preset.auto', provider: 'tokenplan', model: deepseek,
    protocol: 'openai_chat_completions', ...on, temperature: null, max_tokens: null, top_p: null, tool_mode: 'auto',
    response_format: {}, runtime_flags: {}, capability: text(deepseek, 'DeepSeek') },
  { id: 'jev', profile_key: 'canonical_agent.tool_intent_normalizer', provider: 'typesafe', model: 'jev-latest',
    protocol: 'typesafe_systemone', ...off, temperature: null, max_tokens: null, top_p: null, tool_mode: 'none',
    response_format: {}, runtime_flags: {} }]
  bindings = [
    { id: 'b-default', runtime_key: 'global.default', profile_id: 'standard', is_active: true, scope_type: 'global', condition: {} },
    { id: 'b-chat', runtime_key: 'canonical_agent.chat', profile_id: 'standard', is_active: true, scope_type: 'global', condition: {} },
    { id: 'b-jev', runtime_key: 'canonical_agent.tool_intent_normalizer', profile_id: 'jev', is_active: true, scope_type: 'global', condition: {} },
  ]
  vi.mocked(getAiRuntimeCapabilities).mockImplementation(async () => ({ data: { models: [], providers: [
    { provider: 'tokenplan', label: 'Token Plan', activeSelectable: true, protocols: [], models: [text(deepseek, 'DeepSeek'), text(flash, 'Qwen')] },
    { provider: 'typesafe', label: 'Jev', activeSelectable: false, protocols: [], models: [
      { provider: 'typesafe', protocol: 'typesafe_systemone', model: 'jev-latest', label: 'Jev latest' }] },
  ], embedding_models: [{ provider: 'openai', model: 'text-embedding-3-small', label: 'Small' }] } }) as any)
  vi.mocked(getAiRuntimeProfiles).mockImplementation(async () => ({ data: [...profiles] }))
  vi.mocked(getAiRuntimeBindings).mockImplementation(async () => ({ data: [...bindings] }))
  vi.mocked(getAiRuntimeWorkloads).mockImplementation(async () => ({ data: {
    catalog_version: 'fixture',
    workspace_default: { runtime_key: 'global.default', effective: effective('global.default'), followers: ['chat.title'] },
    workloads: [
      { workload: 'chat.title', runtime_key: 'chat.title', model_kind: 'text', default_max_tokens: 40, shared_with: [], effective: effective('chat.title', off as any) },
      { workload: 'chat.primary', runtime_key: 'canonical_agent.chat', setting_profile_key: 'chat_preset.auto', model_kind: 'text', default_max_tokens: null, shared_with: [], effective: stored('chat_preset.auto'),
        configured_route: 'token_plan', last_call: { provider: 'qwen', model: 'qwen3.8-flash', route: 'token_plan', at: '2026-12-29T17:00:00.000Z', fallback_from: 'deepseek-v4.1-flash-1214' } },
      { workload: 'chat.companion', runtime_key: 'chat.companion', follows: 'chat.primary', model_kind: 'text', default_max_tokens: null, shared_with: [], effective: stored('chat_preset.auto'), credential_missing: true },
      { workload: 'chat.memory_pass', runtime_key: 'canonical_agent.chat', model_kind: 'text', default_max_tokens: null, shared_with: ['agent.execution'], effective: effective('canonical_agent.chat') },
      { workload: 'knowledge.generation', runtime_key: 'knowledge.generation', model_kind: 'text', thinking_locked: 'off', default_max_tokens: null, shared_with: [], effective: effective('knowledge.generation') },
      { workload: 'chat.tool_intent_normalizer', runtime_key: 'canonical_agent.tool_intent_normalizer', model_kind: 'judgment', default_max_tokens: null, shared_with: [], effective: effective('canonical_agent.tool_intent_normalizer') },
    ],
  } }) as any)
  vi.mocked(updateAiRuntimeProfile).mockImplementation(async (id, patch) => {
    profiles = profiles.map((item) => (item.id === id ? { ...item, ...patch } : item))
    return { data: profiles.find((item) => item.id === id) }
  })
  vi.mocked(createAiRuntimeProfile).mockImplementation(async (input) => {
    const profile = { ...input, id: `new-${input.profile_key}` } as any
    profiles = [...profiles, profile]
    return { data: profile }
  })
  vi.mocked(createAiRuntimeBinding).mockImplementation(async (input) => {
    bindings = [...bindings, { ...input, id: `b-${input.runtime_key}` }]
    return { data: bindings.at(-1) }
  })
  vi.mocked(updateAiRuntimeBinding).mockImplementation(async (id, patch) => {
    bindings = bindings.map((item) => (item.id === id ? { ...item, ...patch } : item))
    return { data: bindings.find((item) => item.id === id) }
  })
})
afterEach(cleanup)

const open = (workload: string) => render(<WorkloadModelSettings workload={workload} name="Name" />)
const saveNow = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'save' }))
  await screen.findByText('saved')
}

describe('WorkloadModelSettings', () => {
  it('shows what applies without writing, then gives the work its own setting and leaves the default alone', async () => {
    open('chat.title')
    expect(await screen.findByLabelText('model')).toHaveValue(deepseek)
    expect(screen.getByLabelText('thinking')).toHaveValue('off')
    expect(screen.getByText('followsDefault')).toBeInTheDocument()
    for (const writer of [updateAiRuntimeProfile, createAiRuntimeProfile, updateAiRuntimeBinding, createAiRuntimeBinding])
      expect(writer).not.toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('model'), { target: { value: flash } })
    fireEvent.change(screen.getByLabelText('thinking'), { target: { value: 'low' } })
    expect(screen.getByText('thinkingCounts')).toBeInTheDocument()
    await saveNow()

    expect(createAiRuntimeProfile).toHaveBeenCalledWith(expect.objectContaining({ profile_key: 'chat.title', label: 'Name',
      model: flash, thinking_enabled: true, reasoning_enabled: true, reasoning_effort: 'low' }))
    expect(createAiRuntimeBinding).toHaveBeenCalledWith(expect.objectContaining({ runtime_key: 'chat.title', scope_type: 'global' }))
    expect(updateAiRuntimeProfile).not.toHaveBeenCalled()
    expect(profiles.find((item) => item.id === 'standard')).toMatchObject({ model: deepseek, thinking_enabled: true })
  })

  it('never edits a profile that other work uses too', async () => {
    open('chat.memory_pass')
    fireEvent.change(await screen.findByLabelText('model'), { target: { value: flash } })
    await saveNow()
    expect(updateAiRuntimeProfile).not.toHaveBeenCalled()
    expect(updateAiRuntimeBinding).toHaveBeenCalledWith('b-chat', { profile_id: 'new-canonical_agent.chat', is_active: true })
    expect(screen.getByText('sharedWith')).toBeInTheDocument()
  })

  it('edits the very profile the chat reads, and creates no binding that nothing would read', async () => {
    open('chat.primary')
    fireEvent.change(await screen.findByLabelText('model'), { target: { value: flash } })
    expect(screen.queryByText('advanced')).not.toBeInTheDocument()
    await saveNow()
    expect(updateAiRuntimeProfile).toHaveBeenCalledWith('chat', expect.objectContaining({ model: flash }))
    expect(vi.mocked(updateAiRuntimeProfile).mock.calls[0]![1]).not.toHaveProperty('temperature')
    for (const writer of [createAiRuntimeProfile, updateAiRuntimeBinding, createAiRuntimeBinding])
      expect(writer).not.toHaveBeenCalled()
    expect(profiles.find((item) => item.id === 'standard')).toMatchObject({ model: deepseek })
  })

  it('shows the last call with a fallback model, and gives the companion a setting of its own', async () => {
    const view = open('chat.primary')
    expect(await screen.findByText('lastCallFallback')).toBeInTheDocument()
    view.unmount()
    open('chat.companion')
    expect(await screen.findByText('followsWork')).toBeInTheDocument()
    expect(screen.getByText('credentialMissing')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('model'), { target: { value: flash } })
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    await waitFor(() => expect(createAiRuntimeBinding).toHaveBeenCalledWith(expect.objectContaining({ runtime_key: 'chat.companion' })))
    expect(createAiRuntimeProfile).toHaveBeenCalledWith(expect.objectContaining({ profile_key: 'chat.companion', model: flash }))
    expect(updateAiRuntimeProfile).not.toHaveBeenCalled()
  })

  it('changes the default model in place, for all that follow it', async () => {
    open('global.default')
    expect(await screen.findByText('followers')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('thinking'), { target: { value: 'off' } })
    await saveNow()
    expect(updateAiRuntimeProfile).toHaveBeenCalledWith('standard', expect.objectContaining({ model: deepseek, thinking_enabled: false }))
    expect(createAiRuntimeProfile).not.toHaveBeenCalled()
  })

  it('offers only models that can do the work', async () => {
    open('chat.tool_intent_normalizer')
    const picker = await screen.findByLabelText('model')
    expect([...picker.querySelectorAll('option')].map((item) => item.value)).toEqual(['jev-latest'])
    expect(screen.queryByLabelText('thinking')).not.toBeInTheDocument()
  })

  it('clears the text settings of a row that held a text model before', async () => {
    profiles = profiles.map((item) => item.id === 'jev' ? { ...item, provider: 'deepseek', model: 'deepseek-v4-flash',
      protocol: 'deepseek_chat_completions', temperature: 0, response_format: { type: 'json_object' } } : item)
    open('chat.tool_intent_normalizer')
    fireEvent.change(await screen.findByLabelText('model'), { target: { value: 'jev-latest' } })
    await saveNow()
    expect(updateAiRuntimeProfile).toHaveBeenCalledWith('jev', expect.objectContaining({ provider: 'typesafe', model: 'jev-latest',
      temperature: null, response_format: {}, tool_mode: 'none', thinking_enabled: false }))
  })

  it('says when thinking is fixed instead of offering a switch without effect', async () => {
    open('knowledge.generation')
    expect(await screen.findByText('thinkingLocked')).toBeInTheDocument()
    expect(screen.queryByLabelText('thinking')).not.toBeInTheDocument()
  })

  it('reports a setting that another binding overrides', async () => {
    open('chat.title')
    fireEvent.change(await screen.findByLabelText('model'), { target: { value: flash } })
    vi.mocked(createAiRuntimeBinding).mockResolvedValue({ data: {} as any })
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    await waitFor(() => expect(screen.getByText('overridden')).toBeInTheDocument())
    expect(screen.queryByText('saved')).not.toBeInTheDocument()
  })

  it('lets only a workspace admin read or change it', async () => {
    vi.mocked(getCurrentTenant).mockResolvedValue({ role: 'member' } as any)
    open('chat.title')
    expect(await screen.findByText('adminRequired')).toBeInTheDocument()
    expect(getAiRuntimeProfiles).not.toHaveBeenCalled()
  })
})
