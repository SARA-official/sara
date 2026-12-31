import { describe, expect, it } from 'vitest'

import { buildIntegrationRouteHref } from './IntegrationRouteRedirect'

describe('buildIntegrationRouteHref', () => {
  it('keeps every callback parameter, including repeated query keys', () => {
    expect(
      buildIntegrationRouteHref(
        '?success=google_connected&scope=mail&scope=calendar',
        'your-accounts'
      )
    ).toBe(
      '/settings/integrations?success=google_connected&scope=mail&scope=calendar#your-accounts'
    )
  })
})
