'use client'

import { useLayoutEffect, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import type { WorkCapture } from '@sara/contracts'
import { getTenantId, useAuth } from '@/lib/supabase/auth-context'
import ui from './WorkUi.module.css'
import { TestDataFold } from './WorkParts'

/** Existing capture grouping, shared by inbox cards and handover receipts. */
export function CaptureList({
  captures,
  children,
  listKey,
  listClassName = ui.cardList,
  listMarker,
}: {
  captures: readonly WorkCapture[]
  children: ReactNode[]
  listKey: string
  listClassName?: string
  listMarker?: string
}) {
  const t = useTranslations('work')
  const { user } = useAuth()
  const storageKey = user ? `work:test-captures:${getTenantId(user)}:${user.id}:${listKey}` : null
  const [saved, setSaved] = useState<{ key: string | null; open: boolean }>({ key: null, open: false })
  useLayoutEffect(() => {
    let open = false
    try { open = storageKey !== null && localStorage.getItem(storageKey) === 'true' } catch {}
    setSaved({ key: storageKey, open })
  }, [storageKey])
  const open = saved.key === storageKey && saved.open
  // Reuse the capture list's existing explicit acceptance markers, never classify its content.
  const isTest = (capture: WorkCapture) =>
    /^(?:TEST|QA|Testlauf)(?:[\s:_-]|$)/i.test(capture.raw_text.trim())
  const realCards = children.filter((_, index) => !isTest(captures[index]!))
  const testCards = children.filter((_, index) => isTest(captures[index]!))
  return (
    <>
      {realCards.length ? (
        <ul className={listClassName} data-work-el={listMarker}>{realCards}</ul>
      ) : null}
      {testCards.length ? (
        <TestDataFold
          label={t('box.captures.testData', { count: testCards.length })}
          marker="capture-test-data"
          open={open}
          onOpenChange={(next) => {
            setSaved({ key: storageKey, open: next })
            try { if (storageKey) localStorage.setItem(storageKey, String(next)) } catch {}
          }}
        >
          <ul className={listClassName} data-work-el={listMarker}>{testCards}</ul>
        </TestDataFold>
      ) : null}
    </>
  )
}
