import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useNestedScrollOwnerWarning } from './layout-invariants'

const environments = [
  { label: 'test default off', nodeEnv: 'test', optIn: undefined, enabled: false },
  { label: 'test explicitly on', nodeEnv: 'test', optIn: '1', enabled: true },
  { label: 'development default on', nodeEnv: 'development', optIn: undefined, enabled: true },
  {
    label: 'development cannot be disabled by the test flag',
    nodeEnv: 'development',
    optIn: '0',
    enabled: true,
  },
  { label: 'production off', nodeEnv: 'production', optIn: undefined, enabled: false },
  {
    label: 'production cannot be enabled by the test flag',
    nodeEnv: 'production',
    optIn: '1',
    enabled: false,
  },
] as const
const predicates = ['marked owner', 'unmarked full-height scroller'] as const
const timelines = [
  'initial',
  'mutation then repair',
  'resize then repair',
  'mutation then unmount',
] as const
const roots: HTMLElement[] = []

afterEach(() => {
  // Disconnect effects before restoring their environment and instrumented browser functions.
  cleanup()
  for (const root of roots.splice(0)) root.remove()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe.each(environments)('layout warning environment: $label', ({ nodeEnv, optIn, enabled }) => {
  describe.each(predicates)('%s', (predicate) => {
    it.each(timelines)('retains its contract for %s', async (timeline) => {
      vi.stubEnv('NODE_ENV', nodeEnv)
      // Vitest 1.x types stubEnv values as strings. Register restoration first, then model
      // a genuinely absent variable instead of substituting a nonempty sentinel or a cast.
      vi.stubEnv('SARA_LAYOUT_WARNINGS_IN_TEST', optIn ?? '')
      if (optIn === undefined) delete process.env.SARA_LAYOUT_WARNINGS_IN_TEST
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const styles = vi.spyOn(window, 'getComputedStyle')
      const subscribe = vi.spyOn(window, 'addEventListener')
      const unsubscribe = vi.spyOn(window, 'removeEventListener')
      const frames = vi.spyOn(window, 'requestAnimationFrame')
      const observe = vi.spyOn(MutationObserver.prototype, 'observe')
      const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect')
      const root = document.createElement('div')
      const owner = document.createElement('section')
      owner.dataset.saraScrollOwner = 'outer'
      const child = document.createElement('div')
      owner.append(child)
      root.append(owner)
      document.body.append(root)
      roots.push(root)
      const queries = vi.spyOn(root, 'querySelectorAll')
      const makeInvalid = () => {
        if (predicate === 'marked owner') child.dataset.saraScrollOwner = 'inner'
        else {
          child.style.height = '100%'
          child.style.overflow = 'auto'
        }
      }
      const repair = () => {
        child.removeAttribute('data-sara-scroll-owner')
        child.removeAttribute('style')
      }
      if (timeline === 'initial') makeInvalid()
      const rootRef = { current: root }
      const { unmount } = renderHook(() =>
        useNestedScrollOwnerWarning(rootRef, 'EnvironmentMatrix')
      )

      if (timeline !== 'initial') {
        await act(async () => {
          makeInvalid()
          if (timeline === 'resize then repair') {
            // Resize detection is synchronous: do not leave the invalid state for an observer.
            window.dispatchEvent(new Event('resize'))
          } else {
            // Let the real MutationObserver see the violation, then remove it before any frame.
            await Promise.resolve()
            await Promise.resolve()
          }
          if (timeline === 'mutation then unmount') unmount()
          repair()
        })
      }

      expect(warn).toHaveBeenCalledTimes(enabled ? 1 : 0)
      if (enabled) {
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            predicate === 'marked owner' ? 'nested scroll owner' : 'competing full-height'
          )
        )
        expect(observe).toHaveBeenCalledWith(root, {
          attributes: true,
          childList: true,
          subtree: true,
        })
      } else {
        expect(queries).not.toHaveBeenCalled()
        expect(styles).not.toHaveBeenCalled()
        expect(observe).not.toHaveBeenCalled()
      }
      expect(frames).not.toHaveBeenCalled()
      const resizeSubscriptions = subscribe.mock.calls.filter(([type]) => type === 'resize')
      expect(resizeSubscriptions).toHaveLength(enabled ? 1 : 0)
      if (timeline !== 'mutation then unmount') unmount()
      expect(disconnect).toHaveBeenCalledTimes(enabled ? 1 : 0)
      if (enabled) {
        expect(unsubscribe).toHaveBeenCalledWith('resize', resizeSubscriptions[0][1])
      }
      // No work survives teardown, even after another invalid state and resize.
      const callsAtCleanup = queries.mock.calls.length
      await act(async () => {
        makeInvalid()
        window.dispatchEvent(new Event('resize'))
      })
      expect(queries).toHaveBeenCalledTimes(callsAtCleanup)
    })
  })
})
