'use client'

import { useLocale } from 'next-intl'
import { useLayoutEffect } from 'react'
import { TopHeader, type TopHeaderProps } from '@/design-system/layout/TopHeader'
import { usePageTitleSegments } from './usePageTitleSegments'

export function BrowserPageTitle() {
  const locale = useLocale()
  const { segments } = usePageTitleSegments()
  const title = segments.join(' ⋅ ')

  useLayoutEffect(() => {
    const applyTitle = () => {
      if (document.title !== title) document.title = title
    }
    applyTitle()

    // Next can commit streamed metadata after this effect during hydration or navigation.
    // Keep the central client title authoritative when that replaces the fallback title.
    const observer = new MutationObserver(applyTitle)
    observer.observe(document.head, { childList: true, subtree: true, characterData: true })
    return () => observer.disconnect()
  }, [locale, title])

  return null
}

/** Its own component, so a change of the search parameters draws the command bar again and not the shell. */
export function PageTitleTopHeader(props: TopHeaderProps) {
  const { segments, routeHref } = usePageTitleSegments()
  return <TopHeader {...props} titleSegments={segments} areaHref={routeHref} />
}
