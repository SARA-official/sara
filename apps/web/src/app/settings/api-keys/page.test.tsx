import { describe, expect, it, vi } from 'vitest'
import ApiKeysPage from './page'

const redirect = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({ redirect }))

describe('legacy API-key settings route', () => {
  it('converges in one hop on the canonical credential section', () => {
    ApiKeysPage()
    expect(redirect).toHaveBeenCalledWith('/settings/provider-credentials#ai-model-providers')
  })
})
