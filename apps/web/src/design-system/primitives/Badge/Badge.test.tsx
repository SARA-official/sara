import { STATUS_KEYS, STATUS_TONE } from '@sara/contracts'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { Badge, StatusBadge } from './Badge'

const expectedTone = {
  neutral: 'neutral',
  info: 'info',
  progress: 'info',
  attention: 'warning',
  success: 'success',
  danger: 'danger',
} as const

describe('StatusBadge', () => {
  it.each(STATUS_KEYS)('derives %s tone and copy from its machine key', (status) => {
    const translate = vi.fn((key: string) => `translated:${key}`)
    render(<StatusBadge status={status} translate={translate} />)
    expect(screen.getByRole('status')).toHaveAttribute(
      'data-tone',
      expectedTone[STATUS_TONE[status]]
    )
    expect(translate).toHaveBeenCalledWith(expect.stringMatching(/^status\./), status)
  })

  it('renders a non-colour icon cue and allows a long German label to wrap', () => {
    render(
      <StatusBadge
        status="completed_with_warnings"
        translate={() => 'Abgeschlossen mit Warnungen und zusätzlichen Hinweisen'}
      />
    )
    expect(screen.getByRole('status').querySelector('[data-state-shape]')).toBeInTheDocument()
    expect(screen.getByText(/Abgeschlossen mit Warnungen/)).toBeInTheDocument()
  })

  it.each([
    ['backlog', 'lucide-clock'],
    ['todo', 'lucide-clock'],
    ['in_progress', 'lucide-loader2'],
    ['review', 'lucide-alert-triangle'],
    ['done', 'lucide-check-circle2'],
  ] as const)('renders the semantic SaraIcon for the %s task status', (status, iconClass) => {
    const { container } = render(<StatusBadge status={status} translate={() => status} />)

    expect(container.querySelector(`.sara-icon.${iconClass}`)).toBeInTheDocument()
  })

  it('falls back to a neutral raw key and warns in development', () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    render(<StatusBadge status="future_status" translate={() => ''} />)
    expect(screen.getByRole('status')).toHaveAttribute('data-tone', 'neutral')
    expect(screen.getByRole('status')).toHaveTextContent('future_status')
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('future_status'))
    warning.mockRestore()
  })
})

describe('Badge icon', () => {
  it('shows the tone glyph by default and omits it with icon={false}', () => {
    const { container, rerender } = render(<Badge>Name</Badge>)
    expect(container.querySelector('[data-state-shape]')).toBeInTheDocument()
    rerender(<Badge icon={false}>Name</Badge>)
    expect(container.querySelector('[data-state-shape]')).not.toBeInTheDocument()
    expect(screen.getByText('Name')).toBeInTheDocument()
  })
})
