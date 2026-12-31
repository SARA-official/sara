import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../services/TaskRealtimeService', () => ({
  publishTaskRealtimeEvent: vi.fn(),
}))

import { publishTaskRealtimeEvent } from '../../../services/TaskRealtimeService'
import {
  HEADLESS_TASK_MODEL_UNAVAILABLE_NOTE,
  reportHeadlessTaskModelUnavailable,
} from './loopLifecycle'

const TENANT = '11111111-1111-4111-8111-111111111111'
const TASK = '22222222-2222-4222-8222-222222222222'
const AGENT = '33333333-3333-4333-8333-333333333333'

function context(comments: Array<{ author_agent_id: string | null; body: string }> = []) {
  return {
    task: {
      id: TASK,
      created_by_user_profile_id: null,
      assignee_user_profile_id: null,
    },
    comments,
  } as never
}

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

describe('ownerless Task model failure visibility', () => {
  it('writes one attributed Task-visible configuration note without borrowing a user', async () => {
    const writes: Record<string, unknown>[] = []
    const db = {
      insertInto: (table: string) => {
        expect(table).toBe('task_comment')
        return {
          values: (values: Record<string, unknown>) => {
            writes.push(values)
            return {
              returning: () => ({ executeTakeFirstOrThrow: async () => ({ id: 'note-id' }) }),
            }
          },
        }
      },
    } as never

    await reportHeadlessTaskModelUnavailable({
      db,
      context: context(),
      tenantId: TENANT,
      agentId: AGENT,
    })

    expect(writes).toMatchObject([
      {
        task_id: TASK,
        tenant_id: TENANT,
        author_agent_id: AGENT,
        author_user_profile_id: null,
        body: HEADLESS_TASK_MODEL_UNAVAILABLE_NOTE,
      },
    ])
    expect(publishTaskRealtimeEvent).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT, taskId: TASK, kind: 'task.comment.created' })
    )
  })

  it('does not duplicate an already visible note on retry', async () => {
    const insertInto = vi.fn()
    await reportHeadlessTaskModelUnavailable({
      db: { insertInto } as never,
      context: context([
        { author_agent_id: AGENT, body: HEADLESS_TASK_MODEL_UNAVAILABLE_NOTE },
      ]),
      tenantId: TENANT,
      agentId: AGENT,
    })
    expect(insertInto).not.toHaveBeenCalled()
    expect(publishTaskRealtimeEvent).not.toHaveBeenCalled()
  })
})
