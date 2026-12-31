'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'

import {
  DecisionsPanel,
  type DecisionsLoadState,
  type NewDecision,
} from '@/components/decisions/DecisionsPanel'
import { SettingsPageFrame } from '@/components/settings/shared/SettingsPageFrame'
import {
  DevControlRequestError,
  answerDevControlDecision,
  createDevControlDecision,
  type DevControlDecisionWriteSkipped,
  listDevControlDecisions,
} from '@/lib/api/dev-control'
import { useAuth } from '@/lib/supabase/auth-context'

/**
 * Settings > Decisions: the decisions recorded by this workspace's installed dev-control plugin
 * (D3). "Not installed" and "installed but too old" are reported as such, never as an empty list.
 */
export default function WorkspaceDecisionsPage() {
  const t = useTranslations('settings.decisions.page')
  const { user } = useAuth()
  const [state, setState] = useState<DecisionsLoadState>({ status: 'loading' })

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await listDevControlDecisions(signal)
      if (signal?.aborted) return
      if (response.state === 'not_installed') {
        setState({
          status: 'not-installed',
          installationState: response.installation?.state ?? null,
        })
      } else if (response.state === 'update_required') {
        setState({ status: 'update-required', requiredVersion: response.requiredVersion })
      } else {
        setState({
          status: 'loaded',
          decisions: response.decisions,
          truncated: response.truncated,
        })
      }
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

  /** A write that stored nothing says why: the page shows that state instead of reloading. */
  const afterWrite = useCallback(
    async (written: object) => {
      const skipped = written as Partial<DevControlDecisionWriteSkipped>
      if (skipped.state === 'update_required' && typeof skipped.requiredVersion === 'string') {
        setState({ status: 'update-required', requiredVersion: skipped.requiredVersion })
        return
      }
      if (skipped.state === 'not_installed') {
        setState({ status: 'not-installed', installationState: null })
        return
      }
      await load()
    },
    [load]
  )

  const create = useCallback(
    async (decision: NewDecision) => {
      const written =
        decision.kind === 'record'
          ? await createDevControlDecision({
              title: decision.title,
              status: decision.status,
              ...(decision.decision.length === 0 ? {} : { decision: decision.decision }),
            })
          : await createDevControlDecision({
              title: decision.title,
              question: decision.question,
              status: 'proposed',
              options: decision.options.map((option) => ({
                label: option.label,
                ...(option.consequence.length === 0 ? {} : { consequence: option.consequence }),
              })),
              // MVP: recipients are free-text labels, addressed as lanes.
              recipients: decision.recipients.map((label) => ({ kind: 'lane', id: label, label })),
            })
      await afterWrite(written)
    },
    [afterWrite]
  )

  const answer = useCallback(
    async (decisionId: string, optionId: string) => {
      await afterWrite(await answerDevControlDecision(decisionId, optionId))
    },
    [afterWrite]
  )

  return (
    <SettingsPageFrame title={t('title')} description={t('description')}>
      <DecisionsPanel
        state={state}
        onCreate={create}
        onAnswer={answer}
        currentUserId={user?.id ?? null}
      />
    </SettingsPageFrame>
  )
}
