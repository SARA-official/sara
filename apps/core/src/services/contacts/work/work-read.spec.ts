import { describe, expect, it } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import type { AIProposalTable } from '../../../config/database'
import { ContactProposalReader } from './proposal-reader'
import { contactTaskPredicate } from './task-reader'
import { presentTask } from './task-reader'

describe('W08-A1 work continuation', () => {
  it('uses the physical Schema V1 person_id task link', () => {
    const db = new Kysely({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    const compiled = contactTaskPredicate('tenant-id', 'contact-id').compile(db)
    expect(compiled.sql).toContain('person_id =')
    expect(compiled.sql).not.toContain('contact_id =')
    expect(compiled.sql).toContain('tenant_id =')
    expect(compiled.parameters).toContain('tenant-id')
    expect(compiled.parameters).toContain('contact-id')
  })
  it('preserves canonical proposal identifiers and reports the remaining page', async () => {
    const rows = [0, 1, 2].map((n) => ({
      id: `00000000-0000-4000-8000-00000000000${n}`,
      tenant_id: '00000000-0000-4000-8000-000000000010',
      interaction_id: '00000000-0000-4000-8000-000000000011',
      agent_id: '00000000-0000-4000-8000-000000000012',
      person_id: '00000000-0000-4000-8000-000000000013',
      project_id: null,
      source_automation_run_id: null,
      type: 'draft_reply',
      status: 'proposed',
      title: `Proposal ${n}`,
      original_text: 'Source text',
      final_text: null,
      was_edited: false,
      created_at: new Date('2026-09-01T00:00:00Z'),
      updated_at: new Date('2026-09-01T00:00:00Z'),
      accepted_at: null,
      executed_at: null,
    })) as AIProposalTable[]
    const reader = new ContactProposalReader({ list: async () => rows })
    const first = await reader.read(rows[0]!.tenant_id, rows[0]!.person_id!, 2)
    expect(first).toMatchObject({ total: 3, nextOffset: 2, quality: 'complete' })
    expect(first.items.map((item) => item.id)).toEqual([rows[0]!.id, rows[1]!.id])
    expect(first.items[0]?.href).toBeNull()
    const second = await reader.read(rows[0]!.tenant_id, rows[0]!.person_id!, 2, first.nextOffset!)
    expect(second).toMatchObject({ total: 3, nextOffset: null })
    expect(second.items[0]?.id).toBe(rows[2]!.id)
  })

  it('links task IDs to the canonical task detail route', () => {
    expect(
      presentTask({
        id: '00000000-0000-4000-8000-000000000020',
        title: 'Follow up',
        status: 'todo',
        control_state: 'active',
        due_date: null,
        next_action: 'Call',
      }).href
    ).toBe('/tasks/00000000-0000-4000-8000-000000000020')
  })
})
