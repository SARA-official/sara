import React from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.mock('next-intl', () => ({ useLocale: () => 'de', useTranslations: () => (key: string) => key }))
vi.mock('@/design-system', () => ({
  Button: ({ icon, iconOnly, children, className, variant, size, tone, ...props }: any) => (
    <button {...props} data-tone={tone} className={className} data-variant={variant} data-size={size} data-icon={icon} data-icon-only={iconOnly ? 'true' : undefined}>
      {children}
    </button>
  ),
  Card: ({ children }: any) => <div>{children}</div>,
  AlertDialog: ({ children }: any) => <>{children}</>,
  AlertDialogContent: () => null,
  SectionHeading: ({ title, aside }: any) => <header>{title}{aside}</header>,
  Tooltip: ({ children }: any) => <>{children}</>,
  TooltipTrigger: ({ children }: any) => <>{children}</>,
  TooltipContent: ({ children }: any) => <span data-tooltip>{children}</span>,
  TooltipProvider: ({ children }: any) => <>{children}</>,
}))
vi.mock('./StandInfo', () => ({ StandInfo: () => null }))
vi.mock('@/lib/api/memory-inspection', () => ({
  isMemoryObjectType: () => true,
  retractMemorySubjectUnit: vi.fn(),
}))
import { LearnedSection } from './LearnedSection'

afterEach(cleanup)
const withSubject = {
  id: 'a', text: 'Fakt A', source: 'Mail', unit_id: 'u1',
  metadata: { record_type: null, primary_entity_type: 'contact', primary_entity_id: 'c1', language: null, content_source: 'atomic' as const },
}
const legacy = { id: 'b', text: 'Fakt B', source: 'Mail' }
const renderRows = (rows: any[]) =>
  render(<QueryClientProvider client={new QueryClient()}><LearnedSection id="learned" rows={rows} /></QueryClientProvider>)
const rowOf = (text: string) => screen.getByText(text).closest('div')!.parentElement!

describe('G1 learned rows: icon buttons', () => {
  it('four icon-only actions per row, named for screen readers, with tooltip, in Fabian\'s order and icons', () => {
    renderRows([withSubject])
    const buttons = Array.from(rowOf('Fakt A').querySelectorAll('button'))
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'learned.confirm', 'learned.correct', 'learned.retract', 'learned.hide',
    ])
    expect(buttons.map((b) => b.getAttribute('data-icon'))).toEqual([
      'action.approve', 'action.edit', 'action.delete', 'action.hideContext',
    ])
    expect(buttons.every((b) => b.getAttribute('data-icon-only') === 'true')).toBe(true)
    expect(buttons.map((b) => b.textContent)).toEqual(['', '', '', ''])
    expect(rowOf('Fakt A').querySelectorAll('[data-tooltip]')).toHaveLength(4)
  })

  it('canonical variants, one size, no local class on the buttons', () => {
    renderRows([withSubject])
    const btns = Array.from(rowOf('Fakt A').querySelectorAll('button'))
    expect(btns.map((b) => b.getAttribute('data-variant'))).toEqual(['primary', 'secondary', 'ghost', 'ghost'])
    expect(new Set(btns.map((b) => b.getAttribute('data-size')))).toEqual(new Set(['md']))
    expect(btns.map((b) => b.getAttribute('data-tone'))).toEqual(['success', 'amber', 'alert', 'amber'])
    expect(btns.every((b) => !b.className)).toBe(true)
  })

  it('a row without a wiki subject has no retract action (never a delete)', () => {
    renderRows([legacy])
    const labels = Array.from(rowOf('Fakt B').querySelectorAll('button')).map((b) => b.getAttribute('aria-label'))
    expect(labels).toEqual(['learned.confirm', 'learned.correct', 'learned.hide'])
    expect(document.body.textContent).not.toMatch(/delete|löschen/i)
  })

  it('confirm is a pressed toggle, draws no status text, and is undone by pressing again', () => {
    renderRows([withSubject])
    const row = rowOf('Fakt A')
    fireEvent.click(row.querySelector('button')!)
    const pressed = row.querySelector('button')!
    expect(pressed.getAttribute('aria-pressed')).toBe('true')
    expect(pressed.getAttribute('aria-label')).toBe('learned.undo')
    expect(document.body.textContent).not.toContain('learned.confirmed')
    fireEvent.click(pressed)
    expect(row.querySelector('button')!.getAttribute('aria-pressed')).toBe('false')
  })

  it('hide removes the row', () => {
    renderRows([withSubject, legacy])
    const hide = Array.from(rowOf('Fakt A').querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === 'learned.hide')!
    fireEvent.click(hide)
    expect(screen.queryByText('Fakt A')).toBeNull()
    expect(screen.getByText('Fakt B')).toBeTruthy()
  })
})
