import { describe, expect, it, vi } from 'vitest'
import { AgentRuntimeService } from '../AgentRuntimeService'
import { HatInjectionService } from '../HatInjectionService'

type Row = Record<string, any>

class FakeSelect {
  private filters: Array<{ col: string; op: string; value: unknown }> = []
  private sorters: Array<{ col: string; dir: 'asc' | 'desc' }> = []
  private rowLimit: number | null = null

  constructor(
    private rowsByTable: Record<string, Row[]>,
    private table: string
  ) {}

  selectAll() {
    return this
  }

  select() {
    return this
  }

  where(col: string, op: string, value: unknown) {
    this.filters.push({ col, op, value })
    return this
  }

  orderBy(col: string, dir?: 'asc' | 'desc') {
    this.sorters.push({ col, dir: dir === 'desc' ? 'desc' : 'asc' })
    return this
  }

  limit(n: number) {
    this.rowLimit = n
    return this
  }

  async executeTakeFirst() {
    const rows = await this.execute()
    return rows[0]
  }

  async execute() {
    let rows = [...(this.rowsByTable[this.table] || [])]

    for (const filter of this.filters) {
      rows = rows.filter((row) => {
        const value = row[filter.col]
        if (filter.op === '=') return value === filter.value
        if (filter.op === 'is')
          return filter.value === null ? value === null : value === filter.value
        return true
      })
    }

    if (this.sorters.length > 0) {
      rows.sort((a, b) => {
        for (const sorter of this.sorters) {
          const left = a[sorter.col]
          const right = b[sorter.col]
          if (left === right) continue
          if (left > right) return sorter.dir === 'desc' ? -1 : 1
          return sorter.dir === 'desc' ? 1 : -1
        }
        return 0
      })
    }

    if (this.rowLimit !== null) {
      rows = rows.slice(0, this.rowLimit)
    }

    return rows
  }
}

class FakeDb {
  constructor(private rowsByTable: Record<string, Row[]>) {}

  selectFrom(table: string) {
    return new FakeSelect(this.rowsByTable, table)
  }

  insertInto() {
    return {
      values: () => ({
        onConflict: (
          builder: (oc: { columns: (cols: string[]) => { doNothing: () => unknown } }) => unknown
        ) => {
          builder({
            columns: () => ({
              doNothing: () => undefined,
            }),
          })
          return {
            execute: async () => undefined,
          }
        },
        execute: async () => undefined,
      }),
    }
  }
}

const TENANT_ID = '00000000-0000-4000-8000-000000000001'
const AGENT_ID = '11111111-1111-4111-8111-111111111111'
const HAT_X = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const HAT_Y = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'

describe('HatInjectionService deterministic behavior', () => {
  it('returns same hash for same state and changes hash when summary changes', async () => {
    const rowsByTable: Record<string, Row[]> = {
      hats: [
        {
          id: HAT_Y,
          tenant_id: TENANT_ID,
          name: 'CEO',
          description: 'Default',
          prompt_fragment: 'Focus on leadership.',
          links: [{ label: 'Board', url: 'https://example.com/board' }],
          created_at: new Date('2026-02-17T00:00:00Z'),
        },
      ],
      hat_links: [
        {
          tenant_id: TENANT_ID,
          hat_id: HAT_Y,
          entity_type: 'company',
          entity_id: 'comp-1',
          tag: 'key stakeholder',
          created_at: new Date('2026-02-17T00:00:00Z'),
        },
      ],
      hat_meta: [
        {
          tenant_id: TENANT_ID,
          hat_id: HAT_Y,
          key: 'summary',
          value_json: 'Summary A',
          created_at: new Date('2026-02-17T00:00:01Z'),
        },
      ],
      hat_injection_cache: [],
    }

    const service = new HatInjectionService(new FakeDb(rowsByTable) as any)
    const first = await service.getInjectionBlock(TENANT_ID, HAT_Y)
    const second = await service.getInjectionBlock(TENANT_ID, HAT_Y)

    expect(first.injection_hash).toBe(second.injection_hash)

    rowsByTable.hat_meta.unshift({
      tenant_id: TENANT_ID,
      hat_id: HAT_Y,
      key: 'summary',
      value_json: 'Summary B',
      created_at: new Date('2026-02-17T00:00:02Z'),
    })

    const changed = await service.getInjectionBlock(TENANT_ID, HAT_Y)
    expect(changed.injection_hash).not.toBe(first.injection_hash)
  })

  it('unassigned injection is deterministic, ordered, and limited to 50 hats', async () => {
    const hats = Array.from({ length: 60 }).map((_, index) => ({
      id: `hat-${String(index + 1).padStart(2, '0')}`,
      tenant_id: TENANT_ID,
      name: `Hat ${String(index + 1).padStart(2, '0')}`,
      description: `Description ${index + 1}`,
      prompt_fragment: null,
      links: [],
      created_at: new Date('2026-02-01T00:00:00Z'),
    }))

    const rowsByTable: Record<string, Row[]> = {
      hats,
      hat_links: [],
      hat_meta: [],
      hat_injection_cache: [],
    }

    const service = new HatInjectionService(new FakeDb(rowsByTable) as any)
    const first = await service.getUnassignedInjectionBlock(TENANT_ID)
    const second = await service.getUnassignedInjectionBlock(TENANT_ID)

    expect(first.injection_hash).toBe(second.injection_hash)
    expect(first.injection_block.unassigned_overview?.hats).toEqual(
      second.injection_block.unassigned_overview?.hats
    )
    expect(first.injection_block.unassigned_overview?.hats.length).toBe(50)
  })
})

describe('AgentRuntimeService deterministic behavior', () => {
  it('uses run hat only, preserves assembly order, and changes hash on overlay/meta changes', async () => {
    const rowsByTable: Record<string, Row[]> = {
      agent: [
        {
          id: AGENT_ID,
          tenant_id: TENANT_ID,
          name: 'Calendar Worker',
          hat_id: HAT_X,
          prompt_fragment: 'You are an operations specialist.',
          policy_id: null,
          llm_profile_id: null,
        },
      ],
      agent_user_override: [
        {
          id: 'ovr-1',
          tenant_id: TENANT_ID,
          agent_id: AGENT_ID,
          enabled: true,
          display_name_override: null,
          avatar_override: null,
          overlay_prompt_fragment: 'Prefer concise updates.',
          model_config_override_id: null,
          policy_override_id: null,
          created_at: new Date(),
          updated_at: new Date(),
        },
      ],
      hat_agent_overlay: [
        {
          id: 'hao-1',
          tenant_id: TENANT_ID,
          hat_id: HAT_Y,
          agent_id: AGENT_ID,
          enabled: true,
          overlay_prompt_fragment: 'Prioritize meetings with investors.',
          routing_overrides_json: {},
          created_at: new Date(),
          updated_at: new Date(),
        },
      ],
      task_prompt_revision: [
        {
          id: 'tpr-1',
          tenant_id: TENANT_ID,
          revision_number: 1,
          status: 'draft',
          name: 'Global task prompt',
          description: 'Default all-tasks prompt used by every AI Employee.',
          global_prompt: 'Global task prompt base for every AI Employee.',
          overlay_prompt: 'Global overlay for task execution.',
          protocol_policy_json: {
            default_protocol: 'execution',
            overlays: {
              plan: 'Plan overlay text.',
              research: 'Research overlay text.',
              analysis: 'Analysis overlay text.',
              draft: 'Draft overlay text.',
              execution: 'Execution overlay text.',
              coordination: 'Coordination overlay text.',
            },
            required_sections: {
              plan: ['objective', 'context_used'],
              research: ['sources', 'findings'],
              analysis: ['diagnosis', 'recommendation'],
              draft: ['draft', 'next_steps'],
              execution: ['actions', 'result'],
              coordination: ['message', 'targets'],
            },
          },
          tool_policy_json: {
            injected_tools: ['tasks.read_current'],
            blocked_tools: ['web_page_extract'],
            allowed_categories: ['task', 'context'],
            blocked_categories: ['web'],
          },
          context_policy_json: {
            enabled_sources: ['task', 'hat', 'workspace_brief'],
            required_sources: ['task'],
            blocked_sources: ['memory'],
          },
          revision_hash: 'hash-tpr-1',
          published_at: null,
          created_by_user_profile_id: null,
          updated_by_user_profile_id: null,
          created_at: new Date(),
          updated_at: new Date(),
        },
      ],
    }

    const getInjectionBlock = vi.fn(async (_tenantId: string, hatId: string) => ({
      injection_hash: `hash-${hatId}-A`,
      injection_block: {
        prompt_fragment: `Scope ${hatId}`,
        context_pack: { compact_summary: `Summary ${hatId}` },
      },
    }))
    const getUnassignedInjectionBlock = vi.fn(async () => ({
      injection_hash: 'hash-unassigned',
      injection_block: {
        prompt_fragment: null,
        context_pack: { compact_summary: 'Unassigned' },
      },
    }))

    const service = new AgentRuntimeService(
      new FakeDb(rowsByTable) as any,
      {
        getInjectionBlock,
        getUnassignedInjectionBlock,
      } as any,
      {
        getActiveRevision: vi.fn(async () => rowsByTable.task_prompt_revision[0]),
      } as any
    )

    const first = await service.getResolvedPromptPreview(TENANT_ID, AGENT_ID, HAT_Y)
    expect(getInjectionBlock).toHaveBeenCalledWith(TENANT_ID, HAT_Y)
    expect(getInjectionBlock).not.toHaveBeenCalledWith(TENANT_ID, HAT_X)
    expect(first.prompt_segments.map((segment) => segment.slot)).toEqual([
      'agent_core',
      'task_global_prompt',
      'task_protocol_overlay',
      'user_overlay',
      'hat_injection',
      'hat_agent_overlay',
    ])
    expect(first.resolved).toMatchSnapshot()
    expect(first.resolved.final_prompt).toContain('You are an operations specialist.')
    expect(first.resolved.final_prompt).toContain('Prefer concise updates.')
    expect(first.resolved.final_prompt).toContain(`Scope ${HAT_Y}`)
    expect(first.resolved.final_prompt).toContain('Prioritize meetings with investors.')

    const same = await service.getResolvedPromptPreview(TENANT_ID, AGENT_ID, HAT_Y)
    expect(same.injection_hash).toBe(first.injection_hash)

    rowsByTable.hat_agent_overlay[0].overlay_prompt_fragment = 'Changed overlay'
    const overlayChanged = await service.getResolvedPromptPreview(TENANT_ID, AGENT_ID, HAT_Y)
    expect(overlayChanged.injection_hash).not.toBe(first.injection_hash)

    getInjectionBlock.mockResolvedValueOnce({
      injection_hash: `hash-${HAT_Y}-B`,
      injection_block: {
        prompt_fragment: `Scope ${HAT_Y}`,
        context_pack: { compact_summary: `Summary changed ${HAT_Y}` },
      },
    })
    const metaChanged = await service.getResolvedPromptPreview(TENANT_ID, AGENT_ID, HAT_Y)
    expect(metaChanged.injection_hash).not.toBe(overlayChanged.injection_hash)
  })
})
