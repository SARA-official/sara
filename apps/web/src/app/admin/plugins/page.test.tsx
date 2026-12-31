import { describe, expect, it, vi } from 'vitest'
import PlatformPluginsPage from './page'

const redirect = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('NEXT_REDIRECT')
  })
)

vi.mock('next/navigation', () => ({ redirect }))

describe('platform Plugins route', () => {
  it('redirects in one hop to the canonical workspace owner', () => {
    expect(() => PlatformPluginsPage()).toThrow('NEXT_REDIRECT')
    expect(redirect).toHaveBeenCalledWith('/settings/plugins')
  })
})
