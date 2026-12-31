import { describe, expect, it } from 'vitest'

import { readCompatibilityMarker } from './CompatibilityRedirectTracker'

describe('CompatibilityRedirectTracker marker validation', () => {
  it('accepts only a registered source and matching canonical target', () => {
    expect(
      readCompatibilityMarker(
        new URLSearchParams(
          'sara_compat_source=settings.processes&sara_compat_target=operations.processes'
        )
      )
    ).toEqual({
      sourceId: 'settings.processes',
      targetId: 'operations.processes',
    })
    expect(
      readCompatibilityMarker(
        new URLSearchParams(
          'sara_compat_source=settings.processes&sara_compat_target=operations.logs'
        )
      )
    ).toBeNull()
    expect(
      readCompatibilityMarker(
        new URLSearchParams('sara_compat_source=unknown&sara_compat_target=operations.logs')
      )
    ).toBeNull()
  })
})
