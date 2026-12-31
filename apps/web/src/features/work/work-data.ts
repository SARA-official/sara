'use client'

/**
 * Data bindings for Work's supported actions.
 *
 * Work reuses the task and note domains. A task assigned to the current user remains a workspace
 * task; this module does not turn task assignment into private ownership or an intake queue.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import {
  WorkCaptureListResponseSchema,
  WorkCaptureResponseSchema,
  type TaskReadModelQuery,
  type WorkCapture,
  type WorkCaptureAction,
  type WorkCaptureDispositionRequest,
  type WorkCaptureListResponse,
  type WorkCaptureMediaSlot,
  type WorkCaptureResponse,
  type WorkCaptureTriageRequest,
  type WorkCaptureView,
} from '@sara/contracts'

import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'
import type { CurrentUserProfile } from '@/lib/current-user-profile'
import type { TaskPageView } from '@/features/tasks/model/read-model'
import { taskKeys } from '@/features/tasks/model/query-keys'
import {
  useTaskReadModel,
  type UseTaskReadModelOptions,
} from '@/features/tasks/data/tasks-read-model'
import { useWorkReadScope } from './work-read-data'

export { useTaskMove as useUpdateWorkTaskStatus } from '@/features/tasks/data/use-task-move'

/** The read model's normal page size, with further pages available through its page contract. */
export const WORK_TASK_PAGE_SIZE = 50

/** Work accepts the same server-side filters and pagination as the canonical Tasks reader. */
export type WorkTaskPageQuery = TaskReadModelQuery

/** Read one server-filtered task page; callers must expose `pageInfo` when further pages exist. */
export function useWorkTaskPage(query: WorkTaskPageQuery, options: UseTaskReadModelOptions = {}) {
  return useTaskReadModel(query, options)
}

/** Resolve the authenticated profile row id returned by GET /api/user/profile. */
export function getWorkProfileId(
  profile: (CurrentUserProfile & { id?: unknown }) | null | undefined
): string | null {
  const id = profile?.id
  return typeof id === 'string' && id.trim() ? id.trim() : null
}

// Work text is persisted as a private capture first. Disposition is a single server decision;
// this feature never creates a Note or Task separately before recording its receipt.

export interface CreateWorkCaptureInput {
  client_request_id: string
  source_kind?: 'text' | 'media'
  media_manifest?: WorkCaptureMediaSlot[]
  raw_text: string
}

export class WorkCaptureApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly payload: unknown
  ) {
    super(message)
    this.name = 'WorkCaptureApiError'
  }
}

export function getWorkCaptureApiErrorCode(error: unknown): string | null {
  if (!(error instanceof WorkCaptureApiError)) return null
  const envelope = error.payload as { error?: { code?: unknown } } | null
  return typeof envelope?.error?.code === 'string' ? envelope.error.code : null
}

/** The safe, whitelisted `details.reason` of a capture error, when Core sent one. */
export function getWorkCaptureApiErrorReason(error: unknown): string | null {
  if (!(error instanceof WorkCaptureApiError)) return null
  const envelope = error.payload as { error?: { details?: { reason?: unknown } } } | null
  const reason = envelope?.error?.details?.reason
  return typeof reason === 'string' ? reason : null
}

async function captureRequest(path: string, init?: RequestInit): Promise<unknown> {
  const headers = {
    ...(await getAuthHeaders()),
    ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
    ...(init?.headers ?? {}),
  }
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    headers,
    cache: 'no-store',
  })
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const envelope = payload as { error?: { message?: unknown } } | null
    const message =
      typeof envelope?.error?.message === 'string'
        ? envelope.error.message
        : `Work capture request failed (${response.status}).`
    throw new WorkCaptureApiError(message, response.status, payload)
  }
  return payload
}

export const workCaptureKeys = {
  all: ['work-captures'] as const,
  subject: (scope: { tenantId: string; userId: string }) =>
    ['work-captures', 'tenant', scope.tenantId, 'user', scope.userId] as const,
  page: (
    scope: { tenantId: string; userId: string },
    view: WorkCaptureView,
    state: WorkCapture['state'],
    page: number
  ) => [...workCaptureKeys.subject(scope), 'page', view, state, page] as const,
}

export function useWorkCapturePage(
  view: WorkCaptureView,
  state: WorkCapture['state'],
  page: number,
  enabled = true
) {
  const { scope, loading } = useWorkReadScope()
  const query = useQuery<WorkCaptureListResponse, Error>({
    queryKey: scope
      ? workCaptureKeys.page(scope, view, state, page)
      : [...workCaptureKeys.all, 'unresolved', view, state, page],
    enabled: enabled && scope !== null,
    queryFn: async () => {
      const params = new URLSearchParams({
        view,
        state,
        page: String(page),
        page_size: '20',
      })
      const payload = await captureRequest(`/api/work/captures?${params}`)
      return WorkCaptureListResponseSchema.parse(payload)
    },
  })
  return { ...query, scope, scopeReady: scope !== null && !loading }
}

function useWorkCaptureMutation<TVariables>(
  mutationFn: (variables: TVariables) => Promise<WorkCaptureResponse>,
  invalidateTasks = false
) {
  const queryClient = useQueryClient()
  const { scope } = useWorkReadScope()
  return useMutation<WorkCaptureResponse, Error, TVariables>({
    mutationFn,
    onSettled: (response) => {
      if (scope) {
        void queryClient.invalidateQueries({ queryKey: workCaptureKeys.subject(scope) })
        if (response?.capture.destination?.kind === 'routine') {
          void queryClient.invalidateQueries({
            queryKey: ['work', 'tenant', scope.tenantId, 'user', scope.userId, 'scheduled-automations'],
          })
        }
      }
      if (invalidateTasks) {
        void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
      }
    },
  })
}

export function useCreateWorkCapture() {
  return useWorkCaptureMutation(async (input: CreateWorkCaptureInput) => {
    const payload = await captureRequest('/api/work/captures', {
      method: 'POST',
      body: JSON.stringify(input),
    })
    return WorkCaptureResponseSchema.parse(payload)
  })
}

export function useDisposeWorkCapture() {
  return useWorkCaptureMutation(
    async ({
      id,
      action,
      expectedTriageRequestId,
      routineDraft,
    }: {
      id: string
      action: WorkCaptureAction
      expectedTriageRequestId?: string
      routineDraft?: WorkCaptureDispositionRequest['routine_draft']
    }) => {
      const body: WorkCaptureDispositionRequest = {
        action, expected_triage_request_id: expectedTriageRequestId, routine_draft: routineDraft,
      }
      const payload = await captureRequest(`/api/work/captures/${encodeURIComponent(id)}/disposition`, {
        method: 'POST',
        body: JSON.stringify(body),
      })
      return WorkCaptureResponseSchema.parse(payload)
    },
    true
  )
}

export function useAnalyzeWorkCapture() {
  return useWorkCaptureMutation(
    async ({ id, ...request }: { id: string } & WorkCaptureTriageRequest) => {
      const payload = await captureRequest(`/api/work/captures/${encodeURIComponent(id)}/analyze`, {
        method: 'POST',
        body: JSON.stringify(request),
      })
      return WorkCaptureResponseSchema.parse(payload)
    }
  )
}

export function useDeferWorkCaptureTriage() {
  return useWorkCaptureMutation(
    async ({ id, expectedRequestId }: { id: string; expectedRequestId: string }) => {
      const payload = await captureRequest(
        `/api/work/captures/${encodeURIComponent(id)}/triage/not-now`,
        {
          method: 'POST',
          body: JSON.stringify({ expected_request_id: expectedRequestId }),
        }
      )
      return WorkCaptureResponseSchema.parse(payload)
    }
  )
}

/** Archive preserves the capture and its media; it never invokes a disposition. */
export function useArchiveWorkCapture() {
  return useWorkCaptureMutation(async ({ id, archived }: { id: string; archived: boolean }) => {
    const payload = await captureRequest(
      `/api/work/captures/${encodeURIComponent(id)}/${archived ? 'archive' : 'unarchive'}`,
      { method: 'POST', body: JSON.stringify({}) }
    )
    return WorkCaptureResponseSchema.parse(payload)
  })
}

export function useTrashWorkCapture() {
  return useWorkCaptureMutation(async ({ id }: { id: string }) => {
    const payload = await captureRequest(`/api/work/captures/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    })
    return WorkCaptureResponseSchema.parse(payload)
  })
}

/** Hands a capture over to an explicit recipient; Core creates the assigned Task and the receipt. */
export function useHandOverWorkCapture() {
  return useWorkCaptureMutation(
    async ({
      id,
      requestId,
      firstStep,
      recipient,
      projectId,
      expectedTriageRequestId,
      acceptedAttachments,
    }: {
      /** Exact current versions the owner chose to share with a human recipient. */
      acceptedAttachments?: { asset_id: string; asset_version_id: string }[]
      id: string
      requestId: string
      firstStep: string
      recipient: { kind: 'person' | 'agent'; id: string }
      projectId?: string | null
      expectedTriageRequestId?: string
    }) => {
      const payload = await captureRequest(
        `/api/work/captures/${encodeURIComponent(id)}/disposition`,
        {
          method: 'POST',
          body: JSON.stringify({
            action: 'hand_over',
            request_id: requestId,
            first_step: firstStep,
            recipient,
            ...(projectId ? { project_id: projectId } : {}),
            ...(acceptedAttachments && acceptedAttachments.length > 0
              ? { accepted_attachments: acceptedAttachments }
              : {}),
            ...(expectedTriageRequestId
              ? { expected_triage_request_id: expectedTriageRequestId }
              : {}),
          }),
        }
      )
      return WorkCaptureResponseSchema.parse(payload)
    },
    true
  )
}

/** Shares exact attachment versions with the human recipient of an existing handover receipt. */
export function useShareWorkCaptureAttachments() {
  return useWorkCaptureMutation(
    async ({
      id,
      requestId,
      handoverRequestId,
      recipientProfileId,
      acceptedAttachments,
    }: {
      id: string
      requestId: string
      handoverRequestId: string
      recipientProfileId: string
      acceptedAttachments: { asset_id: string; asset_version_id: string }[]
    }) => {
      const payload = await captureRequest(
        `/api/work/captures/${encodeURIComponent(id)}/disposition`,
        {
          method: 'POST',
          body: JSON.stringify({
            action: 'share_attachments',
            request_id: requestId,
            handover_request_id: handoverRequestId,
            recipient_profile_id: recipientProfileId,
            accepted_attachments: acceptedAttachments,
          }),
        }
      )
      return WorkCaptureResponseSchema.parse(payload)
    },
    true
  )
}

export function useUndoWorkCaptureHandover() {
  return useWorkCaptureMutation(async ({ id, requestId }: { id: string; requestId: string }) => {
    const payload = await captureRequest(
      `/api/work/captures/${encodeURIComponent(id)}/handover/undo`,
      { method: 'POST', body: JSON.stringify({ request_id: requestId }) }
    )
    return WorkCaptureResponseSchema.parse(payload)
  }, true)
}

export function useRestoreWorkCapture() {
  return useWorkCaptureMutation(async ({ id }: { id: string }) => {
    const payload = await captureRequest(`/api/work/captures/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
    })
    return WorkCaptureResponseSchema.parse(payload)
  })
}

export type WorkTaskPage = TaskPageView
