import { describe, expect, it, vi } from 'vitest'
import LegacySystemSettingsPage from './page'

const redirect = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('NEXT_REDIRECT')
  })
)

vi.mock('next/navigation', () => ({ redirect }))

describe('legacy system Settings route', () => {
  it('redirects in one hop to the canonical platform owner', () => {
    expect(() => LegacySystemSettingsPage()).toThrow('NEXT_REDIRECT')
    expect(redirect).toHaveBeenCalledWith('/admin/runtime')
  })
})
