import { z } from 'zod'

import type { CoreEngineResult } from '../coreengine'
import { OperationError } from '../utils/errors'

const archiveRequestSchema = z
  .object({
    confirmed: z.literal(true),
    expected_updated_at: z.string().datetime({ offset: true }),
  })
  .strict()

export type InitiativeArchiveRequest = z.infer<typeof archiveRequestSchema>

export type InitiativeArchiveRequestFailure = {
  statusCode: 400 | 409
  body: {
    error: {
      message: string
      code: 'ARCHIVE_CONFIRMATION_REQUIRED' | 'INVALID_ARCHIVE_REQUEST'
      details?: z.ZodIssue[]
    }
  }
}

export type InitiativeArchiveExecutionFailure = {
  statusCode: number
  body: {
    error: {
      message: string
      code: string
    }
    trace_id: string
  }
}

export function parseInitiativeArchiveRequest(
  body: unknown
):
  | { success: true; data: InitiativeArchiveRequest }
  | { success: false; failure: InitiativeArchiveRequestFailure } {
  const candidate = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  if (candidate.confirmed !== true) {
    return {
      success: false,
      failure: {
        statusCode: 409,
        body: {
          error: {
            message: 'Explicit archive confirmation is required.',
            code: 'ARCHIVE_CONFIRMATION_REQUIRED',
          },
        },
      },
    }
  }

  const parsed = archiveRequestSchema.safeParse(candidate)
  if (!parsed.success) {
    return {
      success: false,
      failure: {
        statusCode: 400,
        body: {
          error: {
            message: 'A valid expected_updated_at timestamp is required.',
            code: 'INVALID_ARCHIVE_REQUEST',
            details: parsed.error.issues,
          },
        },
      },
    }
  }

  return { success: true, data: parsed.data }
}

export function isVerifiedArchiveMutation(input: {
  result: CoreEngineResult
  expectedUpdatedAt: Date
  initiative: {
    status: string
    archived_at: Date | null
    updated_at: Date
  } | null
}): boolean {
  return Boolean(
    input.result.status === 'success' &&
    input.result.execution.status === 'executed' &&
    input.result.execution.mutation_count === 1 &&
    input.initiative?.status === 'archived' &&
    input.initiative.archived_at &&
    input.initiative.updated_at.getTime() > input.expectedUpdatedAt.getTime()
  )
}

function operationErrorFromResult(result: CoreEngineResult): OperationError | null {
  const details = result.errors[0]?.details
  if (details instanceof OperationError) return details
  if (!details || typeof details !== 'object') return null
  const candidate = details as Record<string, unknown>
  if (typeof candidate.message !== 'string' || typeof candidate.code !== 'string') return null
  return new OperationError(
    candidate.message,
    candidate.code,
    typeof candidate.statusCode === 'number' ? candidate.statusCode : 400
  )
}

export function getInitiativeArchiveExecutionFailure(
  result: CoreEngineResult
): InitiativeArchiveExecutionFailure | null {
  if (
    result.status === 'success' &&
    result.execution.status === 'executed' &&
    result.execution.mutation_count === 1
  ) {
    return null
  }

  const operationError = operationErrorFromResult(result)
  const firstError = result.errors[0]
  const code = operationError?.code || firstError?.code || 'ARCHIVE_NOT_EXECUTED'
  const message =
    operationError?.message || firstError?.message || 'Initiative archive did not execute.'
  let statusCode = operationError?.statusCode ?? 400
  if (result.status === 'denied') statusCode = 403
  else if (code === 'NOT_FOUND') statusCode = 404
  else if (
    code === 'STALE_INITIATIVE' ||
    code === 'ARCHIVE_CONFIRMATION_REQUIRED' ||
    code === 'ARCHIVE_NOT_EXECUTED' ||
    result.status === 'needs_input' ||
    result.status === 'queued' ||
    result.execution.status === 'noop'
  ) {
    statusCode = 409
  }

  return {
    statusCode,
    body: {
      error: { message, code },
      trace_id: result.trace_id,
    },
  }
}
