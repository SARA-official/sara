'use client'

import { useLocale, useTranslations } from 'next-intl'

import { useCallback, useEffect, useState } from 'react'

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  Card,
  InfoPopover,
  Progress,
  SaraIcon,
  Skeleton,
  StatusDot,
  cn,
} from '@/design-system'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import {
  getSemanticMemorySettings,
  updateSemanticMemorySettings,
  type SemanticMemoryEffectiveSettingsResponse,
} from '@/lib/api/settings-semantic-memory'
import styles from '../AiSettings.module.css'
import { SemanticMemorySettingsEditor } from './SemanticMemorySettingsEditor'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface SemanticMemoryScopePanelProps {
  initialSettings?: SemanticMemoryEffectiveSettingsResponse | null
  loadSettings?: () => Promise<SemanticMemoryEffectiveSettingsResponse>
  saveSettings?: typeof updateSemanticMemorySettings
}

export function SemanticMemoryScopePanel({
  initialSettings = null,
  loadSettings = getSemanticMemorySettings,
  saveSettings = updateSemanticMemorySettings,
}: SemanticMemoryScopePanelProps) {
  const t = useTranslations('settings.semanticMemoryPresentation')
  const locale = useLocale()

  const [settings, setSettings] = useState(initialSettings)
  const [loading, setLoading] = useState(!initialSettings)
  const [error, setError] = useState(false)
  const [waitingSince, setWaitingSince] = useState<number | null>(
    initialSettings ? null : Date.now()
  )
  const [showSkeleton, setShowSkeleton] = useState(false)
  const [showSlowHint, setShowSlowHint] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(false)
    setWaitingSince((current) => current ?? Date.now())
    try {
      setSettings(await loadSettings())
      setWaitingSince(null)
    } catch {
      setError(true)
    } finally {
      setLoading(false)
    }
  }, [loadSettings])

  useEffect(() => {
    if (!initialSettings) void load()
  }, [initialSettings, load])

  useEffect(() => {
    if (waitingSince === null) {
      setShowSkeleton(false)
      setShowSlowHint(false)
      return
    }
    const elapsed = Date.now() - waitingSince
    const skeletonTimer = setTimeout(() => setShowSkeleton(true), Math.max(0, 300 - elapsed))
    const hintTimer = setTimeout(() => setShowSlowHint(true), Math.max(0, 5_000 - elapsed))
    return () => {
      clearTimeout(skeletonTimer)
      clearTimeout(hintTimer)
    }
  }, [waitingSince])

  useEffect(() => {
    if (!error) return
    const timer = setTimeout(() => void load(), 3_000)
    return () => clearTimeout(timer)
  }, [error, load])

  const catchUp = settings?.runtime_activation.catch_up
  useEffect(() => {
    if (
      !catchUp ||
      !settings?.effective_settings.enabled ||
      !settings.effective_settings.email.enabled ||
      catchUp.completed >= catchUp.total ||
      loading ||
      error
    )
      return
    const timer = setTimeout(() => void load(), 15_000)
    return () => clearTimeout(timer)
  }, [
    catchUp,
    settings?.effective_settings.enabled,
    settings?.effective_settings.email.enabled,
    loading,
    error,
    load,
  ])

  const slowHint = showSlowHint ? (
    <span className={styles.slowHint}>
      <Skeleton size="xs" />
    </span>
  ) : null

  if (!settings) {
    return (
      <div className={styles.stackWide} aria-busy="true">
        {showSkeleton ? (
          <Card data-testid="semantic-memory-skeleton" aria-hidden="true">
            <div className={styles.stackWide}>
              <Skeleton size="sm" />
              <Skeleton size="lg" />
              <Skeleton size="lg" />
            </div>
          </Card>
        ) : null}
        {slowHint}
      </div>
    )
  }

  const effective = settings.effective_settings
  const effectiveScope = settings.scope_modes[0]
  const preparedScopes = settings.scope_modes.slice(1)
  const runtime = settings.runtime_activation
  const detailText = (detail: {code:string;count?:number;source_family?:string}) => {
    const key = `sourceReasons.${detail.code}`
    const reason = t.has(key) ? t(key) : t('sourceReasonUnknown')
    if (!detail.source_family) return detail.count === undefined ? reason : t('sourceReasonCountOnly',{reason,count:detail.count})
    const familyKey = `sourceFamilyLabels.${detail.source_family}`
    const source = t.has(familyKey) ? t(familyKey) : t('emailSource')
    return detail.count === undefined ? t('sourceReasonScope',{source,reason}) : t('sourceReasonCount',{source,reason,count:detail.count})
  }
  const dateText = (value: string) =>
    formatDisplayStamp(locale, value, undefined, { style: STAMP.medium, plain: true })

  return (
    <div className={styles.sections}>
      <div className={styles.actions}>
        {slowHint}
        <Button
          variant="neutral"
          size="sm"
          leadingIcon="action.refresh"
          loading={loading}
          onClick={() => void load()}
        >
          {t('refresh')}
        </Button>
      </div>

      <SettingsGroup
        padded
        title={t('sourceScope')}
        description={t(
          'effectiveSourceBoundariesForThisWorkspaceThisViewIsReadOnlyDuringTheFoundationRelease'
        )}
        wrapDescription
      >
        <div className={styles.rows}>
          <div className={styles.iconLine}>
            <span className={styles.success}>
              <SaraIcon name="status.success" size="sm" decorative />
            </span>
            <div className={styles.stackTight}>
              <p className={styles.name}>{t(`scopes.${effectiveScope.kind}`)}</p>
              <p className={styles.help}>
                {t('currentEffectiveScope')} {t(`sources.${settings.source}`)}
              </p>
            </div>
          </div>
          <div className={styles.stack}>
            <p className={styles.name}>{t('preparedScopeModes')}</p>
            <ul className={cn(styles.bareList, styles.columns)}>
              {preparedScopes.map((scope) => (
                <li key={scope.kind} className={styles.stackTight}>
                  <p className={styles.text}>{t(`scopes.${scope.kind}`)}</p>
                  <p className={styles.help}>{t('preparedNotActive')}</p>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </SettingsGroup>

      <SettingsGroup
        padded
        title={t('runtimeActivation')}
        description={t('runtimeFromSavedSettings')}
        headerAction={
          <InfoPopover label={t('processingDetails')}>
            <div className={styles.stack}>
              <p className={styles.strong}>{t('processingDetails')}</p>
              {runtime.catch_up ? (
                <div className={cn(styles.text, styles.stackTight)}>
                  <p className={styles.name}>
                    {t('catchUpProgress', {
                      count: runtime.catch_up.completed,
                      total: runtime.catch_up.total,
                    })}
                  </p>
                  <p>
                    {runtime.catch_up.since
                      ? t('catchUpSince', { date: dateText(runtime.catch_up.since) })
                      : t('catchUpAllHistory')}
                  </p>
                  {runtime.catch_up.failed > 0 ? (
                    <p>{t('catchUpFailed', { count: runtime.catch_up.failed })}</p>
                  ) : null}
                  {(runtime.catch_up.admission_excluded_count ?? 0) > 0 ? (
                    <p>
                      {t('catchUpAdmissionExcluded', {
                        count: runtime.catch_up.admission_excluded_count!,
                      })}
                    </p>
                  ) : null}
                  {runtime.catch_up.gate_counts ? (
                    <>
                      <p className={styles.name}>{t('gateReasons')}</p>
                      {(
                        ['bulk', 'drop', 'quarantine', 'review_fallback', 'pending'] as const
                      ).map((reason) =>
                        runtime.catch_up!.gate_counts![reason] > 0 ? (
                          <p key={reason}>
                            {t(`gateReasonsLabels.${reason}`, {
                              count: runtime.catch_up!.gate_counts![reason],
                            })}
                          </p>
                        ) : null
                      )}
                    </>
                  ) : null}
                </div>
              ) : null}
              <div className={cn(styles.help, styles.stackTight)}>
                <p>
                  {t('postTerminalProcessing')} {t('notEffectiveYet')} {t('memoryPassPending')}
                </p>
                <p>
                  {t('nextTurnFreshnessWait')} {t('notEffectiveYet')} {t('memoryPassPending')}
                </p>
                <p>
                  {t('reprocessMaterialProfileChanges')}: {t('notEffectiveYet')}{' '}
                  {t('noAutomaticReprocessing')}
                </p>
                <p>{t('supportedAttachmentTypes')}</p>
                <p>{t('activationWaiverRemains')}</p>
                {(runtime.limitation_details ?? runtime.limitations?.map(code=>({code})))?.map((detail,index) => (
                  <p key={`${detail.code}:${index}`}>{detailText(detail)}</p>
                ))}
              </div>
            </div>
          </InfoPopover>
        }
        wrapDescription
      >
        <StatusDot tone={runtime.state === 'active' ? 'success' : 'neutral'}>
          {t(
            runtime.state === 'active'
              ? 'runtimeActive'
              : runtime.reason_code === 'settings_disabled'
                ? 'runtimeDisabled'
                : 'runtimeNotApplied'
          )}
        </StatusDot>
        {runtime.catch_up && runtime.catch_up.total > 0 ? (
          <Accordion type="single" collapsible defaultValue="catch-up">
            <AccordionItem value="catch-up">
              <AccordionTrigger>{t('catchUpProcess')}</AccordionTrigger>
              <AccordionContent>
                <div className={styles.stack}>
                  <p className={styles.text}>
                    {t('catchUpProgress', {
                      count: runtime.catch_up.completed,
                      total: runtime.catch_up.total,
                    })}
                  </p>
                  <Progress
                    size="sm"
                    visuallyHiddenHeader
                    label={t('catchUpProcess')}
                    statusText={t('catchUpProgress', {
                      count: runtime.catch_up.completed,
                      total: runtime.catch_up.total,
                    })}
                    value={runtime.catch_up.completed}
                    max={runtime.catch_up.total}
                  />
                  <p className={styles.help}>
                    {runtime.catch_up.since
                      ? t('catchUpSince', { date: dateText(runtime.catch_up.since) })
                      : t('catchUpAllHistory')}
                  </p>
                </div>
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        ) : null}
        {runtime.last_unit_at ? (
          <p className={styles.help}>
            {t('lastKnowledgeUnit', { date: dateText(runtime.last_unit_at) })}
          </p>
        ) : null}
      </SettingsGroup>

      <div className={styles.cards}>
        <SettingsGroup
        padded
        title={t('chatSource')}
        description={t(effective.enabled && effective.chat.enabled ? 'enabled' : 'disabled')}
        wrapDescription
      >
          <div className={cn(styles.help, styles.stackTight)}>
            <p>
              {t('postTerminalProcessing')}{' '}
              {effective.chat.postTerminalProcessing ? t('enabled') : t('disabled')}
            </p>
            <p>
              {t('nextTurnFreshnessWait')} {effective.chat.nextTurnWaitMs.toLocaleString()} ms
            </p>
          </div>
        </SettingsGroup>

        <SettingsGroup
        padded
        title={t('emailSource')}
        description={t(effective.enabled && effective.email.enabled ? 'enabled' : 'disabled')}
        wrapDescription
      >
          <div className={cn(styles.help, styles.stackTight)}>
            {settings.mail_processing_permission ? (
              <p>
                {t('mailProcessingPermission')}:{' '}
                {t(
                  settings.mail_processing_permission.allowed
                    ? 'mailProcessingAllowed'
                    : 'mailProcessingBlocked'
                )}
              </p>
            ) : null}
            <p>
              {t('historyStarts')}{' '}
              {effective.email.defaultHistoryStartAt
                ? dateText(effective.email.defaultHistoryStartAt)
                : t('catchUpAllHistory')}
            </p>
            <p>
              {t('threadContext')}{' '}
              {effective.email.includeThreadContext ? t('included') : t('excluded')}
            </p>
            <p>
              {t('attachments')}{' '}
              {effective.email.includeAttachments ? t('included') : t('excluded')}
            </p>
            <p>
              {t('processingPolicy')} {t(`policies.${effective.email.defaultProcessingPolicy}`)}
            </p>
            <p>
              {t('excludedByDefault')} {effective.email.defaultExcludedContainers.join(', ')}
            </p>
          </div>
        </SettingsGroup>
      </div>

      {settings.editable && effectiveScope.mutation_available ? (
        <SemanticMemorySettingsEditor
          settings={settings}
          saveSettings={saveSettings}
          onSaved={(updated) => setSettings(updated)}
        />
      ) : null}
    </div>
  )
}
