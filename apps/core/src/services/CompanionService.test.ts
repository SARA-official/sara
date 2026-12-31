import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  settings: new Map<string, Record<string, any>>(),
  threads: new Map<string, Record<string, any>>(),
  memberships: new Set<string>(),
  creates: [] as Array<Record<string, unknown>>,
  nextThread: 0,
}))

vi.mock('../config/database', () => ({ getDatabase: () => null }))
vi.mock('kysely', () => ({
  sql: (parts: TemplateStringsArray, ...values: unknown[]) => ({
    execute: (db: { lock: (key: string) => Promise<void> }) => db.lock(String(values[0])),
  }),
}))
vi.mock('./ChatService', () => ({
  ChatService: class {
    constructor(private readonly db: any) {}
    async createThread(input: Record<string, unknown>) {
      state.creates.push(input)
      const id = `00000000-0000-4000-8000-${String(++state.nextThread).padStart(12, '0')}`
      const row = { id, last_agent_session_id: null, ...input }
      state.threads.set(id, row)
      return row
    }
  },
}))

import { CompanionService, COMPANION_KEY, readOwnCompanionThread } from './CompanionService'

const TENANT = 'tenant-a'
const USER = 'user-a'
const OTHER = 'user-b'
const key = (tenant: string, user: string) => `${tenant}:${user}:${COMPANION_KEY}`

function fixture() {
  const tails = new Map<string, Promise<void>>()
  const base: any = {
        selectFrom: (table: string) => {
          const conditions: Array<[string, string, unknown]> = []
          const query: any = {
            select: () => query,
            where: (...args: [string, string, unknown]) => { conditions.push(args); return query },
            executeTakeFirst: async () => {
              if (table === 'user_roles') {
                const [, , tenant] = conditions.find(([column]) => column === 'tenant_id') ?? []
                const [, , user] = conditions.find(([column]) => column === 'user_id') ?? []
                const [, , allowedRoles] = conditions.find(([column]) => column === 'role') ?? []
                return state.memberships.has(`${tenant}:${user}`) && Array.isArray(allowedRoles)
                  ? { user_id: user } : undefined
              }
              if (table === 'user_settings') {
                const [, , tenant] = conditions.find(([column]) => column === 'tenant_id') ?? []
                const [, , user] = conditions.find(([column]) => column === 'user_id') ?? []
                const [, , settingKey] = conditions.find(([column]) => column === 'key') ?? []
                return state.settings.get(key(String(tenant), String(user)))?.key === settingKey
                  ? state.settings.get(key(String(tenant), String(user))) : undefined
              }
              if (table === 'chat_threads') {
                const value = (column: string) => conditions.find(([name]) => name === column)?.[2]
                const row = state.threads.get(String(value('id')))
                return row && row.tenant_id === value('tenant_id') && row.owner_user_id === value('owner_user_id') &&
                  row.visibility === value('visibility') && row.is_archived === value('is_archived') ? row : undefined
              }
              return undefined
            },
          }
          return query
        },
        insertInto: (table: string) => ({ values: (row: Record<string, any>) => ({ execute: async () => {
          if (table === 'user_settings') state.settings.set(key(row.tenant_id, row.user_id), row)
        } }) }),
        updateTable: (table: string) => ({ set: (patch: Record<string, any>) => {
          const conditions: Array<[string, string, unknown]> = []
          const query: any = { where: (...args: [string, string, unknown]) => { conditions.push(args); return query },
            execute: async () => {
              if (table !== 'user_settings') return
              const value = (column: string) => conditions.find(([name]) => name === column)?.[2]
              const storedKey = key(String(value('tenant_id')), String(value('user_id')))
              const current = state.settings.get(storedKey)
              if (current?.key === value('key')) state.settings.set(storedKey, { ...current, ...patch })
            } }
          return query
        } }),
  }
  const db: any = {
    ...base,
    transaction: () => ({ execute: async (work: (trx: any) => Promise<unknown>) => {
      const held: Array<() => void> = []
      const trx = {
        ...base,
        lock: async (identity: string) => {
          const previous = tails.get(identity) ?? Promise.resolve()
          let unlock!: () => void
          const current = new Promise<void>(resolve => { unlock = resolve })
          tails.set(identity, previous.then(() => current))
          await previous
          held.push(unlock)
        },
      }
      try { return await work(trx) } finally { held.reverse().forEach(releaseLock => releaseLock()) }
    } }),
  }
  return db
}

beforeEach(() => {
  state.settings.clear()
  state.threads.clear()
  state.memberships.clear()
  state.creates.length = 0
  state.nextThread = 0
})

describe('CompanionService', () => {
  it('serializes concurrent opens into one private SARA thread and one binding', async () => {
    state.memberships.add(`${TENANT}:${USER}`)
    const service = new CompanionService(fixture())
    const [left, right] = await Promise.all([
      service.getOrInitialize(TENANT, USER),
      service.getOrInitialize(TENANT, USER),
    ])

    expect(left.thread_id).toBe(right.thread_id)
    expect(state.settings.size).toBe(1)
    expect(state.creates).toHaveLength(1)
    expect(state.creates[0]).toMatchObject({ tenant_id: TENANT, owner_user_id: USER,
      visibility: 'private', title: 'SARA', context_type: 'none', is_archived: false })
    expect(state.creates[0]).not.toHaveProperty('assigned_agent_id')
    await expect(readOwnCompanionThread(fixture(), TENANT, USER)).resolves.toMatchObject({
      id: left.thread_id, owner_user_id: USER, visibility: 'private', is_archived: false,
    })
  })

  it('replaces an archived thread binding and leaves the old thread unchanged', async () => {
    state.memberships.add(`${TENANT}:${USER}`)
    const oldThread = { id: '00000000-0000-4000-8000-999999999999', tenant_id: TENANT, owner_user_id: USER,
      visibility: 'private', title: 'SARA', is_archived: true }
    state.threads.set(oldThread.id, oldThread)
    state.settings.set(key(TENANT, USER), { tenant_id: TENANT, user_id: USER, key: COMPANION_KEY,
      value: { schema: 'sara.companion.v1', thread_id: oldThread.id, created_at: 'old' } })

    const { thread_id } = await new CompanionService(fixture()).getOrInitialize(TENANT, USER)

    expect(thread_id).not.toBe(oldThread.id)
    expect(state.threads.get(oldThread.id)).toEqual(oldThread)
    expect(state.settings.get(key(TENANT, USER))?.value.thread_id).toBe(thread_id)
    expect(state.settings.size).toBe(1)
  })

  it('returns 403 for a non-member and never creates or binds a thread', async () => {
    await expect(new CompanionService(fixture()).getOrInitialize(TENANT, USER))
      .rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 })
    expect(state.creates).toHaveLength(0)
    expect(state.settings.size).toBe(0)
  })

  it('keeps each member bound to their own thread and hides a cross-user binding as 404', async () => {
    state.memberships.add(`${TENANT}:${USER}`)
    state.memberships.add(`${TENANT}:${OTHER}`)
    const service = new CompanionService(fixture())
    const first = await service.getOrInitialize(TENANT, USER)
    const second = await service.getOrInitialize(TENANT, OTHER)
    expect(second.thread_id).not.toBe(first.thread_id)

    state.settings.set(key(TENANT, OTHER), { tenant_id: TENANT, user_id: OTHER, key: COMPANION_KEY,
      value: { schema: 'sara.companion.v1', thread_id: first.thread_id, created_at: 'test' } })
    await expect(readOwnCompanionThread(fixture(), TENANT, OTHER)).rejects.toMatchObject({
      code: 'NOT_FOUND', statusCode: 404,
    })
  })

  it('denies reads after the user loses tenant membership', async () => {
    state.memberships.add(`${TENANT}:${USER}`)
    const service = new CompanionService(fixture())
    await service.getOrInitialize(TENANT, USER)
    state.memberships.delete(`${TENANT}:${USER}`)

    await expect(readOwnCompanionThread(fixture(), TENANT, USER)).rejects.toMatchObject({
      code: 'FORBIDDEN', statusCode: 403,
    })
  })
})
