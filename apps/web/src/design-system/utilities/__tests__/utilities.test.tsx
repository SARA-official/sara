import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { cn } from '../cn'
import { useAccessibleName, type UseAccessibleNameOptions } from '../useAccessibleName'

function AccessibleNameProbe(props: UseAccessibleNameOptions) {
  const accessibleName = useAccessibleName(props)
  return <output>{accessibleName}</output>
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('cn', () => {
  it('merges consumer classes last with Tailwind conflict resolution', () => {
    expect(cn('px-2 text-sm', 'custom-class px-4 text-lg')).toBe('custom-class px-4 text-lg')
  })
})

describe('useAccessibleName', () => {
  it('prefers an explicit label, then aria-label', () => {
    const { rerender } = render(
      <AccessibleNameProbe label="Explicit" ariaLabel="ARIA" resolvedTranslation="Translated" />
    )
    expect(screen.getByText('Explicit')).toBeInTheDocument()

    rerender(<AccessibleNameProbe ariaLabel="ARIA" resolvedTranslation="Translated" />)
    expect(screen.getByText('ARIA')).toBeInTheDocument()
  })

  it('accepts an already-resolved translation', () => {
    render(<AccessibleNameProbe translationKey="actions.save" resolvedTranslation="Save" />)

    expect(screen.getByText('Save')).toBeInTheDocument()
  })

  it('accepts an injected resolver without importing catalogue internals', () => {
    const resolver = vi.fn((key: string) => (key === 'actions.save' ? 'Save' : undefined))
    render(<AccessibleNameProbe translationKey="actions.save" resolveTranslation={resolver} />)

    expect(screen.getByText('Save')).toBeInTheDocument()
    expect(resolver).toHaveBeenCalledWith('actions.save')
  })

  it('warns and returns no empty accessible name when resolution fails', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { container } = render(<AccessibleNameProbe context="toolbar action" />)

    expect(container.querySelector('output')).toBeEmptyDOMElement()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('toolbar action'))
  })
})
