import { describe, expect, it } from 'vitest'

import { resolveCurrentUserAvatarUrl } from './current-user-profile'

describe('resolveCurrentUserAvatarUrl', () => {
  const user = { id: '11111111-1111-4111-8111-111111111111' }

  it('accepts only the authenticated user proxy and preserves its cache key', () => {
    expect(
      resolveCurrentUserAvatarUrl(
        { avatar_url: '/avatar/user/11111111-1111-4111-8111-111111111111?v=7' },
        user
      )
    ).toBe('/avatar/user/11111111-1111-4111-8111-111111111111?v=7')
  })

  it.each([
    ['external URL', 'https://cdn.example.test/avatar.webp'],
    ['storage path', '/storage/v1/object/private/avatars/user-1.webp'],
    ['another user proxy', '/avatar/user/22222222-2222-4222-8222-222222222222?v=7'],
    ['unversioned own proxy', '/avatar/user/11111111-1111-4111-8111-111111111111'],
    ['non-numeric version', '/avatar/user/11111111-1111-4111-8111-111111111111?v=profile-7'],
    ['duplicate version', '/avatar/user/11111111-1111-4111-8111-111111111111?v=7&v=8'],
    ['extra query parameter', '/avatar/user/11111111-1111-4111-8111-111111111111?v=7&size=64'],
    ['fragment', '/avatar/user/11111111-1111-4111-8111-111111111111?v=7#profile'],
  ])('rejects an %s', (_case, avatarUrl) => {
    expect(resolveCurrentUserAvatarUrl({ avatar_url: avatarUrl }, user)).toBeNull()
  })
})
