import { describe, expect, it } from 'vitest'

import type { TaskHistoryEntry } from '@/lib/api/tasks'

import { toTaskHistoryRows } from '../history'

function entry(overrides: Partial<TaskHistoryEntry> = {}): TaskHistoryEntry {
  return {
    id: 'entry-1',
    activity_id: 'activity-1',
    entity: 'task',
    entity_id: 'task-1',
    label: 'Renew the maintenance contract',
    action: 'update',
    op: 'U',
    actor_type: 'user',
    actor_label: 'Ada Lovelace',
    actor_avatar_url: null,
    actor_subtitle: 'Operations',
    changed_fields: ['status'],
    before: { status: 'todo' },
    after: { status: 'done' },
    patch: { status: 'done' },
    created_at: '2026-08-20T09:00:00.000Z',
    ...overrides,
  }
}

describe('a revision becomes a named history row and a tone', () => {
  it('carries the authorized actor label alongside the action, entity and actor kind', () => {
    const [row] = toTaskHistoryRows([entry()])

    expect(row).toMatchObject({
      actionKey: 'action.update',
      entityKey: 'entity.task',
      actorKindKey: 'actorKind.user',
      actorLabel: 'Ada Lovelace',
      sentenceAction: 'changed',
      statusChange: { from: 'todo', to: 'done' },
      tone: 'changed',
      at: '2026-08-20T09:00:00.000Z',
    })
    expect(JSON.stringify(row)).toContain('Ada Lovelace')
  })

  it.each(['', '   '])(
    'keeps the actor-kind fallback when the authorized label is %j',
    (actorLabel) => {
      const [row] = toTaskHistoryRows([entry({ actor_label: actorLabel })])

      expect(row?.actorLabel).toBeNull()
      expect(row?.actorKindKey).toBe('actorKind.user')
    }
  )

  it('carries no column name, no patch and no before/after row', () => {
    const serialised = JSON.stringify(toTaskHistoryRows([entry({ changed_fields: ['status'] })]))

    expect(serialised).not.toContain('changed_fields')
    expect(serialised).not.toContain('patch')
    expect(serialised).not.toContain('before')
  })

  it.each([
    ['create', 'action.create', 'created'],
    ['update', 'action.update', 'changed'],
    ['delete', 'action.delete', 'removed'],
    ['soft_delete', 'action.softDelete', 'removed'],
    ['restore', 'action.restore', 'restored'],
  ])('maps %s onto %s', (action, actionKey, tone) => {
    const [row] = toTaskHistoryRows([entry({ action: action as TaskHistoryEntry['action'] })])

    expect(row?.actionKey).toBe(actionKey)
    expect(row?.tone).toBe(tone)
  })

  it('falls back to the generic key for an action it has no name for', () => {
    const [row] = toTaskHistoryRows([
      entry({ action: 'archive' as unknown as TaskHistoryEntry['action'] }),
    ])

    expect(row?.actionKey).toBe('action.other')
    expect(row?.tone).toBe('changed')
  })

  it('falls back for an entity and an actor kind it has no name for', () => {
    const [row] = toTaskHistoryRows([
      entry({
        entity: 'attachment' as unknown as TaskHistoryEntry['entity'],
        actor_type: 'webhook' as unknown as TaskHistoryEntry['actor_type'],
      }),
    ])

    expect(row?.entityKey).toBe('entity.other')
    expect(row?.actorKindKey).toBe('actorKind.system')
  })

  it('names the fields it knows, in its own order, and never the column', () => {
    const [row] = toTaskHistoryRows([entry({ changed_fields: ['due_date', 'status', 'title'] })])

    expect(row?.fieldKeys).toEqual(['field.title', 'field.status', 'field.dueDate'])
  })

  it('folds both assignee columns into one named change', () => {
    const [row] = toTaskHistoryRows([
      entry({ changed_fields: ['assignee_user_profile_id', 'assigned_agent_id'] }),
    ])

    expect(row?.fieldKeys).toEqual(['field.assignee'])
  })

  it('collapses every column it cannot name into one "something else"', () => {
    const [row] = toTaskHistoryRows([
      entry({ changed_fields: ['title', 'hat_id', 'goal_id', 'agent_loop_version'] }),
    ])

    expect(row?.fieldKeys).toEqual(['field.title', 'fieldOther'])
  })

  it('states nothing about fields when the revision named none', () => {
    const [row] = toTaskHistoryRows([entry({ action: 'create', changed_fields: [] })])

    expect(row?.fieldKeys).toEqual([])
  })

  it('says that the author withdrew his proposal, and only then', () => {
    const closed = (actor_type: TaskHistoryEntry['actor_type'], closed_reason: string) =>
      toTaskHistoryRows([entry({
        actor_type, actor_label: 'Claude', changed_fields: ['closed_reason', 'status', 'outcome'],
        before: { status: 'backlog', outcome: null }, after: { status: 'cancelled', outcome: 'replaced', closed_reason },
      })])[0]

    expect(closed('agent', 'Von Claude zurückgezogen: Doppelt.')).toMatchObject({ sentenceAction: 'withdrawn', statusChange: null })
    expect(closed('agent', 'Doppelt.')?.sentenceAction).toBe('changed')
    expect(closed('user', 'Von Claude zurückgezogen: Doppelt.')?.sentenceAction).toBe('changed')
  })

  it('puts the newest entry first and keeps the backend order within one instant', () => {
    const rows = toTaskHistoryRows([
      entry({ id: 'older', created_at: '2026-08-19T09:00:00.000Z' }),
      entry({ id: 'same-a', created_at: '2026-08-21T09:00:00.000Z' }),
      entry({ id: 'same-b', created_at: '2026-08-21T09:00:00.000Z' }),
    ])

    expect(rows.map((row) => row.id)).toEqual(['same-a', 'same-b', 'older'])
  })
})
