import type { ReactNode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ACTIVE_WORKSPACE_CHANGE_EVENT } from '@/lib/active-workspace'
import { TodayEditorialSettingsError, type TodayEditorialSettingsEnvelope } from '@/lib/api/today-editorial'
import { TodayEditorialPromptSettings } from './TodayEditorialSettings'

const api = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn(), error: vi.fn(), confirmation: vi.fn() }))
vi.mock('next-intl', () => ({
  useTranslations: () => translate,
}))
function translate(key: string) { return key }
vi.mock('@/lib/api/today-editorial', async (original) => ({
  ...(await original<typeof import('@/lib/api/today-editorial')>()),
  getTodayEditorialSettings: api.get,
  updateTodayEditorialSettings: api.update,
}))
vi.mock('@/lib/toast', () => ({ toast: { error: api.error, confirmation: api.confirmation } }))
vi.mock('./ProcessCard', () => ({ Field: ({ children }: { children: ReactNode }) => children }))

function envelope(revision = 4, prompt = 'Stored prompt', persona = true, importance = ''): TodayEditorialSettingsEnvelope {
  return {
    default_system_prompt: 'Default prompt',
    settings: { prompt_mode: 'append', preparation_from: '06:00', preparation_to: '07:00', system_prompt: prompt, include_sara_persona: persona, config_revision: revision, owner_importance_text: importance },
    defaults: { preparation_from: '06:00', preparation_to: '07:00', system_prompt: 'Default prompt', include_sara_persona: true },
    limits: { system_prompt_bytes: 32000, owner_importance_text_chars: 8192 },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  api.get.mockResolvedValue(envelope())
  api.update.mockResolvedValue(envelope(5, 'Edited prompt'))
})

describe('Today editorial prompt settings', () => {
  it('loads without writes and sends only edited fields with the stored revision', async () => {
    render(<TodayEditorialPromptSettings />)
    const prompt = await screen.findByRole('textbox', { name: 'systemPrompt' })
    expect(api.update).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'savePrompt' })).toBeDisabled()
    fireEvent.change(prompt, { target: { value: 'Edited prompt' } })
    fireEvent.click(screen.getByRole('button', { name: 'savePrompt' }))
    await waitFor(() => expect(api.update).toHaveBeenCalledWith(4, { system_prompt: 'Edited prompt' }, expect.any(AbortSignal)))
    await waitFor(() => expect(api.confirmation).toHaveBeenCalled())
    expect(screen.getByRole('button', { name: 'savePrompt' })).toBeDisabled()
  })

  it('preserves the edited prompt on CAS conflict and adopts concurrent changes to an untouched checkbox', async () => {
    api.get.mockResolvedValueOnce(envelope()).mockResolvedValueOnce(envelope(8, 'Concurrent prompt', false))
    api.update.mockRejectedValueOnce(new TodayEditorialSettingsError(409, 'SYSTEM_C_SETTINGS_STALE_REVISION'))
    api.update.mockResolvedValueOnce(envelope(9, 'My prompt', false))
    render(<TodayEditorialPromptSettings />)
    fireEvent.change(await screen.findByRole('textbox', { name: 'systemPrompt' }), { target: { value: 'My prompt' } })
    fireEvent.click(screen.getByRole('button', { name: 'savePrompt' }))
    await waitFor(() => expect(api.error).toHaveBeenCalledWith({ title: 'promptConflict' }))
    expect(screen.getByRole('textbox', { name: 'systemPrompt' })).toHaveValue('My prompt')
    expect(screen.getByRole('checkbox')).not.toBeChecked()
    expect(screen.queryByText('promptConflict')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'savePrompt' }))
    await waitFor(() => expect(api.update).toHaveBeenLastCalledWith(8, { system_prompt: 'My prompt' }, expect.any(AbortSignal)))
  })

  it('allows the contracted empty prompt with the normal persona switched off', async () => {
    api.update.mockResolvedValueOnce(envelope(5, '', false))
    render(<TodayEditorialPromptSettings />)
    fireEvent.change(await screen.findByRole('textbox', { name: 'systemPrompt' }), { target: { value: '' } })
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'savePrompt' }))
    await waitFor(() => expect(api.update).toHaveBeenCalledWith(
      4, { system_prompt: '', include_sara_persona: false }, expect.any(AbortSignal)
    ))
  })

  it('counts UTF-8 bytes without trimming or truncating the owner’s text', async () => {
    api.get.mockResolvedValue(envelope(0, '', false))
    render(<TodayEditorialPromptSettings />)
    const value = 'ä'.repeat(16001)
    fireEvent.change(await screen.findByRole('textbox', { name: 'systemPrompt' }), { target: { value } })
    fireEvent.click(screen.getByRole('button', { name: 'savePrompt' }))
    expect(api.update).not.toHaveBeenCalled()
    expect(api.error).toHaveBeenCalledWith({ title: 'promptTooLong' })
    expect(screen.getByRole('textbox', { name: 'systemPrompt' })).toHaveValue(value)
  })

  it('aborts an in-flight save on workspace change and ignores its late response', async () => {
    let resolveSave!: (value: TodayEditorialSettingsEnvelope) => void
    api.update.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve }))
    api.get.mockResolvedValueOnce(envelope()).mockResolvedValueOnce(envelope(2, 'Other workspace', false))
    render(<TodayEditorialPromptSettings />)
    fireEvent.change(await screen.findByRole('textbox', { name: 'systemPrompt' }), { target: { value: 'Old workspace draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'savePrompt' }))
    const signal = api.update.mock.calls[0][2] as AbortSignal
    act(() => { window.dispatchEvent(new Event(ACTIVE_WORKSPACE_CHANGE_EVENT)) })
    expect(signal.aborted).toBe(true)
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'systemPrompt' })).toHaveValue('Other workspace'))
    await act(async () => { resolveSave(envelope(5, 'Old workspace draft')) })
    expect(screen.getByRole('textbox', { name: 'systemPrompt' })).toHaveValue('Other workspace')
    expect(api.confirmation).not.toHaveBeenCalled()
  })
  it('preserves importance through a stale save and requires an explicit resubmit', async () => {
    api.get.mockResolvedValueOnce(envelope()).mockResolvedValueOnce(envelope(8, 'Concurrent prompt', false, 'Concurrent importance'))
    api.update.mockRejectedValueOnce(new TodayEditorialSettingsError(409, 'SYSTEM_C_SETTINGS_STALE_REVISION'))
    api.update.mockResolvedValueOnce(envelope(9, 'Concurrent prompt', false, ' My importance '))
    render(<TodayEditorialPromptSettings />)
    fireEvent.change(await screen.findByRole('textbox', { name: 'ownerImportanceText' }), { target: { value: ' My importance ' } })
    fireEvent.click(screen.getByRole('button', { name: 'savePrompt' }))
    await waitFor(() => expect(api.error).toHaveBeenCalledWith({ title: 'promptConflict' }))
    expect(api.update).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('textbox', { name: 'ownerImportanceText' })).toHaveValue(' My importance ')
    expect(screen.getByRole('textbox', { name: 'systemPrompt' })).toHaveValue('Concurrent prompt')
    fireEvent.click(screen.getByRole('button', { name: 'savePrompt' }))
    await waitFor(() => expect(api.update).toHaveBeenLastCalledWith(8, { owner_importance_text: ' My importance ' }, expect.any(AbortSignal)))
  })

  it('counts importance in JS code units without truncating, and accepts exactly 8192', async () => {
    render(<TodayEditorialPromptSettings />)
    const input = await screen.findByRole('textbox', { name: 'ownerImportanceText' })
    const atLimit = '😀'.repeat(4096)
    fireEvent.change(input, { target: { value: atLimit + 'x' } })
    fireEvent.click(screen.getByRole('button', { name: 'savePrompt' }))
    expect(api.update).not.toHaveBeenCalled()
    expect(api.error).toHaveBeenCalledWith({ title: 'ownerImportanceTooLong' })
    expect(input).toHaveValue(atLimit + 'x')
    fireEvent.change(input, { target: { value: atLimit } })
    fireEvent.click(screen.getByRole('button', { name: 'savePrompt' }))
    await waitFor(() => expect(api.update).toHaveBeenCalledWith(4, { owner_importance_text: atLimit }, expect.any(AbortSignal)))
  })

  it('omits initial whitespace importance when saving the prompt', async () => {
    render(<TodayEditorialPromptSettings />)
    fireEvent.change(await screen.findByRole('textbox', { name: 'ownerImportanceText' }), { target: { value: '  ' } })
    expect(screen.getByRole('button', { name: 'savePrompt' })).toBeDisabled()
    fireEvent.change(screen.getByRole('textbox', { name: 'systemPrompt' }), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'savePrompt' }))
    await waitFor(() => expect(api.update).toHaveBeenCalledWith(4, { system_prompt: '' }, expect.any(AbortSignal)))
  })

  it('rejects clearing an existing statement and never includes unchanged importance in a prompt replacement', async () => {
    api.get.mockResolvedValue(envelope(4, 'Stored prompt', true, 'Existing statement'))
    render(<TodayEditorialPromptSettings />)
    const input = await screen.findByRole('textbox', { name: 'ownerImportanceText' })
    fireEvent.change(input, { target: { value: ' ' } })
    fireEvent.click(screen.getByRole('button', { name: 'savePrompt' }))
    expect(api.update).not.toHaveBeenCalled()
    expect(api.error).toHaveBeenCalledWith({ title: 'ownerImportanceCannotClear' })
    fireEvent.change(input, { target: { value: 'Existing statement' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'systemPrompt' }), { target: { value: 'Default prompt' } })
    fireEvent.click(screen.getByRole('button', { name: 'savePrompt' }))
    await waitFor(() => expect(api.update).toHaveBeenCalledWith(4, { system_prompt: 'Default prompt' }, expect.any(AbortSignal)))
  })

  it('never displays an unreadable statement as an empty successful read', async () => {
    api.get.mockRejectedValueOnce(new TodayEditorialSettingsError(503, 'OWNER_STATEMENT_CURRENT_UNAVAILABLE'))
    render(<TodayEditorialPromptSettings />)
    await waitFor(() => expect(api.error).toHaveBeenCalledWith({ title: 'ownerImportanceUnavailable' }))
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(api.confirmation).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'promptReload' }))
    expect(await screen.findByRole('textbox', { name: 'ownerImportanceText' })).toHaveValue('')
  })

  it.each([400, 503])('keeps the importance draft after a %s response', async (status) => {
    api.update.mockRejectedValueOnce(new TodayEditorialSettingsError(status,
      status === 503 ? 'OWNER_STATEMENT_CURRENT_UNAVAILABLE' : 'OWNER_STATEMENT_TEXT_REQUIRED_MAX_8192'))
    render(<TodayEditorialPromptSettings />)
    fireEvent.change(await screen.findByRole('textbox', { name: 'ownerImportanceText' }), { target: { value: 'My statement' } })
    fireEvent.click(screen.getByRole('button', { name: 'savePrompt' }))
    await waitFor(() => expect(api.error).toHaveBeenCalledWith({ title: status === 503 ? 'ownerImportanceUnavailable' : 'ownerImportanceInvalid' }))
    expect(screen.getByRole('textbox', { name: 'ownerImportanceText' })).toHaveValue('My statement')
    expect(api.confirmation).not.toHaveBeenCalled()
  })

})
