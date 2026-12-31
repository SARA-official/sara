import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import settings from '../../../messages/de/settings.json'
import { ChatToolSurfaceSetting } from './ChatToolSurfaceSetting'
afterEach(cleanup)
it('shows a German switch and touch-accessible information without operation identifiers', () => {
  const change = vi.fn()
  const { container } = render(<NextIntlClientProvider locale="de" messages={{ settings }}>
    <ChatToolSurfaceSetting value="two_rail" disabled={false} onChange={change} />
  </NextIntlClientProvider>)
  expect(screen.getByRole('combobox', { name: 'Werkzeug-Oberfläche' })).toHaveTextContent('zwei Schienen')
  fireEvent.click(screen.getByRole('button', { name: 'Information zur Werkzeug-Oberfläche' }))
  expect(screen.getByRole('dialog')).toHaveTextContent('Laufende Läufe behalten ihre Werkzeug-Oberfläche')
  expect(container.textContent).not.toMatch(/two_rail|operation:|data\.query/)
  expect(change).not.toHaveBeenCalled()
})
it('keeps the choice disabled when workspace management is unavailable', () => {
  render(<NextIntlClientProvider locale="de" messages={{ settings }}>
    <ChatToolSurfaceSetting value="classic" disabled onChange={vi.fn()} />
  </NextIntlClientProvider>)
  expect(screen.getByRole('combobox')).toBeDisabled()
})
