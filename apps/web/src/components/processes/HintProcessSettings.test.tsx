import { ACTIVE_WORKSPACE_CHANGE_EVENT } from '@/lib/active-workspace'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import { HintProcessSettings } from './HintProcessSettings'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import {
  getAiRuntimeCapabilities,
  getAiRuntimeProfiles,
  getAiRuntimeBindings,
  getAiRuntimeWorkloads,
  updateAiRuntimeProfile,
  createAiRuntimeProfile,
  updateAiRuntimeBinding,
  createAiRuntimeBinding,
} from '@/lib/api/ai-runtime'
vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => ({ user: { id: 'actor' }, loading: false }),
}))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/lib/api/current-tenant', () => ({
  getCurrentTenant: vi.fn(async () => ({ role: 'admin' })),
}))
vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  Combobox: ({ id, value, options, onValueChange, disabled }: any) => (
    <select
      id={id}
      value={value}
      disabled={disabled}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {options.map((option: any) => (
        <option key={option.value} value={option.value} disabled={option.disabled}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}))
vi.mock('@/lib/api/ai-runtime', async (original) => ({
  ...(await original<typeof import('@/lib/api/ai-runtime')>()),
  getAiRuntimeCapabilities: vi.fn(),
  getAiRuntimeProfiles: vi.fn(),
  getAiRuntimeBindings: vi.fn(),
  getAiRuntimeWorkloads: vi.fn(),
  updateAiRuntimeProfile: vi.fn(),
  createAiRuntimeProfile: vi.fn(),
  updateAiRuntimeBinding: vi.fn(),
  createAiRuntimeBinding: vi.fn(),
}))
let stored: any, workload: 'lagebild.hint_judgment' | 'lagebild.hint_semantics'
function setup(native = false) {
  workload = native ? 'lagebild.hint_judgment' : 'lagebild.hint_semantics'
  const nativeInstructions = {
    appointment_context: 'Actual appointment given full context?',
    same_event: 'Same occurrence?',
    appointment: 'Actual appointment?',
    marker: 'Marker?',
    holiday: 'Holiday?',
    related: 'Related to event?',
    faithful: 'Only transitions?',
  }
  stored = {
    id: 'dedicated-profile',
    profile_key: workload,
    provider: native ? 'typesafe' : 'tokenplan',
    protocol: native ? 'typesafe_systemone' : 'openai_chat_completions',
    model: native ? 'jev-latest' : 'tokenplan/qwen3.8-flash',
    runtime_flags: {
      retained: 'keep',
      ...(native
        ? { judgment_instructions: nativeInstructions }
        : { instructions: 'Original composition instruction' }),
    },
    tool_mode: 'none',
    max_tokens: null,
  }
  vi.mocked(getAiRuntimeProfiles).mockImplementation(async () => ({ data: [stored] }) as any)
  vi.mocked(getAiRuntimeBindings).mockResolvedValue({
    data: [
      {
        id: 'binding',
        runtime_key: workload,
        profile_id: stored.id,
        is_active: true,
        scope_type: 'global',
        condition: {},
      },
    ],
  } as any)
  vi.mocked(getAiRuntimeCapabilities).mockResolvedValue({
    data: {
      providers: [
        {
          provider: 'tokenplan',
          label: 'Token Plan',
          activeSelectable: true,
          models: [
            {
              provider: 'tokenplan',
              model: 'tokenplan/qwen3.8-flash',
              label: 'Qwen Flash',
              protocol: 'openai_chat_completions',
            },
          ],
        },
        {
          provider: 'typesafe',
          label: 'Jev',
          activeSelectable: false,
          models: [
            {
              provider: 'typesafe',
              model: 'jev-latest',
              label: 'Jev latest',
              protocol: 'typesafe_systemone',
            },
          ],
        },
      ],
    },
  } as any)
  vi.mocked(getAiRuntimeWorkloads).mockImplementation(
    async () =>
      ({
        data: {
          workloads: [
            {
              workload,
              runtime_key: workload,
              effective: {
                status: 'resolved',
                profile_id: stored.id,
                profile_key: workload,
                binding_id: 'binding',
                provider: stored.provider,
                model: stored.model,
                editor_profile: { runtime_flags: stored.runtime_flags },
              },
            },
          ],
        },
      }) as any
  )
  vi.mocked(updateAiRuntimeProfile).mockImplementation(async (_id, patch) => {
    stored = { ...stored, ...patch }
    return { data: stored }
  })
  vi.mocked(updateAiRuntimeBinding).mockResolvedValue({ data: { id: 'binding' } } as any)
}
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getCurrentTenant).mockResolvedValue({ role: 'admin' } as any)
})
afterEach(cleanup)
describe('Today process model and instructions', () => {
  it('loads Token Plan defaults without writes and saves instruction changes through the existing dedicated profile writer', async () => {
    setup()
    render(<HintProcessSettings workload={workload} />)
    await screen.findByLabelText('instructions.instructions')
    expect(screen.queryByLabelText('model')).not.toBeInTheDocument() // WorkloadModelSettings owns it.
    expect(updateAiRuntimeProfile).not.toHaveBeenCalled()
    expect(createAiRuntimeProfile).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('instructions.instructions'), {
      target: { value: 'New composition instruction' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    await waitFor(() =>
      expect(updateAiRuntimeProfile).toHaveBeenCalledWith(
        'dedicated-profile',
        expect.objectContaining({
          runtime_flags: { retained: 'keep', instructions: 'New composition instruction' },
        })
      )
    )
    expect(await screen.findByText('saved')).toBeInTheDocument()
    expect(vi.mocked(updateAiRuntimeProfile).mock.calls[0]![1]).not.toHaveProperty('model')
    expect(updateAiRuntimeBinding).not.toHaveBeenCalled()
    expect(createAiRuntimeBinding).not.toHaveBeenCalled()
  })
  it('edits the native instructions, preserving other flags', async () => {
    setup(true)
    render(<HintProcessSettings workload={workload} />)
    await screen.findByLabelText('instructions.related')
    fireEvent.change(screen.getByLabelText('instructions.related'), {
      target: { value: 'Require the actual thread context' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    await waitFor(() =>
      expect(updateAiRuntimeProfile).toHaveBeenCalledWith(
        'dedicated-profile',
        expect.objectContaining({
          runtime_flags: expect.objectContaining({
            retained: 'keep',
            judgment_instructions: expect.objectContaining({
              related: 'Require the actual thread context',
              faithful: 'Only transitions?',
            }),
          }),
        })
      )
    )
    expect(await screen.findByText('saved')).toBeInTheDocument()
  })
  it('drops the old instruction immediately on a workspace change and reads the new scope', async () => {
    setup()
    render(<HintProcessSettings workload={workload} />)
    expect(await screen.findByLabelText('instructions.instructions')).toHaveValue(
      'Original composition instruction'
    )
    stored = {
      ...stored,
      id: 'new-scope-profile',
      runtime_flags: { instructions: 'New workspace instruction' },
    }
    fireEvent(window, new Event(ACTIVE_WORKSPACE_CHANGE_EVENT))
    await waitFor(() =>
      expect(screen.getByLabelText('instructions.instructions')).toHaveValue(
        'New workspace instruction'
      )
    )
    expect(updateAiRuntimeProfile).not.toHaveBeenCalled()
  })
  it('requires a workspace admin before loading or writing runtime settings', async () => {
    setup()
    vi.mocked(getCurrentTenant).mockResolvedValue({ role: 'member' } as any)
    render(<HintProcessSettings workload={workload} />)
    expect(await screen.findByText('adminRequired')).toBeInTheDocument()
    expect(getAiRuntimeProfiles).not.toHaveBeenCalled()
    expect(updateAiRuntimeProfile).not.toHaveBeenCalled()
  })
})
