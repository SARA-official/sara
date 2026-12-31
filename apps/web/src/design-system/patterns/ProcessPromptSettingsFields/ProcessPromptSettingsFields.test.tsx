import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ProcessPromptSettingsFields } from './ProcessPromptSettingsFields'

describe('ProcessPromptSettingsFields', () => {
  it('keeps B’s prompt identifiers and additional per-run field while emitting controlled edits', () => {
    const prompt = vi.fn()
    const persona = vi.fn()
    const wake = vi.fn()
    render(
      <ProcessPromptSettingsFields
        systemPromptId="proactive-system-prompt"
        systemPromptLabel="System prompt"
        systemPrompt="Stored B prompt"
        includeSaraPersona={false}
        personaLabel="Use the normal persona"
        onSystemPromptChange={prompt}
        onIncludeSaraPersonaChange={persona}
        additionalTextField={{ id: 'proactive-wake-prompt', label: 'Per-run prompt', value: '', onChange: wake }}
      />
    )
    expect(screen.getByLabelText('System prompt')).toHaveAttribute('id', 'proactive-system-prompt')
    expect(screen.getByLabelText('System prompt')).toHaveAttribute('rows', '6')
    expect(screen.getByLabelText('Per-run prompt')).toHaveAttribute('rows', '2')
    fireEvent.change(screen.getByLabelText('System prompt'), { target: { value: 'New B prompt' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Use the normal persona' }))
    fireEvent.change(screen.getByLabelText('Per-run prompt'), { target: { value: 'Wake task' } })
    expect(prompt).toHaveBeenCalledWith('New B prompt')
    expect(persona).toHaveBeenCalledWith(true)
    expect(wake).toHaveBeenCalledWith('Wake task')
  })

  it('renders only C’s two contracted fields and disables their actual controls while saving', () => {
    render(
      <ProcessPromptSettingsFields
        systemPromptLabel="C prompt"
        systemPrompt=""
        includeSaraPersona
        personaLabel="C persona"
        disabled
        onSystemPromptChange={vi.fn()}
        onIncludeSaraPersonaChange={vi.fn()}
      />
    )
    expect(screen.getAllByRole('textbox')).toHaveLength(1)
    expect(screen.getByRole('textbox')).toBeDisabled()
    expect(screen.getByRole('checkbox')).toBeDisabled()
  })
})
