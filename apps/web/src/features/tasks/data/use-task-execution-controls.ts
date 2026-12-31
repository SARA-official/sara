'use client'

import { useEffect, useRef } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { pauseTask, resumeTask, stopTask } from '@/lib/api/tasks'
import { getAiEmployeeManualRunStatus, runAiEmployeeTask } from '@/lib/api/ai-employees'
import { taskKeys } from '../model/query-keys'

export type TaskExecutionCommand = 'pause' | 'resume' | 'stop'

/** Goes with: Core's fixed code where SARA cannot yet carry out tasks. */
const isRunRefused = (error: unknown) =>
  error instanceof Error && error.message === 'AI_EMPLOYEE_RUNS_NOT_AVAILABLE'

/** Control commands remain usable while the durable manual request is queued or running. */
export function useTaskExecutionControls(taskId: string, requesterUserId: string | null) {
  const queryClient = useQueryClient()
  const requestId = useRef<string | null>(null)
  const runBusy = useRef(false)
  const requireRequester = () => {
    if (!requesterUserId) throw new Error('An authenticated user is required for task controls.')
  }
  const refresh = () => queryClient.invalidateQueries({ queryKey: taskKeys.all })
  const control = useMutation({
    mutationFn: async (command: TaskExecutionCommand) => {
      requireRequester()
      if (command === 'pause') return pauseTask(taskId)
      if (command === 'resume') return resumeTask(taskId)
      return stopTask(taskId)
    },
    onSuccess: refresh,
    retry: false,
  })
  const run = useMutation({
    mutationFn: async (logicalRequestId: string) => {
      requireRequester()
      // The server records request.user.id; the UUID is idempotency, never actor authority.
      const receipt = await runAiEmployeeTask({ taskId, request_id: logicalRequestId })
      if (receipt.status !== 'accepted' || !receipt.job_id) {
        throw new Error('The server did not acknowledge a durable manual run request.')
      }
      return receipt
    },
    // An HTTP response can be lost after queue acceptance. Keep the request unresolved and
    // do not offer a retry until the server's durable request identity can reconcile it.

    onError: (error) => {
      // A definite refusal, not a lost response: nothing was queued, so the button works again.
      if (isRunRefused(error)) runBusy.current = false
    },
    onSettled: refresh,
    retry: false,
  })
  const receipt = run.data
  const observation = useQuery({
    queryKey: taskKeys.manualRun(taskId, receipt?.job_id ?? ''),
    queryFn: () => getAiEmployeeManualRunStatus({ taskId, jobId: receipt!.job_id }),
    enabled: Boolean(receipt && requesterUserId),
    refetchInterval: (query) => {
      const state = query.state.data?.manual_run.state
      return state === 'completed' || state === 'failed' ? false : 2000
    },
    retry: false,
  })
  const observed = observation.data?.manual_run
  const terminal = observed?.state === 'completed' || observed?.state === 'failed'
  const tracking = Boolean(receipt && !terminal)
  const runFailed = observed?.state === 'failed' ||
    (observed?.state === 'completed' && observed.result_status === 'failed')
  const runUnconfirmed = observed?.state === 'completed' &&
    !['completed', 'yielded', 'escalated', 'failed'].includes(observed.result_status ?? '')

  useEffect(() => {
    if (!tracking) return
    const timer = setInterval(() => {
      void queryClient.invalidateQueries({ queryKey: taskKeys.history(taskId) })
      void queryClient.invalidateQueries({ queryKey: taskKeys.detail(taskId) })
    }, 2000)
    return () => clearInterval(timer)
  }, [queryClient, taskId, tracking])

  useEffect(() => {
    if (!terminal) return
    runBusy.current = false
    requestId.current = null
    void queryClient.invalidateQueries({ queryKey: taskKeys.all })
  }, [queryClient, terminal])

  const startRun = () => {
    // A ref closes the double-click gap before React has rendered mutation pending state.
    if (runBusy.current) return
    runBusy.current = true
    requestId.current ??= crypto.randomUUID()
    control.reset()
    run.mutate(requestId.current)
  }

  return {
    control, run, startRun, tracking, runFailed, runUnconfirmed,
    // Only the run attached to this request-specific receipt is authoritative.
    runId: requesterUserId && receipt && !run.isPending ? observed?.run_id ?? null : null,
    runNotAvailable: isRunRefused(run.error),
    requestUncertain: run.isError && !isRunRefused(run.error),
    runState: observed?.state ?? (receipt ? 'accepted' : null),
    statusUnavailable: Boolean(receipt && observation.error),
  }
}
