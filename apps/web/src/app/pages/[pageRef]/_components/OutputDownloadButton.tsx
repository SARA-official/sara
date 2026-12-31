'use client'

/**
 * Authorized download for one sealed output slot: the content endpoint requires the bearer
 * session, so the bytes come through fetch and leave through a transient object-URL anchor —
 * the same pattern the DAM viewer uses for authenticated files.
 */

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/design-system'
import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

export function OutputDownloadButton({
  outputRef,
  label,
  filename,
}: {
  outputRef: string
  label: string
  filename: string
}) {
  const t = useTranslations('chat.artifact.page.view')
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle')

  const download = async (): Promise<void> => {
    setState('busy')
    try {
      const response = await fetch(
        `${getApiBaseUrl()}/api/artifact-outputs/${encodeURIComponent(outputRef)}/content`,
        { headers: await getAuthHeaders(), cache: 'no-store' }
      )
      if (!response.ok) {
        setState('failed')
        return
      }
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      anchor.click()
      URL.revokeObjectURL(url)
      setState('idle')
    } catch {
      setState('failed')
    }
  }

  return (
    <Button
      variant="neutral"
      size="sm"
      leadingIcon="action.download"
      onClick={() => void download()}
      loading={state === 'busy'}
    >
      {state === 'failed' ? t('downloadFailed') : label}
    </Button>
  )
}
