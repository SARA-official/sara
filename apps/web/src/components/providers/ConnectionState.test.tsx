import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ConnectionState } from './ConnectionState'

const refetchQueries = vi.hoisted(() => vi.fn())

vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ refetchQueries }) }))
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) =>
    ({ offline: 'Offline localized', syncWhenOnline: 'Sync localized' })[key] ?? key,
}))

describe('ConnectionState', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders nothing for a measured online connection', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
    const { container } = render(<ConnectionState />)
    await waitFor(() => expect(container).toBeEmptyDOMElement())
  })

  it('surfaces only a measured offline state with localized, atomic status copy', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    render(<ConnectionState />)

    const status = await screen.findByRole('status')
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status).toHaveAttribute('aria-atomic', 'true')
    expect(status).toHaveTextContent('Offline localized')
    expect(status).toHaveTextContent('Sync localized')
    expect(document.querySelector('.animate-spin')).toBeNull()
  })
})
