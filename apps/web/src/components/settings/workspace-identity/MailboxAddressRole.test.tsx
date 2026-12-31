import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import settings from '../../../../messages/de/settings.json'
import { MailboxAddressRole } from './MailboxAddressRole'

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
})

const labels = settings.integrationsPage.integration.addressRole
const namedLabel = 'Rolle für test@example.com'
function mount(props: Partial<React.ComponentProps<typeof MailboxAddressRole>> = {}) {
  return render(
    <NextIntlClientProvider locale="de" messages={{ settings }}>
      <MailboxAddressRole
        address="test@example.com"
        role={null}
        loading={false}
        saving={false}
        disabled={false}
        error={null}
        onChange={vi.fn()}
        onRetry={vi.fn()}
        {...props}
      />
    </NextIntlClientProvider>
  )
}

describe('Mailbox address role state', () => {
  it.each([
    [{ loading: true }, labels.loading],
    [{ saving: true, role: 'own' as const }, labels.saving],
    [{ error: labels.readFailed }, labels.readFailed],
  ])('shows state only after opening info: %j', (props, state) => {
    mount(props)
    expect(screen.queryByText(state)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: namedLabel }))
    expect(screen.getByRole('status')).toHaveTextContent(state)
  })
  it('changes only to an explicit role selected by the user', async () => {
    const onChange = vi.fn()
    mount({ role: 'own', onChange })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' })
    fireEvent.click(await screen.findByRole('option', { name: labels.testSender }))
    expect(onChange).toHaveBeenCalledWith('test_sender')
    expect(onChange).toHaveBeenCalledOnce()
  })
  it('keeps retry inside info and preserves the role write gate', () => {
    const retry = vi.fn()
    mount({ error: labels.readFailed, disabled: true, onRetry: retry })
    expect(screen.getByRole('combobox')).toBeDisabled()
    expect(screen.queryByRole('button', { name: labels.retry })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: namedLabel }))
    fireEvent.click(screen.getByRole('button', { name: labels.retry }))
    expect(retry).toHaveBeenCalledOnce()
  })
})
