import { describe, expect, it } from 'vitest'

import { resolveChatCancellationTarget } from './ChatCancellationState'

describe('resolveChatCancellationTarget', () => {
  it('does not reinterpret the historical last run of an idle thread as active', () => {
    expect(
      resolveChatCancellationTarget({
        thread_agent_status: 'idle',
        thread_last_agent_run_id: 'completed-run',
        session: { active_run_id: null, lock_status: 'idle' },
      })
    ).toEqual({
      thread_was_active: false,
      session_was_active: false,
      candidate_run_id: null,
    })
  })

  it('prefers the canonical active session run', () => {
    expect(
      resolveChatCancellationTarget({
        thread_agent_status: 'processing',
        thread_last_agent_run_id: 'stale-thread-run',
        session: { active_run_id: 'active-session-run', lock_status: 'processing' },
      })
    ).toEqual({
      thread_was_active: true,
      session_was_active: true,
      candidate_run_id: 'active-session-run',
    })
  })

  it('uses the thread run only while the thread is actively yielding', () => {
    expect(
      resolveChatCancellationTarget({
        thread_agent_status: 'yielding',
        thread_last_agent_run_id: 'yielding-run',
        session: { active_run_id: null, lock_status: 'idle' },
      })
    ).toEqual({
      thread_was_active: true,
      session_was_active: true,
      candidate_run_id: 'yielding-run',
    })
  })
})
