'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'

import {
  WorkItemsPanel,
  type NewWorkItemStatus,
  type WorkItemsLoadState,
} from '@/components/work-items/WorkItemsPanel'
import { SettingsPageFrame } from '@/components/settings/shared/SettingsPageFrame'
import {
  DevControlRequestError,
  createDevControlWorkItem,
  listDevControlWorkItems,
} from '@/lib/api/dev-control'

/**
 * Settings > Work items: the work items stored by this workspace's installed dev-control plugin
 * (PLG-L07). "Not installed" is reported as such, never as an empty backlog.
 */
export default function WorkspaceWorkItemsPage() {
  const t = useTranslations('settings.workItems.page')
  const [state, setState] = useState<WorkItemsLoadState>({ status: 'loading' })

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await listDevControlWorkItems(signal)
      if (signal?.aborted) return
      setState(
        response.state === 'not_installed'
          ? { status: 'not-installed', installationState: response.installation?.state ?? null }
          : {
              status: 'loaded',
              items: response.items,
              coverage: response.coverage,
              truncated: response.truncated,
            }
      )
    } catch (error) {
      if (signal?.aborted) return
      setState({
        status: 'failed',
        reason: error instanceof DevControlRequestError ? error.code : 'DEV_CONTROL_FAILED',
      })
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  const create = useCallback(
    async (title: string, status: NewWorkItemStatus) => {
      await createDevControlWorkItem({ title, status })
      await load()
    },
    [load]
  )

  return (
    <SettingsPageFrame title={t('title')} description={t('description')}>
      <WorkItemsPanel state={state} onCreate={create} />
    </SettingsPageFrame>
  )
}
