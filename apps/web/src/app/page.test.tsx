import { describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error('REDIRECT ' + url)
  },
}))

import HomePage from './page'

describe('/ (start page)', () => {
  it('redirects to Today, which owns the auth gate and its returnUrl', () => {
    expect(() => HomePage()).toThrow('REDIRECT /today')
  })
})
