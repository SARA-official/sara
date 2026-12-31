import { describe, expect, it } from 'vitest'
import { resolveChatIngressSender } from './ChatMessageSender'

function profileDb(profile: { preferences?: unknown } | undefined) {
  const calls: Array<{ table: string; filters: unknown[] }> = []
  const db = {
    selectFrom(table: string) {
      const call = { table, filters: [] as unknown[] }
      calls.push(call)
      const query: any = {
        select: () => query,
        where: (...args: unknown[]) => { call.filters.push(args); return query },
        executeTakeFirst: async () => profile,
      }
      return query
    },
  }
  return { db: db as never, calls }
}

describe('chat ingress sender for legacy test origins', () => {
  it.each(['acceptance', 'lane_test'] as const)(
    'keeps the server-resolved owner for a test-profile account with %s origin',
    async runOrigin => {
      const { db, calls } = profileDb({ preferences: { is_test: true } })
      const sender = await resolveChatIngressSender(db, {
        tenantId: 'tenant', userId: 'test-user', runOrigin, serverSenderClass: 'owner',
      })
      expect(sender).toEqual({ class: 'owner' })
      expect(calls).toEqual([{ table: 'user_profiles', filters: [['tenant_id', '=', 'tenant'], ['user_id', '=', 'test-user']] }])
    }
  )

  it.each(['acceptance', 'lane_test'] as const)(
    'keeps a non-test owner on %s origin as an owner delegate',
    async runOrigin => {
      const { db } = profileDb({ preferences: { is_test: false } })
      const sender = await resolveChatIngressSender(db, {
        tenantId: 'tenant', userId: 'owner-user', runOrigin, serverSenderClass: 'owner',
      })
      expect(sender).toEqual({ class: 'owner_delegate' })
    }
  )

  it('does not upgrade a registered delegate session through the test-profile flag', async () => {
    const { db, calls } = profileDb({ preferences: { is_test: true } })
    const sender = await resolveChatIngressSender(db, {
      tenantId: 'tenant', userId: 'delegate-user', runOrigin: 'lane_test', serverSenderClass: 'owner_delegate',
    })
    expect(sender).toEqual({ class: 'owner_delegate' })
    expect(calls).toEqual([])
  })

  it('keeps the server-resolved class when the request has no legacy test origin', async () => {
    const { db, calls } = profileDb({ preferences: { is_test: true } })
    expect(await resolveChatIngressSender(db, {
      tenantId: 'tenant', userId: 'test-user', runOrigin: null, serverSenderClass: 'owner_delegate',
    })).toEqual({ class: 'owner_delegate' })
    expect(await resolveChatIngressSender(db, {
      tenantId: 'tenant', userId: 'test-user', serverSenderClass: 'owner',
    })).toEqual({ class: 'owner' })
    expect(calls).toEqual([])
  })

  it('falls back to owner_delegate when the profile is absent or malformed', async () => {
    for (const profile of [undefined, { preferences: null }, { preferences: [] }, { preferences: { is_test: 'true' } }]) {
      const { db } = profileDb(profile)
      expect(await resolveChatIngressSender(db, {
        tenantId: 'tenant', userId: 'test-user', runOrigin: 'lane_test', serverSenderClass: 'owner',
      })).toEqual({ class: 'owner_delegate' })
    }
  })
})
