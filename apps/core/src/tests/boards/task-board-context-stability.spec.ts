import { describe, expect, it, vi } from 'vitest'
import { buildTaskContextUpdatePatch } from '../../services/TaskService'

vi.mock('../../config/database', () => ({
  getDatabase: vi.fn(() => ({})),
}))
vi.mock('../../ai-employees/registry', () => ({
  getDefaultNewTaskAgentLoopVersionId: vi.fn(() => 'test-loop'),
}))
vi.mock('../../services/ActivityEventService', () => ({
  activityEventService: {},
}))
vi.mock('../../services/KnowledgeJobService', () => ({
  getKnowledgeJobService: vi.fn(),
}))
vi.mock('../../services/NotificationService', () => ({
  notificationService: {},
}))
vi.mock('../../services/TaskBoardService', () => ({
  taskBoardService: {},
}))
vi.mock('../../services/TaskRealtimeService', () => ({
  publishTaskRealtimeEvent: vi.fn(),
}))
vi.mock('../../services/logging/AuditLogService', () => ({
  auditLogService: {},
}))
vi.mock('../../services/logging/TelemetryService', () => ({
  telemetryService: {},
}))
vi.mock('../../services/prepared-metadata', () => ({
  preparedObjectRegistrationService: {},
}))

const existingContext = {
  project_id: 'project-existing',
  initiative_id: 'initiative-existing',
  goal_id: 'goal-existing',
  hat_id: 'hat-existing',
}

describe('Task Board context stability', () => {
  it.each([
    ['assigns', 'board-next'],
    ['removes', null],
  ] as const)('%s legacy Board placement without changing intrinsic context', (_label, boardId) => {
    const patch = buildTaskContextUpdatePatch({ boardId })

    expect(patch).toStrictEqual({ board_id: boardId })
    expect({ ...existingContext, ...patch }).toStrictEqual({
      ...existingContext,
      board_id: boardId,
    })
  })

  it('does not clear Board placement when intrinsic context is explicitly updated', () => {
    expect(buildTaskContextUpdatePatch({ projectId: 'project-next' })).toStrictEqual({
      project_id: 'project-next',
      goal_id: null,
    })
    expect(buildTaskContextUpdatePatch({ initiativeId: 'initiative-next' })).toStrictEqual({
      initiative_id: 'initiative-next',
      goal_id: null,
    })
  })

  it('keeps explicit context changes independent when Board placement is also supplied', () => {
    expect(
      buildTaskContextUpdatePatch({
        boardId: 'board-next',
        initiativeId: 'initiative-next',
      })
    ).toStrictEqual({
      board_id: 'board-next',
      initiative_id: 'initiative-next',
      goal_id: null,
    })
  })
})
