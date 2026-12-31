import { describe, expect, it } from 'vitest'
import { isStatusKey, STATUS_KEYS, STATUS_TONE, STATUS_TRANSLATION_KEY } from './status-keys'

const TASK_WORKFLOW_KEYS = [
  'backlog',
  'todo',
  'in_progress',
  'review',
  'done',
  'cancelled',
] as const

describe('task workflow status keys', () => {
  it('publishes every persisted task workflow value as a canonical status key', () => {
    expect(STATUS_KEYS).toEqual(expect.arrayContaining([...TASK_WORKFLOW_KEYS]))
    for (const key of TASK_WORKFLOW_KEYS) expect(isStatusKey(key)).toBe(true)
  })

  it('maps the added workflow values to stable translation keys and semantic tones', () => {
    expect(STATUS_TRANSLATION_KEY).toMatchObject({
      backlog: 'status.backlog',
      todo: 'status.todo',
      in_progress: 'status.inProgress',
      review: 'status.review',
      done: 'status.done',
    })
    expect(STATUS_TONE).toMatchObject({
      backlog: 'neutral',
      todo: 'info',
      in_progress: 'progress',
      review: 'attention',
      done: 'success',
    })
  })
})
