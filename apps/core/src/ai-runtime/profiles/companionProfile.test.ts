import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ resolveBound: vi.fn(), companionThread: null as string | null, reads: 0 }))
vi.mock('./RuntimeProfileResolver', () => ({ runtimeProfileResolver: { resolveBound: mocks.resolveBound } }))
vi.mock('../../config/database', () => {
  const query: Record<string, unknown> = {}
  for (const method of ['select', 'where', 'limit']) query[method] = () => query
  query.executeTakeFirst = async () => { mocks.reads += 1; return mocks.companionThread ? { user_id: 'u' } : undefined }
  return { getDatabase: () => ({ selectFrom: () => query }) }
})

import { companionWorkspaceProfile } from './companionProfile'

const threadId = '11111111-1111-4111-8111-111111111111'
const own = { profile: { profile_key: 'chat.companion', model: 'own-model' } }

describe('the setting a companion message starts from', () => {
  beforeEach(() => { mocks.companionThread = null; mocks.reads = 0 })

  it('is the setting of the chat, without a query, while the companion has none', async () => {
    mocks.resolveBound.mockResolvedValue(null)
    expect(await companionWorkspaceProfile({ tenantId: 't', userId: 'u', threadId })).toBeUndefined()
    expect(mocks.reads).toBe(0)
  })

  it('is its own setting in the companion thread, and never in another conversation', async () => {
    mocks.resolveBound.mockResolvedValue(own)
    expect(await companionWorkspaceProfile({ tenantId: 't', userId: 'u', threadId })).toBeUndefined()
    mocks.companionThread = threadId
    expect(await companionWorkspaceProfile({ tenantId: 't', userId: 'u', threadId })).toBe(own.profile)
    expect(mocks.resolveBound).toHaveBeenLastCalledWith({ tenantId: 't', userId: 'u', runtimeKey: 'chat.companion' })
  })
})
