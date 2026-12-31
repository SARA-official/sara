'use client'

import Link from 'next/link'
import { useEffect, useState, type ComponentPropsWithoutRef } from 'react'

type NavigationLinkProps = ComponentPropsWithoutRef<'a'> &
  Pick<ComponentPropsWithoutRef<typeof Link>, 'prefetch'> & { href: string }

function isExternalDestination(href: string): boolean {
  return /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)
}

/** Upper bound for the idle wait; a busy main thread still prefetches, just after boot. */
const IDLE_PREFETCH_TIMEOUT_MS = 5000

/**
 * True once the main thread was idle after this link mounted. Next's default viewport prefetch
 * fires for every visible shell link in the same task as hydration (measured on /emails: 13 route
 * prefetches next to the list request), so the first screen's own work waits behind them. The same
 * visible links are prefetched exactly as before, only after the first frame.
 */
function useIdleAfterMount(enabled: boolean): boolean {
  const [idle, setIdle] = useState(false)
  useEffect(() => {
    if (!enabled) return
    const ready = () => setIdle(true)
    if (typeof window.requestIdleCallback === 'function') {
      const handle = window.requestIdleCallback(ready, { timeout: IDLE_PREFETCH_TIMEOUT_MS })
      return () => window.cancelIdleCallback(handle)
    }
    const handle = window.setTimeout(ready, 1500)
    return () => window.clearTimeout(handle)
  }, [enabled])
  return idle
}

/**
 * Keeps in-app destinations on Next's client-navigation path while leaving external and download
 * links to the browser. Both branches remain real anchors, so focus, modifier-click and new-tab
 * behaviour stay native. Without an explicit `prefetch` prop, Next's viewport prefetch is held back
 * until the main thread is idle.
 */
export function NavigationLink({ href, download, prefetch, ...props }: NavigationLinkProps) {
  const isInApp = !download && !isExternalDestination(href)
  const idle = useIdleAfterMount(isInApp && prefetch === undefined)

  if (!isInApp) {
    return <a {...props} href={href} download={download} />
  }

  return <Link {...props} href={href} prefetch={prefetch === undefined && !idle ? false : prefetch} />
}
