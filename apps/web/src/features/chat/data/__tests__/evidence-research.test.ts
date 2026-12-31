import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const transport = vi.hoisted(() => ({
  getEvidenceResearchRun: vi.fn(),
  cancelEvidenceResearchRun: vi.fn(),
  finishEvidenceResearchRun: vi.fn(),
  provideEvidenceResearchInput: vi.fn(),
  createEvidenceResearchExport: vi.fn(),
}))

vi.mock('@/lib/chat-queries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/chat-queries')>()),
  getEvidenceResearchRun: transport.getEvidenceResearchRun,
  cancelEvidenceResearchRun: transport.cancelEvidenceResearchRun,
  finishEvidenceResearchRun: transport.finishEvidenceResearchRun,
  provideEvidenceResearchInput: transport.provideEvidenceResearchInput,
  createEvidenceResearchExport: transport.createEvidenceResearchExport,
}))

import type {
  EvidenceResearchFinishNowResult,
  EvidenceResearchProvideInputResult,
  EvidenceResearchRunDetail,
} from '@/lib/chat-queries'

import { chatScreenQueryKeys } from '../../model/query-keys'
import {
  createEvidenceResearchDeliveryObservationState,
  evidenceResearchMessagesInvalidation,
  evidenceResearchRunIsTerminal,
  evidenceResearchRunRefetchInterval,
  evidenceResearchRunRefetchOnWindowFocus,
  evidenceResearchRunStaleTime,
  observeEvidenceResearchDelivery,
  useCancelEvidenceResearchRun,
  useEvidenceResearchRun,
  useFinishEvidenceResearchRun,
  useProvideEvidenceResearchInput,
  type EvidenceResearchIdentity,
  RUN_POLL_INTERVAL_MS,
  TERMINAL_DELIVERY_GRACE_OBSERVATIONS,
} from '../evidence-research'

const RUN_ID = 'run-1'
const tenantA = 'tenant-a'
const tenantB = 'tenant-b'
const actorA = 'actor-a'
const actorB = 'actor-b'

const identityA = { tenantId: tenantA, actorId: actorA, ready: true } as const
const identityB = { tenantId: tenantA, actorId: actorB, ready: true } as const

function queryHarness() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { retry: false },
    },
  })
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
  return { queryClient, wrapper }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function run(
  status: EvidenceResearchRunDetail['status'],
  overrides: Partial<EvidenceResearchRunDetail> = {}
): EvidenceResearchRunDetail {
  return {
    id: 'run-1',
    status,
    thread_id: null,
    handoff_message_id: null,
    final_message_id: null,
    ...overrides,
  } as EvidenceResearchRunDetail
}

beforeEach(() => {
  transport.getEvidenceResearchRun.mockReset()
  transport.cancelEvidenceResearchRun.mockReset()
  transport.finishEvidenceResearchRun.mockReset()
  transport.provideEvidenceResearchInput.mockReset()
  transport.createEvidenceResearchExport.mockReset()
})

describe('evidence research observation', () => {
  it.each(['queued', 'running', 'waiting_for_user'] as const)(
    'polls while the canonical run is %s',
    (status) => {
      expect(evidenceResearchRunIsTerminal(run(status))).toBe(false)
      expect(evidenceResearchRunRefetchInterval(run(status))).toBe(RUN_POLL_INTERVAL_MS)
    }
  )

  it.each(['completed', 'completed_with_warnings', 'failed', 'cancelled'] as const)(
    'stops polling once the canonical run is %s',
    (status) => {
      expect(evidenceResearchRunIsTerminal(run(status))).toBe(true)
      expect(evidenceResearchRunRefetchInterval(run(status))).toBe(false)
    }
  )

  it('polls before the first run detail arrives', () => {
    expect(evidenceResearchRunRefetchInterval(undefined)).toBe(RUN_POLL_INTERVAL_MS)
  })

  it.each(['completed', 'completed_with_warnings'] as const)(
    'keeps 2s polling while %s delivery is pending',
    (status) => {
      const pending = run(status, {
        thread_id: 'thread-1',
        handoff_message_id: 'handoff-1',
      })

      expect(evidenceResearchRunRefetchInterval(pending, 0)).toBe(RUN_POLL_INTERVAL_MS)
      expect(evidenceResearchRunStaleTime(pending)).toBe(0)
      expect(evidenceResearchRunRefetchOnWindowFocus(pending)).toBe(true)
    }
  )

  it('counts only new successful observations and invalidates the exact message key', () => {
    const state = createEvidenceResearchDeliveryObservationState()
    const pending = run('completed', {
      thread_id: 'thread-1',
      handoff_message_id: 'handoff-1',
    })

    const first = observeEvidenceResearchDelivery(pending, 100, state)
    const callbackReevaluation = observeEvidenceResearchDelivery(pending, 100, state)

    expect(first.refetchInterval).toBe(RUN_POLL_INTERVAL_MS)
    expect(first.invalidateMessagesQuery).toEqual({
      queryKey: chatScreenQueryKeys.messages('thread-1'),
      exact: true,
    })
    expect(callbackReevaluation.invalidateMessagesQuery).toBeNull()
    expect(state).toMatchObject({
      runId: 'run-1',
      lastDataUpdatedAt: 100,
      terminalDeliveryObservationCount: 1,
    })
  })

  it('invalidates once more and stops immediately when the final message id appears', () => {
    const state = createEvidenceResearchDeliveryObservationState()
    const pending = run('completed', {
      thread_id: 'thread-1',
      handoff_message_id: 'handoff-1',
    })
    observeEvidenceResearchDelivery(pending, 100, state)

    const delivered = observeEvidenceResearchDelivery(
      { ...pending, final_message_id: 'assistant-1' },
      200,
      state
    )
    const reevaluated = observeEvidenceResearchDelivery(
      { ...pending, final_message_id: 'assistant-1' },
      200,
      state
    )

    expect(delivered).toEqual({
      refetchInterval: false,
      invalidateMessagesQuery: evidenceResearchMessagesInvalidation('thread-1'),
    })
    expect(reevaluated.invalidateMessagesQuery).toBeNull()
    expect(
      evidenceResearchRunRefetchOnWindowFocus({
        ...pending,
        final_message_id: 'assistant-1',
      })
    ).toBe(false)
    expect(
      evidenceResearchRunStaleTime({
        ...pending,
        final_message_id: 'assistant-1',
      })
    ).toBe(Infinity)
  })

  it.each(['failed', 'cancelled'] as const)(
    'invalidates once and stops when the run is %s',
    (status) => {
      const state = createEvidenceResearchDeliveryObservationState()
      const terminal = run(status, {
        thread_id: 'thread-1',
        handoff_message_id: 'handoff-1',
      })

      expect(observeEvidenceResearchDelivery(terminal, 100, state)).toEqual({
        refetchInterval: false,
        invalidateMessagesQuery: evidenceResearchMessagesInvalidation('thread-1'),
      })
      expect(observeEvidenceResearchDelivery(terminal, 200, state)).toEqual({
        refetchInterval: false,
        invalidateMessagesQuery: null,
      })
      expect(evidenceResearchRunRefetchOnWindowFocus(terminal)).toBe(false)
    }
  )

  it('stops interval polling after 30 observations but keeps the focus recovery belt', () => {
    const state = createEvidenceResearchDeliveryObservationState()
    const pending = run('completed_with_warnings', {
      thread_id: 'thread-1',
      handoff_message_id: 'handoff-1',
    })

    for (let observation = 1; observation <= TERMINAL_DELIVERY_GRACE_OBSERVATIONS; observation++) {
      const result = observeEvidenceResearchDelivery(pending, observation, state)
      expect(result.invalidateMessagesQuery).toEqual(
        evidenceResearchMessagesInvalidation('thread-1')
      )
      expect(result.refetchInterval).toBe(
        observation < TERMINAL_DELIVERY_GRACE_OBSERVATIONS ? RUN_POLL_INTERVAL_MS : false
      )
    }

    expect(state.terminalDeliveryObservationCount).toBe(TERMINAL_DELIVERY_GRACE_OBSERVATIONS)
    expect(evidenceResearchRunRefetchOnWindowFocus(pending)).toBe(true)

    const lateFocusObservation = observeEvidenceResearchDelivery(pending, 31, state)
    expect(lateFocusObservation).toEqual({
      refetchInterval: false,
      invalidateMessagesQuery: evidenceResearchMessagesInvalidation('thread-1'),
    })
    expect(state.terminalDeliveryObservationCount).toBe(TERMINAL_DELIVERY_GRACE_OBSERVATIONS)
  })
})

describe('identity-bound evidence research queries and controls', () => {
  it('partitions a run by tenant and actor and issues no request or data while identity is pending', async () => {
    const { queryClient, wrapper } = queryHarness()
    const pendingIdentityKey = chatScreenQueryKeys.evidenceResearchRun(null, null, RUN_ID)
    queryClient.setQueryData(
      pendingIdentityKey,
      run('completed', {
        id: RUN_ID,
        tenant_id: tenantA,
        user_id: actorA,
        question: 'Cached private result',
      })
    )

    const actorAKey = chatScreenQueryKeys.evidenceResearchRun(tenantA, actorA, RUN_ID)
    const actorBKey = chatScreenQueryKeys.evidenceResearchRun(tenantA, actorB, RUN_ID)
    const otherTenantKey = chatScreenQueryKeys.evidenceResearchRun(tenantB, actorA, RUN_ID)
    expect(actorAKey).not.toEqual(actorBKey)
    expect(actorAKey).not.toEqual(otherTenantKey)

    const { result, rerender } = renderHook(
      ({ identity }) => useEvidenceResearchRun(RUN_ID, identity),
      {
        initialProps: {
          identity: {
            tenantId: tenantA,
            actorId: actorA,
            ready: false,
          } as EvidenceResearchIdentity,
        },
        wrapper,
      }
    )

    expect(result.current.data).toBeUndefined()
    expect(transport.getEvidenceResearchRun).not.toHaveBeenCalled()

    const actorARead = deferred<EvidenceResearchRunDetail>()
    const actorBRead = deferred<EvidenceResearchRunDetail>()
    transport.getEvidenceResearchRun
      .mockReturnValueOnce(actorARead.promise)
      .mockReturnValueOnce(actorBRead.promise)

    rerender({ identity: identityA })
    await waitFor(() => expect(transport.getEvidenceResearchRun).toHaveBeenCalledTimes(1))
    expect(transport.getEvidenceResearchRun).toHaveBeenCalledWith(RUN_ID)

    rerender({ identity: identityB })
    expect(result.current.data).toBeUndefined()
    await waitFor(() => expect(transport.getEvidenceResearchRun).toHaveBeenCalledTimes(2))

    const actorBDetail = run('running', {
      id: RUN_ID,
      tenant_id: tenantA,
      user_id: actorB,
      question: 'Actor B result',
    })
    await act(async () => actorBRead.resolve(actorBDetail))
    await waitFor(() => expect(result.current.data?.question).toBe('Actor B result'))

    const lateActorADetail = run('completed', {
      id: RUN_ID,
      tenant_id: tenantA,
      user_id: actorA,
      question: 'Late actor A result',
    })
    await act(async () => actorARead.resolve(lateActorADetail))

    expect(result.current.data?.question).toBe('Actor B result')
    expect(queryClient.getQueryData(actorAKey)).toEqual(lateActorADetail)
    expect(queryClient.getQueryData(actorBKey)).toEqual(actorBDetail)
  })

  it('preserves a newer POST receipt when an older in-flight GET completes without one', async () => {
    const { queryClient, wrapper } = queryHarness()
    const queryKey = chatScreenQueryKeys.evidenceResearchRun(tenantA, actorA, RUN_ID)
    const delayedGet = deferred<EvidenceResearchRunDetail>()
    transport.getEvidenceResearchRun.mockReturnValueOnce(delayedGet.promise)

    const { result } = renderHook(() => useEvidenceResearchRun(RUN_ID, identityA), { wrapper })
    await waitFor(() => expect(transport.getEvidenceResearchRun).toHaveBeenCalledWith(RUN_ID))

    const postReceipt = {
      commandId: 'command-1',
      kind: 'finish_now' as const,
      state: 'applied' as const,
      expectedVersion: 3,
      acceptedVersion: 4,
      requestKey: 'evidence-research-finish-now:run-1:posted',
    }
    queryClient.setQueryData(
      queryKey,
      run('completed_with_warnings', {
        id: RUN_ID,
        tenant_id: tenantA,
        control_version: 4,
        control_receipt: postReceipt,
      })
    )

    await act(async () => {
      delayedGet.resolve(
        run('completed_with_warnings', {
          id: RUN_ID,
          tenant_id: tenantA,
          control_version: 3,
          control_receipt: null,
        })
      )
    })

    await waitFor(() => expect(result.current.data?.control_version).toBe(3))
    expect(result.current.data?.control_version).toBe(3)
    expect(result.current.data?.control_receipt).toEqual(postReceipt)
  })

  it('keeps a delayed exact-run cancellation response in the identity partition that initiated it', async () => {
    const { queryClient, wrapper } = queryHarness()
    const actorAKey = chatScreenQueryKeys.evidenceResearchRun(tenantA, actorA, RUN_ID)
    const actorBKey = chatScreenQueryKeys.evidenceResearchRun(tenantA, actorB, RUN_ID)
    const siblingRunKey = chatScreenQueryKeys.evidenceResearchRun(tenantA, actorA, 'run-2')
    const actorBDetail = run('running', {
      id: RUN_ID,
      tenant_id: tenantA,
      user_id: actorB,
      question: 'Actor B result',
    })
    const siblingRunDetail = run('completed', {
      id: 'run-2',
      tenant_id: tenantA,
      user_id: actorA,
      question: 'Sibling run result',
    })
    queryClient.setQueryData(actorBKey, actorBDetail)
    queryClient.setQueryData(siblingRunKey, siblingRunDetail)
    const delayedCancellation = deferred<EvidenceResearchRunDetail>()
    transport.cancelEvidenceResearchRun.mockReturnValue(delayedCancellation.promise)

    const { result, rerender } = renderHook(
      ({ identity }: { identity: EvidenceResearchIdentity }) =>
        useCancelEvidenceResearchRun(identity),
      { initialProps: { identity: identityA as EvidenceResearchIdentity }, wrapper }
    )

    let cancellation!: Promise<EvidenceResearchRunDetail>
    act(() => {
      cancellation = result.current.mutateAsync({ runId: RUN_ID })
    })
    await waitFor(() => expect(transport.cancelEvidenceResearchRun).toHaveBeenCalledWith(RUN_ID))

    rerender({ identity: identityB })
    const actorAResponse = run('cancelled', {
      id: RUN_ID,
      tenant_id: tenantA,
      user_id: actorA,
      question: 'Actor A result',
    })
    await act(async () => delayedCancellation.resolve(actorAResponse))
    await expect(cancellation).resolves.toEqual(actorAResponse)

    expect(queryClient.getQueryData(actorAKey)).toEqual(actorAResponse)
    expect(queryClient.getQueryData(actorBKey)).toEqual(actorBDetail)
    expect(queryClient.getQueryData(siblingRunKey)).toEqual(siblingRunDetail)
  })

  it('keeps a delayed finish receipt in the identity partition that initiated it', async () => {
    const { queryClient, wrapper } = queryHarness()
    const actorAKey = chatScreenQueryKeys.evidenceResearchRun(tenantA, actorA, RUN_ID)
    const actorBKey = chatScreenQueryKeys.evidenceResearchRun(tenantA, actorB, RUN_ID)
    const actorBDetail = run('running', {
      id: RUN_ID,
      tenant_id: tenantA,
      user_id: actorB,
      question: 'Actor B result',
    })
    queryClient.setQueryData(actorBKey, actorBDetail)
    const delayedFinish = deferred<EvidenceResearchFinishNowResult>()
    transport.finishEvidenceResearchRun.mockReturnValue(delayedFinish.promise)

    const { result, rerender } = renderHook(
      ({ identity }: { identity: EvidenceResearchIdentity }) =>
        useFinishEvidenceResearchRun(identity),
      { initialProps: { identity: identityA as EvidenceResearchIdentity }, wrapper }
    )

    let finishing!: Promise<unknown>
    act(() => {
      finishing = result.current.mutateAsync({
        runId: RUN_ID,
        requestKey: 'request-actor-a',
        expectedVersion: 3,
      })
    })
    await waitFor(() =>
      expect(transport.finishEvidenceResearchRun).toHaveBeenCalledWith({
        runId: RUN_ID,
        requestKey: 'request-actor-a',
        expectedVersion: 3,
      })
    )

    rerender({ identity: identityB })
    const actorAResponse = run('running', {
      id: RUN_ID,
      tenant_id: tenantA,
      user_id: actorA,
      question: 'Actor A result',
      control_version: 4,
      control_receipt: {
        commandId: 'command-a',
        kind: 'finish_now',
        state: 'applied',
        expectedVersion: 3,
        acceptedVersion: 4,
        requestKey: 'evidence-research-finish-now:run-1:request-actor-a',
      },
    }) as EvidenceResearchFinishNowResult
    await act(async () => delayedFinish.resolve(actorAResponse))
    await expect(finishing).resolves.toEqual(actorAResponse)

    expect(queryClient.getQueryData(actorAKey)).toEqual(actorAResponse)
    expect(queryClient.getQueryData(actorBKey)).toEqual(actorBDetail)
  })

  it('keeps a delayed input receipt in the identity partition that initiated it', async () => {
    const { queryClient, wrapper } = queryHarness()
    const actorAKey = chatScreenQueryKeys.evidenceResearchRun(tenantA, actorA, RUN_ID)
    const actorBKey = chatScreenQueryKeys.evidenceResearchRun(tenantA, actorB, RUN_ID)
    const actorBDetail = run('waiting_for_user', {
      id: RUN_ID,
      tenant_id: tenantA,
      user_id: actorB,
      question: 'Actor B result',
    })
    queryClient.setQueryData(actorBKey, actorBDetail)
    const delayedInput = deferred<EvidenceResearchProvideInputResult>()
    transport.provideEvidenceResearchInput.mockReturnValue(delayedInput.promise)

    const { result, rerender } = renderHook(
      ({ identity }: { identity: EvidenceResearchIdentity }) =>
        useProvideEvidenceResearchInput(identity),
      { initialProps: { identity: identityA as EvidenceResearchIdentity }, wrapper }
    )

    let providing!: Promise<unknown>
    act(() => {
      providing = result.current.mutateAsync({
        runId: RUN_ID,
        requestKey: 'answer-actor-a',
        expectedVersion: 3,
        inputRequestId: 'ask-9',
        text: 'The answer',
      })
    })
    await waitFor(() =>
      expect(transport.provideEvidenceResearchInput).toHaveBeenCalledWith({
        runId: RUN_ID,
        requestKey: 'answer-actor-a',
        expectedVersion: 3,
        inputRequestId: 'ask-9',
        text: 'The answer',
      })
    )

    rerender({ identity: identityB })
    const actorAResponse = run('running', {
      id: RUN_ID,
      tenant_id: tenantA,
      user_id: actorA,
      question: 'Actor A result',
      control_version: 4,
      input_request: null,
      control_receipt: {
        commandId: 'command-a',
        kind: 'provide_input',
        state: 'applied',
        expectedVersion: 3,
        acceptedVersion: 4,
        requestKey: 'evidence-research-provide-input:run-1:answer-actor-a',
      },
    }) as EvidenceResearchProvideInputResult
    await act(async () => delayedInput.resolve(actorAResponse))
    await expect(providing).resolves.toEqual(actorAResponse)

    expect(queryClient.getQueryData(actorAKey)).toEqual(actorAResponse)
    expect(queryClient.getQueryData(actorBKey)).toEqual(actorBDetail)
  })

  it('refreshes the exact run after an unknown input acknowledgement', async () => {
    const { wrapper } = queryHarness()
    const initial = run('waiting_for_user', {
      id: RUN_ID,
      tenant_id: tenantA,
      user_id: actorA,
      control_version: 3,
      input_request: {
        request_id: 'ask-9',
        question: 'Which period?',
        node_id: 'node-1',
        lease_generation: 2,
        scope_revision: 0,
      },
    })
    const refreshed = run('running', {
      ...initial,
      status: 'running',
      control_version: 4,
      input_request: null,
    })
    transport.getEvidenceResearchRun.mockResolvedValueOnce(initial).mockResolvedValueOnce(refreshed)
    transport.provideEvidenceResearchInput.mockRejectedValueOnce(new TypeError('response lost'))

    const { result } = renderHook(
      () => ({
        run: useEvidenceResearchRun(RUN_ID, identityA),
        provideInput: useProvideEvidenceResearchInput(identityA),
      }),
      { wrapper }
    )

    await waitFor(() => expect(result.current.run.data?.status).toBe('waiting_for_user'))
    await act(async () => {
      await expect(
        result.current.provideInput.mutateAsync({
          runId: RUN_ID,
          requestKey: 'answer-unknown',
          expectedVersion: 3,
          inputRequestId: 'ask-9',
          text: 'March',
        })
      ).rejects.toThrow('response lost')
    })
    await waitFor(() => expect(result.current.run.data?.status).toBe('running'))
    expect(transport.getEvidenceResearchRun).toHaveBeenCalledTimes(2)
    expect(transport.getEvidenceResearchRun).toHaveBeenNthCalledWith(2, RUN_ID)
  })

  it('reconciles an unknown cancel acknowledgement through the exact run query', async () => {
    const { wrapper } = queryHarness()
    const initial = run('running', {
      id: RUN_ID,
      tenant_id: tenantA,
      user_id: actorA,
      thread_id: 'thread-1',
    })
    const cancelled = run('cancelled', {
      ...initial,
      status: 'cancelled',
      cancelled_at: '2026-10-04T02:00:00.000Z',
    })
    transport.getEvidenceResearchRun.mockResolvedValueOnce(initial).mockResolvedValueOnce(cancelled)
    transport.cancelEvidenceResearchRun.mockRejectedValue(new Error('response lost'))

    const { result } = renderHook(
      () => ({
        run: useEvidenceResearchRun(RUN_ID, identityA),
        cancel: useCancelEvidenceResearchRun(identityA),
      }),
      { wrapper }
    )

    await waitFor(() => expect(result.current.run.data?.status).toBe('running'))
    await act(async () => {
      await expect(result.current.cancel.mutateAsync({ runId: RUN_ID })).rejects.toThrow(
        'response lost'
      )
    })
    await waitFor(() => expect(result.current.run.data?.status).toBe('cancelled'))
    expect(transport.getEvidenceResearchRun).toHaveBeenCalledTimes(2)
    expect(transport.getEvidenceResearchRun).toHaveBeenNthCalledWith(2, RUN_ID)
  })
})
