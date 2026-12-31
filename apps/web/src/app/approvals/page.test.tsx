import {
  act,
  fireEvent,
  render as renderPlain,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ApprovalItem } from '@/lib/api/autonomy'

const mocks = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
  replace: vi.fn(),
  approvals: [] as ApprovalItem[],
  getApprovals: vi.fn(),
  approvePendingAction: vi.fn(),
  rejectPendingAction: vi.fn(),
  destinations: [] as unknown[],
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace }),
  useSearchParams: () => mocks.searchParams,
}))

vi.mock('@/lib/activity/destination', () => ({
  useActivityDestination: (destination: unknown) => {
    mocks.destinations.push(destination)
  },
}))

vi.mock('@/lib/api/autonomy', () => ({
  getApprovals: mocks.getApprovals,
  approvePendingAction: mocks.approvePendingAction,
  rejectPendingAction: mocks.rejectPendingAction,
}))

import enCommon from '../../../messages/en/common.json'
import ApprovalsPage from './page'

function Copy({ children }: { children: ReactNode }) {
  return (
    <NextIntlClientProvider locale="en" messages={{ common: enCommon }}>
      {children}
    </NextIntlClientProvider>
  )
}
const render = (ui: ReactElement) => renderPlain(ui, { wrapper: Copy })

/** The canonical Select is a Radix listbox: open it from the keyboard, then pick the option by name. */
function choose(name: string, index = 0) {
  fireEvent.keyDown(screen.getAllByRole('combobox')[index], { key: 'ArrowDown' })
  fireEvent.keyDown(screen.getByRole('option', { name }), { key: 'Enter' })
}

const APPROVAL_ID = '00000000-0000-4000-8000-000000000010'
const OTHER_APPROVAL_ID = '00000000-0000-4000-8000-000000000011'

function approval(id: string, state: ApprovalItem['approval_state'] = 'pending'): ApprovalItem {
  return {
    id,
    hat_id: '00000000-0000-4000-8000-000000000020',
    status: state === 'pending' ? 'queued' : 'success',
    approval_state: state,
    intent_json: {
      intent: 'email.send',
      payload: { subject: 'Launch update' },
    },
    plan_json: {},
    result_json: null,
    error: null,
    created_at: '2026-09-20T10:00:00.000Z',
    updated_at: '2026-09-20T10:00:00.000Z',
    approval_revision_token: '2026-10-08 09:30:00.123456+00',
    approval_source_hash: 'a'.repeat(64),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  mocks.searchParams = new URLSearchParams()
  mocks.replace.mockReset()
  mocks.approvals = []
  mocks.getApprovals.mockReset()
  mocks.approvePendingAction.mockReset()
  mocks.rejectPendingAction.mockReset()
  mocks.destinations = []
  mocks.approvePendingAction.mockResolvedValue({})
  mocks.rejectPendingAction.mockResolvedValue({ success: true })
})

describe('Approvals page destination selection', () => {
  it('selects, highlights, focuses, and tracks an authorized deep-linked approval', async () => {
    const selected = approval(APPROVAL_ID)
    mocks.approvals = [selected, approval(OTHER_APPROVAL_ID)]
    mocks.searchParams = new URLSearchParams(`approval=${APPROVAL_ID}`)
    mocks.getApprovals.mockResolvedValue({ approvals: mocks.approvals })

    render(<ApprovalsPage />)

    await waitFor(() => {
      const card = screen.getByTestId(`approval-card-${APPROVAL_ID}`)
      expect(card).toHaveAttribute('aria-current', 'true')
      expect(document.activeElement).toBe(card)
    })
    expect(mocks.destinations.at(-1)).toMatchObject({
      objectType: 'approval',
      objectId: APPROVAL_ID,
      canonicalHref: `/approvals?approval=${APPROVAL_ID}`,
      objectTitle: 'Launch update',
    })
  })

  it('refreshes the visible pending card through one ID-qualified GET even when it is in the list', async () => {
    const stale = approval(APPROVAL_ID)
    const current = {
      ...approval(APPROVAL_ID),
      approval_revision_token: '2026-10-08 09:30:00.123456+00',
      approval_source_hash: 'b'.repeat(64),
      intent_json: {
        intent: 'email.send',
        payload: { subject: 'Current server snapshot' },
      },
    }
    mocks.searchParams = new URLSearchParams(`approval=${APPROVAL_ID}`)
    mocks.getApprovals.mockImplementation(async (payload: { approval_id?: string }) =>
      payload.approval_id
        ? { approvals: [current] }
        : { approvals: [stale, approval(OTHER_APPROVAL_ID)] }
    )

    render(<ApprovalsPage />)

    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`).textContent).toContain(
        'Current server snapshot'
      )
    )
    expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`).textContent).not.toContain(
      'Launch update'
    )
    expect(mocks.getApprovals).toHaveBeenNthCalledWith(2, {
      approval_id: APPROVAL_ID,
      status: 'pending',
      limit: 1,
    })
  })

  it('does not track or expose an unavailable approval from the query string', async () => {
    mocks.searchParams = new URLSearchParams(`approval=${APPROVAL_ID}`)
    mocks.getApprovals.mockResolvedValue({ approvals: [approval(OTHER_APPROVAL_ID)] })

    render(<ApprovalsPage />)

    await waitFor(() => expect(mocks.getApprovals).toHaveBeenCalled())

    expect(screen.queryByTestId(`approval-card-${APPROVAL_ID}`)).not.toBeInTheDocument()
    expect(mocks.destinations.at(-1)).toBeNull()
    expect(mocks.destinations).not.toContainEqual(
      expect.objectContaining({ objectId: APPROVAL_ID })
    )
  })

  it('resolves an authorized pending approval beyond the bounded list', async () => {
    const selected = approval(APPROVAL_ID)
    const boundedApprovals = Array.from({ length: 100 }, (_, index) => approval(`listed-${index}`))
    mocks.searchParams = new URLSearchParams(`approval=${APPROVAL_ID}`)
    mocks.getApprovals.mockImplementation(async (payload: { approval_id?: string }) =>
      payload.approval_id ? { approvals: [selected] } : { approvals: boundedApprovals }
    )

    render(<ApprovalsPage />)

    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toBeInTheDocument()
    )
    expect(mocks.getApprovals).toHaveBeenNthCalledWith(2, {
      approval_id: APPROVAL_ID,
      status: 'pending',
      limit: 1,
    })
    expect(mocks.destinations.at(-1)).toMatchObject({
      objectId: APPROVAL_ID,
      canonicalHref: `/approvals?approval=${APPROVAL_ID}`,
    })
  })

  it('removes an older pending deep link when the queue changes', async () => {
    const boundedApprovals = [approval(OTHER_APPROVAL_ID)]
    const approvedLoad = deferred<{ approvals: ApprovalItem[] }>()
    mocks.searchParams = new URLSearchParams(`approval=${APPROVAL_ID}`)
    mocks.getApprovals.mockImplementation(
      ({ status, approval_id }: { status: string; approval_id?: string }) => {
        if (status === 'approved') return approvedLoad.promise
        return Promise.resolve({
          approvals: approval_id ? [approval(APPROVAL_ID)] : boundedApprovals,
        })
      }
    )

    render(<ApprovalsPage />)
    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toBeInTheDocument()
    )

    choose('Approved')
    expect(screen.queryByTestId(`approval-card-${APPROVAL_ID}`)).not.toBeInTheDocument()
    expect(mocks.destinations.at(-1)).toBeNull()

    await act(async () =>
      approvedLoad.resolve({ approvals: [approval(OTHER_APPROVAL_ID, 'approved')] })
    )
    expect(screen.getByTestId(`approval-card-${OTHER_APPROVAL_ID}`)).toBeInTheDocument()
    expect(screen.queryByTestId(`approval-card-${APPROVAL_ID}`)).not.toBeInTheDocument()
  })

  it('follows a same-page URL status change after resolving an older pending link', async () => {
    const boundedApprovals = [approval('listed')]
    mocks.searchParams = new URLSearchParams(`approval=${APPROVAL_ID}`)
    mocks.getApprovals.mockImplementation(
      async ({ status, approval_id }: { status: string; approval_id?: string }) => ({
        approvals:
          status === 'approved'
            ? [approval(OTHER_APPROVAL_ID, 'approved')]
            : approval_id
              ? [approval(APPROVAL_ID)]
              : boundedApprovals,
      })
    )

    const view = render(<ApprovalsPage />)
    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toBeInTheDocument()
    )

    mocks.searchParams = new URLSearchParams(`status=approved&approval=${OTHER_APPROVAL_ID}`)
    view.rerender(<ApprovalsPage />)

    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${OTHER_APPROVAL_ID}`)).toHaveAttribute(
        'aria-current',
        'true'
      )
    )
    expect(screen.getByText('Approved actions')).toBeInTheDocument()
    expect(screen.queryByTestId(`approval-card-${APPROVAL_ID}`)).not.toBeInTheDocument()
    expect(mocks.destinations.at(-1)).toBeNull()
    expect(mocks.getApprovals).toHaveBeenCalledWith({ status: 'approved', limit: 100 })
  })

  it('discards a superseded list response after changing queues', async () => {
    const pendingLoad = deferred<{ approvals: ApprovalItem[] }>()
    mocks.searchParams = new URLSearchParams(`approval=${APPROVAL_ID}`)
    mocks.getApprovals.mockImplementation(({ status }: { status: string }) =>
      status === 'pending'
        ? pendingLoad.promise
        : Promise.resolve({ approvals: [approval(OTHER_APPROVAL_ID, 'approved')] })
    )

    render(<ApprovalsPage />)
    await waitFor(() =>
      expect(mocks.getApprovals).toHaveBeenCalledWith({ status: 'pending', limit: 100 })
    )
    choose('Approved')
    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${OTHER_APPROVAL_ID}`)).toBeInTheDocument()
    )

    await act(async () => pendingLoad.resolve({ approvals: [approval(APPROVAL_ID)] }))
    expect(screen.queryByTestId(`approval-card-${APPROVAL_ID}`)).not.toBeInTheDocument()
    expect(screen.getByTestId(`approval-card-${OTHER_APPROVAL_ID}`)).toBeInTheDocument()
    expect(mocks.destinations.at(-1)).toBeNull()
  })

  it('discards a superseded ID read after changing queues', async () => {
    const pendingSelection = deferred<{ approvals: ApprovalItem[] }>()
    mocks.searchParams = new URLSearchParams(`approval=${APPROVAL_ID}`)
    mocks.getApprovals.mockImplementation(
      ({ status, approval_id }: { status: string; approval_id?: string }) => {
        if (status === 'pending' && approval_id) return pendingSelection.promise
        return Promise.resolve({ approvals: [] })
      }
    )

    render(<ApprovalsPage />)
    await waitFor(() =>
      expect(mocks.getApprovals).toHaveBeenCalledWith({
        approval_id: APPROVAL_ID,
        status: 'pending',
        limit: 1,
      })
    )
    choose('Approved')
    await waitFor(() =>
      expect(mocks.getApprovals).toHaveBeenCalledWith({ status: 'approved', limit: 100 })
    )

    await act(async () => pendingSelection.resolve({ approvals: [approval(APPROVAL_ID)] }))
    expect(screen.queryByTestId(`approval-card-${APPROVAL_ID}`)).not.toBeInTheDocument()
    expect(mocks.destinations.at(-1)).toBeNull()
  })

  it('clears cached approval data and destination after a forbidden revalidation', async () => {
    const boundedApprovals = [approval(OTHER_APPROVAL_ID)]
    let listReads = 0
    mocks.searchParams = new URLSearchParams(`approval=${APPROVAL_ID}`)
    mocks.getApprovals.mockImplementation(({ approval_id }: { approval_id?: string }) => {
      if (approval_id) return Promise.resolve({ approvals: [approval(APPROVAL_ID)] })
      listReads += 1
      return listReads === 1
        ? Promise.resolve({ approvals: boundedApprovals })
        : listReads === 2
          ? Promise.reject(new Error('403 Forbidden'))
          : Promise.resolve({ approvals: [approval(APPROVAL_ID)] })
    })

    render(<ApprovalsPage />)
    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toBeInTheDocument()
    )
    expect(mocks.destinations.at(-1)).toMatchObject({ objectId: APPROVAL_ID })
    fireEvent.click(
      within(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).getByRole('button', {
        name: 'Edit payload',
      })
    )
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: '{"subject":"Private draft"}' },
    })
    choose('Resume only', 1)

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))

    await waitFor(() => expect(screen.getByText('403 Forbidden')).toBeInTheDocument())
    expect(screen.queryByTestId(`approval-card-${APPROVAL_ID}`)).not.toBeInTheDocument()
    expect(screen.queryByTestId(`approval-card-${OTHER_APPROVAL_ID}`)).not.toBeInTheDocument()
    expect(screen.queryByText('Launch update')).not.toBeInTheDocument()
    expect(mocks.destinations.at(-1)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toBeInTheDocument()
    )
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.getAllByRole('combobox')[1]).toHaveTextContent('Execute now')
    fireEvent.click(screen.getByRole('button', { name: 'Edit payload' }))
    expect(screen.getByRole('textbox')).toHaveValue('{\n  "subject": "Launch update"\n}')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() =>
      expect(mocks.approvePendingAction).toHaveBeenCalledWith(
        expect.objectContaining({
          id: APPROVAL_ID,
          execution_mode: 'execute_now',
          approval_revision_token: current.approval_revision_token,
          approval_source_hash: current.approval_source_hash,
        })
      )
    )
  })

  it('keeps an edited payload through a successful authorized refresh', async () => {
    mocks.searchParams = new URLSearchParams(`approval=${APPROVAL_ID}`)
    mocks.getApprovals.mockResolvedValue({ approvals: [approval(APPROVAL_ID)] })

    render(<ApprovalsPage />)
    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toBeInTheDocument()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Edit payload' }))
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: '{"subject":"Authorized draft"}' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() =>
      expect(screen.getByRole('textbox')).toHaveValue('{"subject":"Authorized draft"}')
    )
  })

  it('forgets an edited payload when the selected approval is no longer pending', async () => {
    mocks.searchParams = new URLSearchParams(`approval=${APPROVAL_ID}`)
    mocks.getApprovals.mockImplementation(async ({ status }: { status: string }) => ({
      approvals: [approval(APPROVAL_ID, status === 'approved' ? 'approved' : 'pending')],
    }))

    render(<ApprovalsPage />)
    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toBeInTheDocument()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Edit payload' }))
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: '{"subject":"Private draft"}' },
    })

    choose('Approved')
    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toHaveAttribute(
        'aria-current',
        'true'
      )
    )
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()

    choose('Pending')
    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toBeInTheDocument()
    )
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit payload' }))
    expect(screen.getByRole('textbox')).toHaveValue('{\n  "subject": "Launch update"\n}')
  })

  it('forgets an edited payload when an authorized read no longer returns that approval', async () => {
    let listReads = 0
    let selectedReads = 0
    mocks.searchParams = new URLSearchParams(`approval=${APPROVAL_ID}`)
    mocks.getApprovals.mockImplementation(({ approval_id }: { approval_id?: string }) => {
      if (approval_id) {
        selectedReads += 1
        return Promise.resolve({ approvals: selectedReads === 2 ? [] : [approval(APPROVAL_ID)] })
      }
      listReads += 1
      return Promise.resolve({
        approvals: listReads === 2 ? [] : [approval(APPROVAL_ID)],
      })
    })

    render(<ApprovalsPage />)
    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toBeInTheDocument()
    )
    fireEvent.click(screen.getByRole('button', { name: 'Edit payload' }))
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: '{"subject":"Private draft"}' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() =>
      expect(screen.queryByTestId(`approval-card-${APPROVAL_ID}`)).not.toBeInTheDocument()
    )

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toBeInTheDocument()
    )
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Edit payload' }))
    expect(screen.getByRole('textbox')).toHaveValue('{\n  "subject": "Launch update"\n}')
  })

  it.each(['Approve', 'Reject'] as const)(
    'forgets the acted-on payload after a successful %s without a deep link',
    async (action) => {
      mocks.getApprovals.mockResolvedValue({ approvals: [approval(APPROVAL_ID)] })

      render(<ApprovalsPage />)
      await waitFor(() =>
        expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toBeInTheDocument()
      )
      fireEvent.click(screen.getByRole('button', { name: 'Edit payload' }))
      fireEvent.change(screen.getByRole('textbox'), {
        target: { value: '{"subject":"Private draft"}' },
      })

      fireEvent.click(screen.getByRole('button', { name: action }))
      await waitFor(() => expect(mocks.getApprovals).toHaveBeenCalledTimes(2))
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Edit payload' }))
      expect(screen.getByRole('textbox')).toHaveValue('{\n  "subject": "Launch update"\n}')
    }
  )

  it.each(['foreign', 'completed', 'deleted', 'inaccessible'])(
    'does not expose a %s approval returned by the qualified read',
    async (caseName) => {
      mocks.searchParams = new URLSearchParams(`approval=${APPROVAL_ID}`)
      mocks.getApprovals.mockImplementation(async (payload: { approval_id?: string }) => ({
        approvals:
          payload.approval_id && caseName === 'completed'
            ? [approval(APPROVAL_ID, 'approved')]
            : [],
      }))

      render(<ApprovalsPage />)

      await waitFor(() => expect(mocks.getApprovals).toHaveBeenCalledTimes(2))
      expect(screen.queryByTestId(`approval-card-${APPROVAL_ID}`)).not.toBeInTheDocument()
      expect(mocks.destinations.at(-1)).toBeNull()
    }
  )

  it('opens an approved outcome deep link without tracking it as a live approval visit', async () => {
    mocks.searchParams = new URLSearchParams(`status=approved&approval=${APPROVAL_ID}`)
    mocks.getApprovals.mockResolvedValue({ approvals: [approval(APPROVAL_ID, 'approved')] })

    render(<ApprovalsPage />)

    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toBeInTheDocument()
    )

    expect(mocks.getApprovals).toHaveBeenCalledWith({ status: 'approved', limit: 100 })
    expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toHaveAttribute(
      'aria-current',
      'true'
    )
    expect(mocks.destinations.at(-1)).toBeNull()
  })

  it('opens a rejected outcome deep link in the rejected queue', async () => {
    mocks.searchParams = new URLSearchParams(`status=rejected&approval=${APPROVAL_ID}`)
    mocks.getApprovals.mockResolvedValue({ approvals: [approval(APPROVAL_ID, 'rejected')] })

    render(<ApprovalsPage />)

    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toHaveAttribute(
        'aria-current',
        'true'
      )
    )
    expect(mocks.getApprovals).toHaveBeenCalledWith({ status: 'rejected', limit: 100 })
    expect(mocks.destinations.at(-1)).toBeNull()
  })

  it('allows switching queues after a completed-status deep link', async () => {
    mocks.searchParams = new URLSearchParams(`status=approved`)
    mocks.getApprovals.mockImplementation(async ({ status }: { status: string }) => ({
      approvals: status === 'approved' ? [approval(APPROVAL_ID, 'approved')] : [],
    }))

    render(<ApprovalsPage />)

    await waitFor(() =>
      expect(mocks.getApprovals).toHaveBeenCalledWith({ status: 'approved', limit: 100 })
    )

    choose('Pending')

    await waitFor(() =>
      expect(mocks.getApprovals).toHaveBeenLastCalledWith({ status: 'pending', limit: 100 })
    )
    expect(screen.getByText('Pending actions')).toBeInTheDocument()
  })

  it('closes the selected visit when approval succeeds and clears the deep link', async () => {
    mocks.searchParams = new URLSearchParams(`approval=${APPROVAL_ID}`)
    mocks.approvals = [approval(APPROVAL_ID)]
    mocks.getApprovals.mockImplementation(async ({ approval_id }: { approval_id?: string }) =>
      approval_id ? { approvals: mocks.approvals } : { approvals: mocks.approvals }
    )

    render(<ApprovalsPage />)
    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toBeInTheDocument()
    )

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))

    await waitFor(() => expect(mocks.replace).toHaveBeenCalledWith('/approvals', { scroll: false }))
    expect(mocks.destinations.at(-1)).toBeNull()
  })

  it('switches the visit to the newly selected approval without retaining the old identity', async () => {
    mocks.searchParams = new URLSearchParams(`approval=${APPROVAL_ID}`)
    mocks.approvals = [approval(APPROVAL_ID), approval(OTHER_APPROVAL_ID)]
    mocks.getApprovals.mockResolvedValue({ approvals: mocks.approvals })

    const view = render(<ApprovalsPage />)
    await waitFor(() =>
      expect(screen.getByTestId(`approval-card-${APPROVAL_ID}`)).toBeInTheDocument()
    )

    mocks.searchParams = new URLSearchParams(`approval=${OTHER_APPROVAL_ID}`)
    view.rerender(<ApprovalsPage />)

    await waitFor(() =>
      expect(mocks.destinations.at(-1)).toMatchObject({
        objectType: 'approval',
        objectId: OTHER_APPROVAL_ID,
      })
    )
    expect(mocks.destinations.at(-1)).not.toMatchObject({ objectId: APPROVAL_ID })
  })
})
