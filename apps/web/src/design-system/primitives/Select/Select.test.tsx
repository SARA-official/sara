import { readFileSync } from 'node:fs'
import path from 'node:path'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from './Select'
import { SelectPreview } from './Select.preview'

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  })
})

function Example({ onValueChange }: { onValueChange?: (value: string) => void }) {
  return (
    <Select defaultValue="draft" onValueChange={onValueChange}>
      <SelectTrigger aria-label="Status">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          <SelectLabel>Workflow</SelectLabel>
          <SelectItem value="draft">Draft</SelectItem>
          <SelectItem value="review">Review</SelectItem>
          <SelectItem value="approved">Approved</SelectItem>
        </SelectGroup>
        <SelectSeparator />
      </SelectContent>
    </Select>
  )
}

describe('Select', () => {
  it('opens by keyboard and selects through Radix type-ahead', async () => {
    const onValueChange = vi.fn()
    const user = userEvent.setup()
    render(<Example onValueChange={onValueChange} />)
    const trigger = screen.getByRole('combobox', { name: 'Status' })
    trigger.focus()

    await user.keyboard('{ArrowDown}')
    expect(await screen.findByRole('listbox')).toBeInTheDocument()
    await user.keyboard('r{Enter}')

    expect(onValueChange).toHaveBeenCalledWith('review')
    expect(trigger).toHaveTextContent('Review')
  })

  it('makes loading non-interactive and gives it visual precedence', () => {
    render(
      <Select loading invalid disabled>
        <SelectTrigger aria-label="Status">
          <SelectValue placeholder="Choose status" />
        </SelectTrigger>
      </Select>
    )
    const trigger = screen.getByRole('combobox', { name: 'Status' })
    expect(trigger).toBeDisabled()
    expect(trigger).toHaveAttribute('aria-busy', 'true')
    expect(trigger).toHaveAttribute('aria-invalid', 'true')
    expect(trigger).toHaveAttribute('data-loading', 'true')
    expect(trigger.querySelector('[data-state-shape="loading:spinner"]')).toBeInTheDocument()
    expect(trigger.querySelector('[data-state-shape="invalid:icon"]')).not.toBeInTheDocument()
    expect(trigger.closest('[data-visual-state]')).toHaveAttribute('data-visual-state', 'loading')
  })

  it('marks invalid and disabled states without relying only on colour', () => {
    const { rerender } = render(
      <Select invalid>
        <SelectTrigger aria-label="Status" aria-describedby="status-error">
          <SelectValue placeholder="Choose status" />
        </SelectTrigger>
      </Select>
    )
    let trigger = screen.getByRole('combobox', { name: 'Status' })
    expect(trigger).toHaveAttribute('aria-invalid', 'true')
    expect(trigger.querySelector('[data-state-shape="invalid:icon"]')).toBeInTheDocument()

    rerender(
      <Select disabled>
        <SelectTrigger aria-label="Status">
          <SelectValue placeholder="Choose status" />
        </SelectTrigger>
      </Select>
    )
    trigger = screen.getByRole('combobox', { name: 'Status' })
    expect(trigger).toBeDisabled()
    expect(trigger.closest('[data-visual-state]')).toHaveAttribute('data-visual-state', 'disabled')
  })

  it('forwards refs, data-testid, and consumer classes', async () => {
    const rootRef = createRef<HTMLSpanElement>()
    const triggerRef = createRef<HTMLButtonElement>()
    const contentRef = createRef<HTMLDivElement>()
    render(
      <Select
        ref={rootRef}
        defaultValue="draft"
        defaultOpen
        className="root-consumer"
        data-testid="root"
      >
        <SelectTrigger ref={triggerRef} className="trigger-consumer" data-testid="trigger">
          <SelectValue />
        </SelectTrigger>
        <SelectContent ref={contentRef} className="content-consumer" data-testid="content">
          <SelectItem value="draft">Draft</SelectItem>
        </SelectContent>
      </Select>
    )

    expect(rootRef.current).toBe(screen.getByTestId('root'))
    expect(rootRef.current?.className.split(' ').at(-1)).toBe('root-consumer')
    expect(triggerRef.current?.className.split(' ').at(-1)).toBe('trigger-consumer')
    expect(await screen.findByTestId('content')).toBe(contentRef.current)
    expect(contentRef.current?.className.split(' ').at(-1)).toBe('content-consumer')
  })

  it('renders the UI-002 guidance and every state through copy props', () => {
    const { container } = render(
      <SelectPreview
        accessibleLabel="Workflow status"
        disabledLabel="Disabled workflow status"
        errorMode
        groupLabel="Workflow"
        guidance="Use only for a deterministic set of ten or fewer options."
        invalidDescription="A status is required."
        invalidDescriptionId="status-error"
        loadingLabel="Loading workflow status"
        options={[{ value: 'draft', label: 'Draft' }]}
        placeholder="Choose status"
        sizeLabels={{ xs: 'Extra small', sm: 'Small', md: 'Medium', lg: 'Large' }}
        stateLabels={{
          default: 'Default',
          disabled: 'Disabled',
          loading: 'Loading',
          invalid: 'Invalid',
        }}
      />
    )
    expect(
      screen.getByText('Use only for a deterministic set of ten or fewer options.')
    ).toBeInTheDocument()
    expect(screen.getAllByRole('combobox')).toHaveLength(8)
    expect(
      Array.from(container.querySelectorAll('[data-preview-select-size]')).map((element) =>
        element.getAttribute('data-preview-select-size')
      )
    ).toEqual(['xs', 'sm', 'md', 'lg'])
    expect(
      Array.from(container.querySelectorAll('[data-preview-select-state]')).map((element) =>
        element.getAttribute('data-preview-select-state')
      )
    ).toEqual(['default', 'invalid', 'disabled', 'loading'])
    expect(container.querySelector('[data-preview-select-mode-state]')).toHaveAttribute(
      'data-preview-select-mode-state',
      'invalid'
    )
    expect(screen.getByRole('alert')).toHaveTextContent('A status is required.')
    expect(screen.getByRole('combobox', { name: 'Loading workflow status' })).toHaveAttribute(
      'aria-busy',
      'true'
    )
  })

  it('pads the trigger with fixed space tokens, never scaled by density', () => {
    const css = readFileSync(path.resolve(process.cwd(), 'src/design-system/primitives/Select/Select.module.css'), 'utf8')
    expect(css).not.toContain('density-factor')
    for (const [size, token] of [['sizeXs', 'space-2'], ['sizeSm', 'space-3'], ['sizeMd', 'space-3'], ['sizeLg', 'space-4']]) {
      expect(css).toMatch(new RegExp(`\\.${size}\\s*\\{[^}]*padding-inline:\\s*var\\(--sara-${token}\\)`))
    }
  })

  it('marks an empty trigger, so its placeholder reads muted', () => {
    render(<Select><SelectTrigger aria-label="Status"><SelectValue placeholder="Choose" /></SelectTrigger><SelectContent><SelectItem value="a">A</SelectItem></SelectContent></Select>)
    expect(screen.getByRole('combobox', { name: 'Status' })).toHaveAttribute('data-placeholder')
    const css = readFileSync(path.resolve(process.cwd(), 'src/design-system/primitives/Select/Select.module.css'), 'utf8')
    expect(css).toMatch(/\.trigger\[data-placeholder\] \.triggerValue\s*\{[^}]*--sara-color-text-muted/)
  })

  it('fill makes the trigger take the full cell width; default stays content-sized', () => {
    render(
      <>
        <Select value="a"><SelectTrigger aria-label="filled" fill size="xs"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="a">A</SelectItem></SelectContent></Select>
        <Select value="a"><SelectTrigger aria-label="natural" size="xs"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="a">A</SelectItem></SelectContent></Select>
      </>
    )
    expect(screen.getByRole('combobox', { name: 'filled' }).className).toMatch(/triggerFill/)
    expect(screen.getByRole('combobox', { name: 'natural' }).className).not.toMatch(/triggerFill/)
  })
})
