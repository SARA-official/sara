import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../coreengine/registry/teamRegistry', () => ({ emitTeamRewired: vi.fn() }))

import { emitTeamRewired } from '../coreengine/registry/teamRegistry'
import { TeamConfigService } from './TeamConfigService'

const tenantId = 'tenant-a'

interface TeamConfigRow {
  id: string
  tenant_id: string
  version: number
  status: 'active' | 'draft' | 'archived'
}

interface AgentRow {
  id: string
  tenant_id: string
  name: string
  status: 'active' | 'disabled' | 'archived'
}

interface MembershipRow {
  team_config_id: string
  agent_id: string
  is_enabled: boolean
}

interface Predicate {
  column: string
  operator: string
  value: unknown
}

class SelectBuilder {
  private readonly predicates: Predicate[] = []

  constructor(
    private readonly db: FakeDatabase,
    private readonly table: string
  ) {}

  select(): this {
    return this
  }

  selectAll(): this {
    return this
  }

  where(column: string, operator: string, value: unknown): this {
    this.predicates.push({ column, operator, value })
    return this
  }

  orderBy(): this {
    return this
  }

  forUpdate(): this {
    return this
  }

  async execute(): Promise<Record<string, unknown>[]> {
    return this.db
      .rows(this.table)
      .filter((row) =>
        this.predicates.every((predicate) => {
          if (predicate.operator !== '=') {
            throw new Error(`Unsupported fake operator: ${predicate.operator}`)
          }
          return row[predicate.column] === predicate.value
        })
      )
      .map((row) => ({ ...row }))
  }

  async executeTakeFirst(): Promise<Record<string, unknown> | undefined> {
    return (await this.execute())[0]
  }
}

class UpdateBuilder {
  private readonly predicates: Predicate[] = []
  private values: Record<string, unknown> = {}

  constructor(
    private readonly db: FakeDatabase,
    private readonly table: string
  ) {}

  set(values: Record<string, unknown>): this {
    this.values = values
    return this
  }

  where(column: string, operator: string, value: unknown): this {
    this.predicates.push({ column, operator, value })
    return this
  }

  async execute(): Promise<void> {
    this.db.updateCalls.push({ table: this.table, values: { ...this.values } })
    for (const row of this.db.rows(this.table)) {
      const matches = this.predicates.every((predicate) => {
        if (predicate.operator !== '=') {
          throw new Error(`Unsupported fake operator: ${predicate.operator}`)
        }
        return row[predicate.column] === predicate.value
      })
      if (matches) Object.assign(row, this.values)
    }
  }
}

class FakeDatabase {
  readonly teamConfigs: TeamConfigRow[] = [
    { id: 'team-v1', tenant_id: tenantId, version: 1, status: 'active' },
    { id: 'team-v2', tenant_id: tenantId, version: 2, status: 'draft' },
    { id: 'team-v3', tenant_id: tenantId, version: 3, status: 'draft' },
  ]
  readonly agents: AgentRow[] = [
    ...Array.from({ length: 23 }, (_, index) => ({
      id: `agent-${index + 1}`,
      tenant_id: tenantId,
      name: `Agent ${String(index + 1).padStart(2, '0')}`,
      status: 'active' as const,
    })),
    { id: 'disabled-agent', tenant_id: tenantId, name: 'Disabled agent', status: 'disabled' },
    { id: 'archived-agent', tenant_id: tenantId, name: 'Archived agent', status: 'archived' },
    {
      id: 'other-tenant-agent',
      tenant_id: 'tenant-b',
      name: 'Other tenant agent',
      status: 'active',
    },
  ]
  readonly memberships: MembershipRow[] = []
  readonly updateCalls: Array<{ table: string; values: Record<string, unknown> }> = []

  selectFrom(table: string): SelectBuilder {
    return new SelectBuilder(this, table)
  }

  updateTable(table: string): UpdateBuilder {
    return new UpdateBuilder(this, table)
  }

  rows(table: string): Record<string, unknown>[] {
    if (table === 'team_config') return this.teamConfigs
    if (table === 'agent') return this.agents
    if (table === 'agent_team_membership') return this.memberships
    throw new Error(`Unexpected fake table: ${table}`)
  }

  transaction() {
    return {
      execute: async <T>(callback: (transaction: FakeDatabase) => Promise<T>): Promise<T> => {
        const configsBefore = this.teamConfigs.map((config) => ({ ...config }))
        try {
          return await callback(this)
        } catch (error) {
          this.teamConfigs.splice(0, this.teamConfigs.length, ...configsBefore)
          throw error
        }
      },
    }
  }
}

function createService(memberships: MembershipRow[] = []) {
  const db = new FakeDatabase()
  db.memberships.push(...memberships)

  const service = new TeamConfigService()
  Object.defineProperty(service, 'db', { configurable: true, value: db })
  vi.spyOn(service, 'getById').mockResolvedValue(null)

  return { db, service }
}

function members(teamConfigId: string, agentIds: string[], isEnabled = true): MembershipRow[] {
  return agentIds.map((agentId) => ({
    team_config_id: teamConfigId,
    agent_id: agentId,
    is_enabled: isEnabled,
  }))
}

describe('TeamConfigService.activate', () => {
  beforeEach(() => vi.clearAllMocks())

  it('rejects a two-member draft that drops 21 active agents from the empty-member fallback roster', async () => {
    const { db, service } = createService(members('team-v2', ['agent-1', 'agent-2']))

    await expect(service.activate(tenantId, 'team-v2')).rejects.toThrow(
      /remove 21 currently active agent\(s\)/
    )

    expect(db.teamConfigs.find((config) => config.id === 'team-v1')?.status).toBe('active')
    expect(db.teamConfigs.find((config) => config.id === 'team-v2')?.status).toBe('draft')
    expect(db.updateCalls).toEqual([])
    expect(emitTeamRewired).not.toHaveBeenCalled()
  })

  it('allows the full 23-agent roster to be activated from the empty-member fallback', async () => {
    const { db, service } = createService(
      members(
        'team-v3',
        Array.from({ length: 23 }, (_, index) => `agent-${index + 1}`)
      )
    )

    await expect(service.activate(tenantId, 'team-v3')).resolves.toBeNull()

    expect(db.teamConfigs.find((config) => config.id === 'team-v1')?.status).toBe('archived')
    expect(db.teamConfigs.find((config) => config.id === 'team-v3')?.status).toBe('active')
    expect(emitTeamRewired).toHaveBeenCalledOnce()
  })

  it('compares only enabled, active members in the current explicit roster', async () => {
    const currentMembers = [
      ...members('team-v1', ['agent-1', 'agent-2']),
      ...members('team-v1', ['agent-3'], false),
      ...members('team-v1', ['disabled-agent']),
    ]
    const { db, service } = createService([...currentMembers, ...members('team-v2', ['agent-1'])])

    let activationError: Error | undefined
    try {
      await service.activate(tenantId, 'team-v2')
    } catch (error) {
      activationError = error as Error
    }

    expect(activationError?.message).toContain('Agent 02')
    expect(activationError?.message).not.toContain('Agent 03')
    expect(activationError?.message).not.toContain('Disabled agent')
    expect(db.teamConfigs.find((config) => config.id === 'team-v1')?.status).toBe('active')
    expect(db.updateCalls).toEqual([])
  })
})
