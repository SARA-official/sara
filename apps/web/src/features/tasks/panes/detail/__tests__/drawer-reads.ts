/**
 * Test-only doubles for every read the open drawer makes.
 *
 * The drawer is four sections and a header, and five of them fetch: Steps, Result, What happened,
 * Comments and the Board membership editor. A suite that doubled only the two it happened to think
 * about left the other three pointed at `getApiBaseUrl()` — which in a test run is
 * `http://localhost:3001`, the Core that is actually listening on this host. The suite still passed:
 * a rejected read renders as a section that could not be read, which is a legal state. What it
 * really did was make three unauthenticated requests per test against a live server and paper over
 * the answer.
 *
 * So the doubles live here rather than in each suite: one list, extended in one place when the
 * drawer grows a sixth read. `forbidDrawerNetwork` is the part that makes an omission fail loudly
 * instead of quietly — with it installed, a transport this file forgot throws by name.
 */

import { vi } from 'vitest'

import type { TaskResultValidation } from '@/lib/api/tasks'
import type { TaskBoardMembershipsResponse } from '@/lib/api/task-board-memberships'

/** The validation answer for a task with no result: nothing to check, nothing missing. */
export function emptyResultValidation(taskId = 'task-1'): TaskResultValidation {
  return {
    task_id: taskId,
    result_id: null,
    protocol: { protocol_id: null, source: 'none', required_sections: [], required_context: [] },
    result_status: null,
    result_type: null,
    is_valid: false,
    can_finalize: false,
    missing_context_sources: [],
    missing_result_fields: [],
    missing_sections: [],
    reasons: [],
    warnings: [],
  } as unknown as TaskResultValidation
}

/** The membership answer for a task on no additional Board. */
export function emptyBoardMemberships(taskId = 'task-1'): TaskBoardMembershipsResponse {
  return { task_id: taskId, primary_board_id: null, memberships: [] }
}

/**
 * Every `@/lib/api/tasks` function the drawer calls, doubled.
 *
 * Spread over `importOriginal()` inside a `vi.mock` factory. Each suite reaches its own doubles
 * through `vi.mocked(...)` on the imported module, so a test that wants a different answer says so
 * without a second mock declaration.
 */
export function taskTransportDoubles() {
  return {
    getTaskById: vi.fn(async (id: string) => ({ id, title: 'Parent task' })),
    getTaskChildren: vi.fn(async () => []),
    createTask: vi.fn(),
    getTaskComments: vi.fn(async () => []),
    createTaskComment: vi.fn(),
    getTaskSubtasks: vi.fn(async () => []),
    createTaskSubtask: vi.fn(),
    updateTaskSubtask: vi.fn(),
    deleteTaskSubtask: vi.fn(),
    getTaskHistory: vi.fn(async () => []),
    getTaskResults: vi.fn(async () => []),
    getTaskResultValidation: vi.fn(async () => emptyResultValidation()),
  }
}

/** The Boards list behind the drawer's primary-Board row. */
export function taskBoardsTransportDoubles() {
  return { getTaskBoards: vi.fn(async () => []) }
}

/** The additional-Boards editor's own three calls. */
export function taskBoardMembershipTransportDoubles() {
  return {
    getTaskBoardMemberships: vi.fn(async () => emptyBoardMemberships()),
    setExplicitTaskBoardMembership: vi.fn(),
    clearExplicitTaskBoardMembership: vi.fn(),
  }
}

/**
 * Turns an un-doubled read into a failing test rather than a live request.
 *
 * Call it from `beforeEach` after the mocks are declared. Nothing in the drawer is allowed to reach
 * the network in a unit test, so `fetch` itself is the assertion.
 */
export function forbidDrawerNetwork(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown) => {
      throw new Error(
        `A drawer unit test reached the network: ${String(input)}. Add the transport to ` +
          'panes/detail/__tests__/drawer-reads.ts instead of letting the suite call a real server.'
      )
    })
  )
}
