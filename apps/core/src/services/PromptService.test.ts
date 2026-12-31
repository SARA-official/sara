import type { SupabaseClient } from '@supabase/supabase-js'
import { describe, expect, it } from 'vitest'
import { PromptNotFoundError, PromptService } from './PromptService'

type Row = Record<string, any>
type TableName = 'prompt_profiles' | 'system_prompts' | 'ai_modes' | 'ai_mode_versions'

interface Operation {
  table: TableName
  action: 'select' | 'insert' | 'update' | 'delete'
  filters: Array<[string, unknown]>
  values: Row[]
}

interface QueryResult {
  data: Row[] | Row | null
  error: { code: string; message: string } | null
}

class InMemoryPromptClient {
  readonly tables: Record<TableName, Row[]> = {
    prompt_profiles: [],
    system_prompts: [],
    ai_modes: [],
    ai_mode_versions: [],
  }

  readonly operations: Operation[] = []
  private sequence = 0

  from(table: TableName) {
    return new InMemoryQuery(this, table)
  }

  nextId(): string {
    this.sequence += 1
    return `00000000-0000-4000-8000-${String(this.sequence).padStart(12, '0')}`
  }
}

class InMemoryQuery implements PromiseLike<QueryResult> {
  private action: Operation['action'] = 'select'
  private filters: Array<[string, unknown]> = []
  private values: Row[] = []
  private selectedColumns = '*'
  private orderBy: { column: string; ascending: boolean } | null = null
  private rowLimit: number | null = null
  private wantsSingle = false

  constructor(
    private readonly client: InMemoryPromptClient,
    private readonly table: TableName
  ) {}

  select(columns = '*') {
    this.selectedColumns = columns
    return this
  }

  insert(values: Row | Row[]) {
    this.action = 'insert'
    this.values = (Array.isArray(values) ? values : [values]).map((value) => ({ ...value }))
    return this
  }

  update(values: Row) {
    this.action = 'update'
    this.values = [{ ...values }]
    return this
  }

  delete() {
    this.action = 'delete'
    return this
  }

  eq(column: string, value: unknown) {
    this.filters.push([column, value])
    return this
  }

  order(column: string, options: { ascending?: boolean } = {}) {
    this.orderBy = { column, ascending: options.ascending !== false }
    return this
  }

  limit(value: number) {
    this.rowLimit = value
    return this
  }

  single(): Promise<QueryResult> {
    this.wantsSingle = true
    return this.execute()
  }

  then<TResult1 = QueryResult, TResult2 = never>(
    onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null
  ): PromiseLike<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected)
  }

  private matches(row: Row): boolean {
    return this.filters.every(([column, value]) => row[column] === value)
  }

  private project(row: Row): Row {
    if (this.selectedColumns === '*') return { ...row }
    return Object.fromEntries(
      this.selectedColumns
        .split(',')
        .map((column) => column.trim())
        .filter(Boolean)
        .map((column) => [column, row[column]])
    )
  }

  private uniqueConflict(row: Row): boolean {
    const rows = this.client.tables[this.table]
    if (this.table === 'prompt_profiles') {
      return rows.some(
        (existing) =>
          (existing.tenant_id === row.tenant_id && existing.name === row.name) ||
          (row.is_default === true &&
            existing.tenant_id === row.tenant_id &&
            existing.is_default === true)
      )
    }
    if (this.table === 'system_prompts') {
      return rows.some(
        (existing) =>
          (existing.tenant_id === row.tenant_id &&
            existing.profile_id === row.profile_id &&
            existing.version === row.version) ||
          (row.is_active === true &&
            existing.tenant_id === row.tenant_id &&
            existing.profile_id === row.profile_id &&
            existing.is_active === true)
      )
    }
    if (this.table === 'ai_modes') {
      return rows.some(
        (existing) =>
          existing.tenant_id === row.tenant_id &&
          existing.profile_id === row.profile_id &&
          existing.key === row.key
      )
    }
    return rows.some(
      (existing) =>
        existing.tenant_id === row.tenant_id &&
        existing.mode_id === row.mode_id &&
        existing.version === row.version
    )
  }

  private async execute(): Promise<QueryResult> {
    this.client.operations.push({
      table: this.table,
      action: this.action,
      filters: this.filters.map((filter) => [...filter]),
      values: this.values.map((value) => ({ ...value })),
    })

    const table = this.client.tables[this.table]
    let result: Row[] = []

    if (this.action === 'select') {
      result = table.filter((row) => this.matches(row)).map((row) => ({ ...row }))
    } else if (this.action === 'insert') {
      for (const candidate of this.values) {
        if (this.uniqueConflict(candidate)) {
          return { data: null, error: { code: '23505', message: 'unique violation' } }
        }
      }
      result = this.values.map((candidate) => {
        const now = '2026-07-17T12:00:00.000Z'
        const row = {
          id: candidate.id || this.client.nextId(),
          created_at: candidate.created_at || now,
          updated_at: candidate.updated_at || now,
          ...candidate,
        }
        table.push(row)
        return { ...row }
      })
    } else if (this.action === 'update') {
      const patch = Object.fromEntries(
        Object.entries(this.values[0] || {}).filter(([, value]) => value !== undefined)
      )
      for (const row of table) {
        if (!this.matches(row)) continue
        Object.assign(row, patch)
        result.push({ ...row })
      }
    } else {
      for (let index = table.length - 1; index >= 0; index -= 1) {
        if (!this.matches(table[index])) continue
        result.unshift({ ...table[index] })
        table.splice(index, 1)
      }
    }

    if (this.orderBy) {
      const { column, ascending } = this.orderBy
      result.sort((left, right) => {
        const compared = left[column] === right[column] ? 0 : left[column] > right[column] ? 1 : -1
        return ascending ? compared : -compared
      })
    }
    if (this.rowLimit !== null) result = result.slice(0, this.rowLimit)
    result = result.map((row) => this.project(row))

    if (this.wantsSingle) {
      if (result.length !== 1) {
        return { data: null, error: { code: 'PGRST116', message: 'row not found' } }
      }
      return { data: result[0], error: null }
    }
    return { data: result, error: null }
  }
}

const tenantA = '10000000-0000-4000-8000-000000000001'
const tenantB = '10000000-0000-4000-8000-000000000002'
const actor = '10000000-0000-4000-8000-000000000003'

function fixture() {
  const client = new InMemoryPromptClient()
  const service = new PromptService(() => client as unknown as SupabaseClient)
  return { client, service }
}

describe('PromptService tenant isolation', () => {
  it('requires explicit tenant scope before touching the privileged client', async () => {
    const { client, service } = fixture()

    await expect(service.getProfiles('')).rejects.toThrow('Explicit tenant ID is required')
    await expect(service.getProfile('   ', crypto.randomUUID())).rejects.toThrow(
      'Explicit tenant ID is required'
    )
    expect(client.operations).toHaveLength(0)
  })

  it('bootstraps independent tenant-owned defaults and is idempotent', async () => {
    const { client, service } = fixture()

    const firstA = await service.bootstrapTenant(tenantA, actor)
    const secondA = await service.bootstrapTenant(tenantA, actor)
    const firstB = await service.bootstrapTenant(tenantB, actor)

    expect(secondA.profile.id).toBe(firstA.profile.id)
    expect(secondA.system_prompt.id).toBe(firstA.system_prompt.id)
    expect(secondA.modes.map((mode) => mode.id)).toEqual(firstA.modes.map((mode) => mode.id))
    expect(firstB.profile.id).not.toBe(firstA.profile.id)
    expect(firstB.system_prompt.id).not.toBe(firstA.system_prompt.id)
    expect(firstA.profile).toMatchObject({ tenant_id: tenantA, is_default: true })
    expect(firstB.profile).toMatchObject({ tenant_id: tenantB, is_default: true })
    expect(firstA.modes).toHaveLength(5)
    expect(firstB.modes).toHaveLength(5)

    for (const table of Object.values(client.tables)) {
      expect(table.every((row) => row.tenant_id === tenantA || row.tenant_id === tenantB)).toBe(
        true
      )
    }
    expect(client.tables.prompt_profiles).toHaveLength(2)
    expect(client.tables.system_prompts).toHaveLength(2)
    expect(client.tables.ai_modes).toHaveLength(10)
    expect(client.tables.ai_mode_versions).toHaveLength(10)
  })

  it('keeps all default-profile reads side-effect free when bootstrap has not run', async () => {
    const { client, service } = fixture()

    await expect(service.getActiveSystemPrompt(tenantA)).resolves.toBeNull()
    await expect(service.getSystemPrompts(tenantA)).resolves.toEqual([])
    await expect(service.getAIModes(tenantA)).resolves.toEqual([])
    await expect(service.getAIModeByKey(tenantA, 'standard')).resolves.toBeNull()

    expect(client.tables.prompt_profiles).toEqual([])
    expect(client.tables.system_prompts).toEqual([])
    expect(client.tables.ai_modes).toEqual([])
    expect(client.tables.ai_mode_versions).toEqual([])
    expect(client.operations.every((operation) => operation.action === 'select')).toBe(true)
  })

  it('cannot resolve or mutate another tenant object through service-role access', async () => {
    const { service } = fixture()
    const stateB = await service.bootstrapTenant(tenantB, actor)
    const foreignProfileId = stateB.profile.id
    const foreignPromptId = stateB.system_prompt.id
    const foreignModeId = stateB.modes[0].id

    await expect(service.getProfile(tenantA, foreignProfileId)).resolves.toBeNull()
    await expect(service.getAIMode(tenantA, foreignModeId)).resolves.toBeNull()
    await expect(
      service.updateProfile(tenantA, foreignProfileId, { name: 'Stolen' })
    ).rejects.toBeInstanceOf(PromptNotFoundError)
    await expect(service.deleteProfile(tenantA, foreignProfileId)).rejects.toBeInstanceOf(
      PromptNotFoundError
    )
    await expect(
      service.createSystemPrompt(tenantA, { profile_id: foreignProfileId, content: 'foreign' })
    ).rejects.toBeInstanceOf(PromptNotFoundError)
    await expect(
      service.updateSystemPrompt(tenantA, foreignPromptId, 'foreign')
    ).rejects.toBeInstanceOf(PromptNotFoundError)
    await expect(service.activateSystemPrompt(tenantA, foreignPromptId)).rejects.toBeInstanceOf(
      PromptNotFoundError
    )
    await expect(service.deleteSystemPrompt(tenantA, foreignPromptId)).rejects.toBeInstanceOf(
      PromptNotFoundError
    )
    await expect(
      service.createAIMode(tenantA, {
        profile_id: foreignProfileId,
        key: 'foreign',
        label: 'Foreign',
      })
    ).rejects.toBeInstanceOf(PromptNotFoundError)
    await expect(
      service.updateAIMode(tenantA, foreignModeId, { label: 'Foreign' })
    ).rejects.toBeInstanceOf(PromptNotFoundError)
    await expect(service.getAIModeVersions(tenantA, foreignModeId)).rejects.toBeInstanceOf(
      PromptNotFoundError
    )
    await expect(
      service.createAIModeVersion(tenantA, foreignModeId, 'foreign')
    ).rejects.toBeInstanceOf(PromptNotFoundError)

    expect((await service.getProfile(tenantB, foreignProfileId))?.name).toBe('Default')
    expect((await service.getActiveSystemPrompt(tenantB, foreignProfileId))?.content).not.toBe(
      'foreign'
    )
    expect((await service.getAIMode(tenantB, foreignModeId))?.label).toBe('Standard Mode')
  })

  it('puts a tenant predicate on every privileged query and tenant_id on every insert', async () => {
    const { client, service } = fixture()
    const state = await service.bootstrapTenant(tenantA, actor)
    const profile = await service.createProfile(tenantA, { name: 'Secondary' })
    const prompt = await service.createSystemPrompt(tenantA, {
      profile_id: profile.id,
      content: 'Secondary prompt',
      created_by: actor,
    })
    await service.updateSystemPrompt(tenantA, prompt.id, 'Updated')
    await service.activateSystemPrompt(tenantA, prompt.id)
    const mode = await service.createAIMode(tenantA, {
      profile_id: profile.id,
      key: 'secondary',
      label: 'Secondary',
      content: 'Mode content',
      created_by: actor,
    })
    await service.updateAIMode(tenantA, mode.id, { content: 'Mode update', updated_by: actor })
    await service.getAIModeVersions(tenantA, mode.id)
    await service.deleteAIMode(tenantA, mode.id)
    await service.deleteSystemPrompt(tenantA, prompt.id)
    await service.updateProfile(tenantA, profile.id, { name: 'Renamed' })
    await service.deleteProfile(tenantA, profile.id)
    await service.permanentlyDeleteAIMode(tenantA, state.modes[0].id)

    expect(client.operations.length).toBeGreaterThan(20)
    for (const operation of client.operations) {
      if (operation.action === 'insert') {
        expect(operation.values.length).toBeGreaterThan(0)
        expect(operation.values.every((value) => value.tenant_id === tenantA)).toBe(true)
      } else {
        expect(operation.filters).toContainEqual(['tenant_id', tenantA])
      }
    }
  })
})
