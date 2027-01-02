'use client'

import { Children, createContext, useContext } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import type { TodayResponse } from '@sara/contracts'

import { InfoPopover } from '@/design-system'
import { formatDisplayStamp } from '@/i18n/formats'
import type { UiLocale } from '@sara/contracts/src/locale'

type Parts = TodayResponse['parts']

/** What the page knows about its own freshness. `null` parts = nothing could be read. */
export interface TodayStand {
  parts: Parts | null
  asOf: string | null
  state: TodayResponse['state'] | 'unavailable'
}

export const TodayStandContext = createContext<TodayStand>({ parts: null, asOf: null, state: 'unavailable' })

/**
 * The (i) of a section: the only place that says how old a section is, or that it is not
 * available. Nothing is drawn inline; the control is an icon and the text opens on demand.
 * `parts` names the stored sections this block is built from; the oldest one decides.
 */
export function StandInfo({ parts, note, children, asOf, inline, className }: { parts: readonly string[]; note?: string; children?: React.ReactNode; asOf?: string; /** Said in place of the plain time, e.g. while the page is rebuilt. */ inline?: string; className?: string }) {
  const t = useTranslations('today.stand')
  const locale = useLocale() as UiLocale
  const stand = useContext(TodayStandContext)
  const rows = parts.map((key) => stand.parts?.[key])
  let text: string
  if (asOf) text = t('asOf', { time: formatDisplayStamp(locale, asOf) })
  else if (parts.length === 0) text = ''
  else if (!stand.parts || rows.some((row) => row?.state === 'unavailable')) text = t('unavailable')
  else if (rows.some((row) => !row || row.state === 'pending' || !row.as_of)) text = t('pending')
  else {
    const oldest = rows.map((row) => row!.as_of as string).sort()[0]
    text = t('asOf', { time: formatDisplayStamp(locale, oldest) })
    if (rows.some((row) => row?.state === 'stale')) text += ` · ${t('stale')}`
  }
  const hasDetails = Boolean(note?.trim()) || Children.count(children) > 0
  const visible = inline ?? (asOf ? text : null)
  if (visible && !hasDetails) return <span className={className} role={inline ? 'status' : undefined}>{visible}</span>
  return (
    <>
    {visible ? <span className={className} role={inline ? 'status' : undefined}>{visible}</span> : null}
    <InfoPopover label={t('label')} triggerProps={{ 'data-today-stand': '' }}>
        {!asOf ? text : null}
        {note ? <div>{note}</div> : null}
        {children}
    </InfoPopover>
    </>
  )
}
