import { render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it } from 'vitest'
import {
  BoardFieldPropertyIcon,
  BoardFieldPropertyValue,
  getBoardOptionColorChoice,
  type BoardFieldPropertyDefinition,
} from '../BoardFieldPropertyValue'

const messages = {
  boards: {
    detail: { value: { empty: 'No value', yes: 'Yes', no: 'No', hours: '{hours} h' } },
    options: { marker: { archived: '(archived)', unknown: '(unknown option)' } },
  },
}

function renderValue(
  field: BoardFieldPropertyDefinition,
  value: Parameters<typeof BoardFieldPropertyValue>[0]['value'],
  userLabel?: string | null,
  unknownUserLabel = 'User unavailable'
) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <BoardFieldPropertyValue
        field={field}
        value={value}
        userLabel={userLabel}
        unknownUserLabel={unknownUserLabel}
      />
    </NextIntlClientProvider>
  )
}

function field(
  field_type: BoardFieldPropertyDefinition['field_type'],
  options: readonly {
    key: string
    label: string
    color: string | null
    archived_at: string | null
  }[] = []
): BoardFieldPropertyDefinition {
  return { field_type, options } as BoardFieldPropertyDefinition
}

describe('Board field property presentation', () => {
  it('shows a resolved User label and never prints an unresolved profile id', () => {
    const profileId = '99999999-9999-4999-8999-999999999999'
    const resolved = renderValue(field('user'), { text: profileId }, 'Ada Lovelace')
    expect(resolved.getByText('Ada Lovelace')).toBeInTheDocument()
    resolved.unmount()

    renderValue(field('user'), { text: profileId })
    expect(screen.queryByText(profileId)).not.toBeInTheDocument()
    expect(screen.getByText('User unavailable')).toBeInTheDocument()
    expect(screen.queryByText('No value')).not.toBeInTheDocument()
  })

  it('renders select values as option-coloured chips and preserves archived or unknown markers', () => {
    renderValue(
      field('multi_select', [
        { key: 'ready', label: 'Ready', color: '#25865a', archived_at: null },
        { key: 'later', label: 'Later', color: '#df9e24', archived_at: '2026-01-01T00:00:00Z' },
      ]),
      { option_keys: ['ready', 'later', 'missing'] }
    )

    const ready = screen.getByText('Ready').closest('[data-option-key]')!
    expect(ready).toHaveAttribute('data-option-state', 'live')
    expect(ready).toHaveStyle({ '--board-option-color': '#25865a' })
    expect(screen.getByText('(archived)')).toBeInTheDocument()
    expect(screen.getByText('missing').closest('[data-option-state="unknown"]')).toBeInTheDocument()
    expect(screen.getByText('(unknown option)')).toBeInTheDocument()
  })

  it('leaves missing option colors to the CSS design-token fallback', () => {
    renderValue(
      field('select', [{ key: 'neutral', label: 'Neutral', color: null, archived_at: null }]),
      { option_key: 'neutral' }
    )

    const chip = screen.getByText('Neutral').closest<HTMLElement>('[data-option-key]')!
    expect(chip.style.getPropertyValue('--board-option-color')).toBe('')
  })

  it('resolves named option colors through the shared SARA token class', () => {
    renderValue(
      field('select', [{ key: 'ready', label: 'Ready', color: 'green', archived_at: null }]),
      { option_key: 'ready' }
    )

    const chip = screen.getByText('Ready').closest<HTMLElement>('[data-option-key]')!
    expect(chip).toHaveAttribute('data-option-color', 'green')
    expect(chip.classList.contains(getBoardOptionColorChoice('green')!.className)).toBe(true)
    expect(chip.style.getPropertyValue('--board-option-color')).toBe('')
  })

  it('uses a disabled real checkbox for stored boolean values', () => {
    renderValue(field('checkbox'), { boolean: true })

    expect(screen.getByRole('checkbox', { name: 'Yes' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Yes' })).toBeDisabled()
  })

  it('maps field type icons through the semantic SaraIcon registry', () => {
    render(<BoardFieldPropertyIcon fieldType="number" />)

    expect(document.querySelector('svg')).toHaveClass('lucide-hash')
  })
})
