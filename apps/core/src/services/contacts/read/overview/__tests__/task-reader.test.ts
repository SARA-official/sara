import { describe, expect, it } from 'vitest'
import { presentTask } from '../../../work/task-reader'

describe('W03-A2 task reader', () => {
  it('returns a real task preview and does not make a paused task ready', () => {
    expect(
      presentTask({
        id: '00000000-0000-4000-8000-000000000020',
        title: 'Prepare briefing',
        status: 'todo',
        control_state: 'active',
        due_date: new Date('2026-09-20T10:00:00.000Z'),
        next_action: 'Review the source notes',
      })
    ).toEqual({
      id: '00000000-0000-4000-8000-000000000020',
      href: '/tasks/00000000-0000-4000-8000-000000000020',
      title: 'Prepare briefing',
      status: 'todo',
      dueAt: '2026-09-20T10:00:00.000Z',
      nextAction: 'Review the source notes',
      ready: true,
    })
    expect(
      presentTask({
        id: '00000000-0000-4000-8000-000000000021',
        title: 'Paused work',
        status: 'in_progress',
        control_state: 'paused',
        due_date: null,
        next_action: null,
      }).ready
    ).toBe(false)
  })
})
