import { describe, expect, it, vi } from 'vitest'

import {
  PublicChatHarnessProcessProbe,
  parsePublicChatHarnessProcessOutput,
  publicChatReportToHarnessProbeResult,
} from './PublicChatHarnessProcessProbe'

interface DeleteQueryStub {
  where(...args: unknown[]): DeleteQueryStub
  execute(): Promise<void>
}

describe('publicChatReportToHarnessProbeResult', () => {
  it('extracts one bounded report from process logs with nested JSON and trailing output', () => {
    const parsed = parsePublicChatHarnessProcessOutput(
      'setup {"status":"connected"}\n{\n  "status": "passed",\n  "scenario": "moco_latest",\n  "selected_tool_hints_sent": false,\n  "nested": {"ok": true}\n}\ntrailing log'
    )

    expect(parsed).toEqual({
      status: 'passed',
      scenario: 'moco_latest',
      selected_tool_hints_sent: false,
      nested: { ok: true },
    })
  })

  it('deletes a retained smoke thread even when the child report failed', async () => {
    const execute = vi.fn(async () => ({
      exitCode: 1,
      stdout: JSON.stringify({
        status: 'failed',
        scenario: 'moco_latest',
        selected_tool_hints_sent: false,
        thread_id: 'thread-1',
        error: 'model failed',
      }),
      stderr: '',
    }))
    const executeDelete = vi.fn(async () => undefined)
    const deleteQuery: DeleteQueryStub = {
      where: vi.fn(() => deleteQuery),
      execute: executeDelete,
    }
    const db = { deleteFrom: vi.fn(() => deleteQuery) }
    const probe = new PublicChatHarnessProcessProbe(db as any, 'tenant-1', {
      executeProcess: execute,
    })

    await expect(probe.run()).rejects.toThrow('Public chat harness probe failed')

    expect(db.deleteFrom).toHaveBeenCalledWith('chat_threads')
    expect(executeDelete).toHaveBeenCalledTimes(1)
  })

  it('projects only bounded operational facts from a successful public smoke report', () => {
    const result = publicChatReportToHarnessProbeResult({
      wallClockMs: 1_234,
      persistedResultBytes: 4_096,
      report: {
        status: 'passed',
        selected_tool_hints_sent: false,
        session_reused: true,
        unique_session_count: 1,
        thread_agent_status: 'idle',
        assistant_content_preview: 'must not enter the observation',
        cancellation: { run_id: 'run-cancelled', stream: { errors: [] } },
        turns: [
          { runtime_tools: ['connected_system_read'], stream: { errors: [] } },
          { runtime_tools: [], stream: { errors: [] } },
          { runtime_tools: [], stream: { errors: [] } },
        ],
      },
    })

    expect(result).toEqual({
      status: 'passed',
      wall_clock_ms: 1_234,
      session_reused: true,
      unique_session_count: 1,
      cancellation_accepted: true,
      cancellation_late_final_count: 0,
      completed_turn_final_counts: [1, 1, 1],
      persisted_result_bytes: 4_096,
      security_invariants_passed: true,
    })
    expect(JSON.stringify(result)).not.toContain('must not enter')
  })
})
