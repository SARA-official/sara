'use client'

import { useCallback, useState, useTransition, type MouseEvent } from 'react'
import { useLinkStatus } from 'next/link'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'

import { Spinner } from '@/design-system'

/*
 * A list stays on screen until the record page is ready, so the clicked row says at once that it is opening.
 * Rows that call the router use `useRecordOpen` and `OpeningMark`; a plain `<Link>` holds a `LinkOpeningMark`.
 */

/** Opens a record page and names the one on its way, from the click until the page changes. */
export function useRecordOpen() {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [target, setTarget] = useState<string | null>(null)
  const open = useCallback(
    (href: string, key: string = href) => {
      setTarget(key)
      startTransition(() => router.push(href))
    },
    [router]
  )
  return { open, opening: pending ? target : null }
}

/** A click that opens in this tab; with a modifier or another button the browser does its own thing. */
export function isPlainClick(event: MouseEvent) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
}

/** The sign itself, laid over the positioned element it stands in. */
export function OpeningMark() {
  const t = useTranslations('common.routeState')
  return <Spinner overlay label={t('opening')} />
}

/** Put it inside a `<Link>`: it shows while that link's page is on its way. */
export function LinkOpeningMark() {
  const { pending } = useLinkStatus()
  return pending ? <OpeningMark /> : null
}
