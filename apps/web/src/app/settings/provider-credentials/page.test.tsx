import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import ProviderCredentialsPage from './page'
import {
  buildIntegrationRouteHref,
  resolveIntegrationRouteAnchor,
} from '@/components/settings/IntegrationRouteRedirect'

vi.mock('@/components/settings/IntegrationRouteRedirect', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/components/settings/IntegrationRouteRedirect')>()
  return {
    ...actual,
    IntegrationRouteRedirect: ({ anchor }: { anchor: string }) => (
      <div data-testid="canonical-integration-anchor">{anchor}</div>
    ),
  }
})

describe('ProviderCredentialsPage canonical sections', () => {
  it('routes old section intents to their canonical owners and keeps callback query parameters', () => {
    render(<ProviderCredentialsPage />)
    expect(screen.getByTestId('canonical-integration-anchor')).toHaveTextContent('ai-providers')

    expect(resolveIntegrationRouteAnchor('#integration-applications', 'ai-providers')).toBe(
      'workspace-connections'
    )
    expect(resolveIntegrationRouteAnchor('#ai-model-providers', 'ai-providers')).toBe(
      'ai-providers'
    )
    expect(resolveIntegrationRouteAnchor('#unknown-section', 'ai-providers')).toBe('ai-providers')
    expect(resolveIntegrationRouteAnchor('#constructor', 'ai-providers')).toBe('ai-providers')
    expect(resolveIntegrationRouteAnchor('#integration-applications', 'your-accounts')).toBe(
      'your-accounts'
    )
    expect(
      buildIntegrationRouteHref(
        '?success=google_connected&scope=mail&scope=calendar',
        resolveIntegrationRouteAnchor('#integration-applications', 'ai-providers')
      )
    ).toBe(
      '/settings/integrations?success=google_connected&scope=mail&scope=calendar#workspace-connections'
    )
  })
})
