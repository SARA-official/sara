import { type Kysely, type Transaction } from 'kysely'
import type { Database } from '../config/database'
import type { RequestActorContext } from './logging/types'
import {
  boardService,
  type LegacyCreateBoardInput,
  type LegacyUpdateBoardInput,
  BoardService,
  type TaskBoard,
  type TaskBoardOwnerOptions,
  type TaskBoardTaskContext,
} from './BoardService'

export type {
  LegacyCreateBoardInput,
  LegacyUpdateBoardInput,
  TaskBoard,
  TaskBoardOwnerOptions,
  TaskBoardOwnerType,
  TaskBoardTaskContext,
} from './BoardService'

/**
 * Compatibility facade for `/api/task-boards` and the legacy Task service.
 *
 * BoardService is the sole domain owner. This class intentionally contains no
 * persistence or mutation rules of its own.
 */
export class TaskBoardService {
  constructor(private readonly boards: BoardService = boardService) {}

  list(tenantId: string, options: { includeArchived?: boolean } = {}): Promise<TaskBoard[]> {
    return this.boards.list(tenantId, options)
  }

  getByIdForTenant(
    id: string,
    tenantId: string,
    options: { includeArchived?: boolean } = {}
  ): Promise<TaskBoard | null> {
    return this.boards.get(id, tenantId, options)
  }

  create(input: LegacyCreateBoardInput): Promise<TaskBoard> {
    return this.boards.createLegacy(input)
  }

  update(id: string, tenantId: string, input: LegacyUpdateBoardInput, actor?: RequestActorContext): Promise<TaskBoard> {
    return this.boards.updateLegacy(id, tenantId, input, actor)
  }

  archive(id: string, tenantId: string, actor?: RequestActorContext): Promise<TaskBoard> {
    return this.boards.archive(id, tenantId, actor)
  }

  getOwnerOptions(tenantId: string): Promise<TaskBoardOwnerOptions> {
    return this.boards.getOwnerOptions(tenantId)
  }

  getTaskContextForBoard(
    executor: Kysely<Database> | Transaction<Database>,
    boardId: string,
    tenantId: string
  ): Promise<TaskBoardTaskContext> {
    return this.boards.getTaskContextForBoard(executor, boardId, tenantId)
  }
}

export const taskBoardService = new TaskBoardService(boardService)
