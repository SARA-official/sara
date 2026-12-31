'use client'

import { useEffect } from 'react'
import dynamic from 'next/dynamic'

import { loadCode } from '@/lib/load-code'
import { whenIdle } from '@/lib/when-idle'

import { closeComposer, useComposerSession } from './composer-host-store'

/* The editor is by far the largest part of the shell and no page opens with it. */
const MailComposer = dynamic(() => loadCode(() => import('./mail-composer/MailComposer')).then((module) => module.MailComposer), { loading: () => null })

/** The one app-wide composer: renders the drawer while a request is open, nothing otherwise. */
export function ComposerHost() {
  const session = useComposerSession()
  useEffect(() => whenIdle(() => void loadCode(() => import('./mail-composer/MailComposer'))), [])
  if (!session) return null
  const { request, handlers } = session
  return (
    <MailComposer
      key={request.id}
      request={request}
      onDraftChange={handlers?.onDraftChange}
      onSaved={handlers?.onSaved}
      onClose={() => {
        handlers?.onClose?.()
        closeComposer()
      }}
    />
  )
}
