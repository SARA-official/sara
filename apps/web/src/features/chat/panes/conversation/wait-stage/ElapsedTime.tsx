'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'

import { formatStageElapsed } from './stage-model'

/** The time since the send, ticking inside its own element: nothing around it re-renders. */
export function ElapsedTime({
  startedAtMs,
  className,
}: {
  startedAtMs: number
  className?: string
}) {
  const t = useTranslations('chat')
  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    setNowMs(Date.now())
    const handle = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(handle)
  }, [startedAtMs])
  const time = formatStageElapsed(nowMs - startedAtMs)
  return (
    <span
      className={className}
      role="timer"
      aria-label={t('stage.elapsed', { time })}
      data-chat-wait-elapsed=""
    >
      {time}
    </span>
  )
}
