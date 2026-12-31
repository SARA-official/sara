import type { ActivityDestination } from '@sara/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const trackEvent = vi.hoisted(() => vi.fn())

vi.mock('./index', () => ({
  getCurrentRoute: () => '/tasks?task=a',
  safeUuid: vi.fn().mockReturnValueOnce('visit-a').mockReturnValueOnce('visit-b'),
  trackEvent,
  trackEventForSession: vi.fn(),
}))

import { acquireActivityDestination, closeActivityDestination } from './destination'

const task = (id: string): ActivityDestination => ({
  objectType: 'task',
  objectId: id,
  objectTitle: `Task ${id}`,
  canonicalHref: `/tasks?task=${id}`,
  surface: 'tasks',
})

const approval = (id: string): ActivityDestination => ({
  objectType: 'approval',
  objectId: id,
  objectTitle: 'Approve launch update',
  canonicalHref: `/approvals?approval=${id}`,
  surface: 'approvals',
})

describe('activity destination lifecycle', () => {
  beforeEach(() => {
    trackEvent.mockClear()
  })

  afterEach(() => {
    closeActivityDestination('surface_leave')
  })

  it('does not duplicate an open during a StrictMode cleanup/remount cycle', () => {
    const release = acquireActivityDestination(task('a'))
    release()
    acquireActivityDestination(task('a'))

    expect(
      trackEvent.mock.calls.filter(([input]) => input.eventType === 'task.opened')
    ).toHaveLength(1)
  })

  it('closes the old object before opening a semantic replacement', () => {
    acquireActivityDestination(task('a'))
    trackEvent.mockClear()
    acquireActivityDestination(task('b'))

    expect(trackEvent.mock.calls.map(([input]) => input.eventType)).toEqual([
      'task.closed',
      'task.opened',
    ])
    expect(trackEvent.mock.calls[0][0].metadata.close_reason).toBe('object_switch')
  })

  it('keeps approval visits on the real approval identity and closes exactly once', () => {
    const approvalId = '00000000-0000-4000-8000-000000000010'
    acquireActivityDestination(approval(approvalId))
    closeActivityDestination('surface_leave')

    expect(trackEvent.mock.calls.map(([input]) => input.eventType)).toEqual([
      'approval.opened',
      'approval.closed',
    ])
    expect(trackEvent.mock.calls[0][0]).toMatchObject({
      objectType: 'approval',
      objectId: approvalId,
      destinationHref: `/approvals?approval=${approvalId}`,
    })
    expect(trackEvent.mock.calls[1][0]).toMatchObject({
      objectType: 'approval',
      objectId: approvalId,
      destinationHref: `/approvals?approval=${approvalId}`,
    })
  })
})
