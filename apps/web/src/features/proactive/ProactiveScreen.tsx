'use client'

import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'
import {
  Button,
  Skeleton,
  Tooltip,
  TooltipProvider,
  TooltipTrigger,
  TooltipContent,
  type IconName,
} from '@/design-system'
import { useMobileLayout } from '@/lib/hooks/useMobileLayout'
import { ChatScreen } from '@/features/chat/ChatScreen'
import { useAuth } from '@/lib/supabase/auth-context'
import { toast } from '@/lib/toast'
import { useNotifications } from '@/lib/hooks/useNotifications'
import { localizeProactiveSaveFailure } from '@/lib/notifications/notification-copy'
import { cancelActiveChatRun, chatQueryKeys, useCurrentChatTenantId } from '@/lib/chat-queries'
import {
  editableConfiguration,
  proactiveApi,
  ProactiveApiError,
  type ProactiveConfiguration,
  type ProactiveEnvelope,
} from '@/lib/api/proactive'
import { SaraSettingsTabs } from './SaraSettingsTabs'
import { ProactiveSettingsPanel } from './ProactiveSettingsPanel'
import { ProactiveRunHistory } from './ProactiveRunHistory'
import styles from './ProactiveScreen.module.css'
import { ProactiveResetDialog, type ProactiveResetTarget } from './ProactiveResetDialog'

const DESKTOP_SETTINGS_QUERY = '(min-width: 1024px)'
function subscribeSettingsViewport(onChange: () => void) {
  const query = window.matchMedia?.(DESKTOP_SETTINGS_QUERY)
  query?.addEventListener('change', onChange)
  return () => query?.removeEventListener('change', onChange)
}

function HeaderAction({
  icon,
  label,
  description = label,
  disabled,
  pressed,
  expanded,
  controls,
  onClick,
}: {
  icon: IconName
  label: string
  description?: string
  disabled?: boolean
  pressed?: boolean
  expanded?: boolean
  controls?: string
  onClick?: () => void
}) {
  const button = (
    <Button
      iconOnly
      icon={icon}
      variant="ghost"
      appearance="toolbar"
      hitArea="always"
      disabledLook="dimmed"
      aria-label={label}
      aria-pressed={pressed}
      aria-expanded={expanded}
      aria-controls={controls}
      disabled={disabled}
      onClick={onClick}
    />
  )
  return (
    <Tooltip>
      <span className={styles.actionSlot}>
        {disabled ? (
          <TooltipTrigger asChild>
            <span tabIndex={0} aria-label={description} className={styles.disabledAction}>
              {button}
            </span>
          </TooltipTrigger>
        ) : (
          <TooltipTrigger asChild>{button}</TooltipTrigger>
        )}
      </span>
      <TooltipContent side="bottom" sideOffset={4}>
        {description}
      </TooltipContent>
    </Tooltip>
  )
}

export function ProactiveScreen() {
  const t = useTranslations('settings.proactive')
  const desktop = useSyncExternalStore(
    subscribeSettingsViewport,
    () => window.matchMedia?.(DESKTOP_SETTINGS_QUERY).matches === true,
    () => false
  )
  const { keyboardOpen, visualViewport } = useMobileLayout()
  const workspaceRef = useRef<HTMLDivElement>(null)
  const [editorBounds, setEditorBounds] = useState<{ top: number; height: number } | null>(null)
  const { user } = useAuth()
  const notificationT = useTranslations('notifications')
  const { refreshNotifications } = useNotifications()
  const saveFailureCopy = (failure: unknown) => {
    const apiError = failure instanceof ProactiveApiError ? failure : null
    return localizeProactiveSaveFailure(
      apiError?.details ?? {
        reason:
          apiError?.status === 401
            ? 'unauthorized'
            : apiError?.status === 403
              ? 'forbidden'
              : apiError?.code === 'PROACTIVE_STALE_REVISION'
                ? 'conflict'
                : 'failed',
      },
      notificationT
    )
  }
  const tenant = useCurrentChatTenantId()
  const scope = `${tenant.data ?? ''}:${user?.id ?? ''}`
  const ready = Boolean(user?.id && tenant.isSuccess && !tenant.isFetching && tenant.data)
  const queryClient = useQueryClient()
  const key = ['proactive', tenant.data, user?.id]
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => proactiveApi.get(signal),
    enabled: ready,
    retry: 3,
    refetchOnWindowFocus: true,
    refetchInterval: (current) => {
      const latest = current.state.data
      return latest?.session.active_run_id || (latest?.last_wake && !latest.last_wake.processed_at) ? 5000 : 60000
    },
  })
  const [editor, setEditor] = useState<{
    scope: string
    revision: number
    base: ProactiveConfiguration
    draft: ProactiveConfiguration
  } | null>(null)
  const [mobileSettings, setMobileSettings] = useState(false)
  const [desktopSettingsOpen, setDesktopSettingsOpen] = useState(true)
  const [resetTarget, setResetTarget] = useState<ProactiveResetTarget | null>(null)
  const resetTargetRef = useRef(resetTarget)
  resetTargetRef.current = resetTarget
  const bindingRef = useRef<string | null>(null)
  const [settingsOpenRequest, setSettingsOpenRequest] = useState(0)
  const settingsScrollRef = useRef<HTMLDivElement>(null)
  const [busy, setBusy] = useState(false)
  const notifiedLoadError = useRef<string | null>(null)
  const wakeKey = useRef<string | null>(null)
  const scopeRef = useRef(scope)
  scopeRef.current = scope
  const data = ready ? query.data : undefined
  bindingRef.current = data
    ? JSON.stringify([scope, data.settings.thread_id, data.settings.session_id])
    : null
  const isCurrentReset = (target: ProactiveResetTarget) =>
    resetTargetRef.current === target &&
    scopeRef.current === target.scope &&
    bindingRef.current === JSON.stringify([target.scope, target.threadId, target.sessionId])
  useEffect(() => {
    setResetTarget(null)
  }, [scope, data?.settings.thread_id, data?.settings.session_id])
  const ownedEditor = editor?.scope === scope ? editor : null
  const dirty = Boolean(
    ownedEditor && JSON.stringify(ownedEditor.draft) !== JSON.stringify(ownedEditor.base)
  )
  useEffect(() => {
    if (!data) return
    setEditor((current) => {
      if (
        current?.scope === scope &&
        JSON.stringify(current.draft) !== JSON.stringify(current.base)
      )
        return current
      const configuration = editableConfiguration(data.settings)
      return { scope, revision: data.config_revision, base: configuration, draft: configuration }
    })
  }, [data, scope])
  useEffect(() => {
    setBusy(false)
    wakeKey.current = null
  }, [scope])
  useEffect(() => {
    if (!data) return
    void queryClient.invalidateQueries({
      queryKey: chatQueryKeys.messages(data.settings.thread_id),
    })
    // A backend session change refreshes the canonical chat reader; this never schedules work.
  }, [data?.session.active_run_id, data?.session.status, data?.last_wake?.processed_at])
  const openSettings = () => {
    setMobileSettings(true)
    setSettingsOpenRequest((request) => request + 1)
  }
  useEffect(() => {
    if (!settingsOpenRequest) return
    if (settingsScrollRef.current) settingsScrollRef.current.scrollTop = 0
    document.getElementById('proactive-system-prompt')?.focus({ preventScroll: true })
  }, [settingsOpenRequest])
  useEffect(() => {
    if (!mobileSettings || !visualViewport || !workspaceRef.current) return
    const workspace = workspaceRef.current.getBoundingClientRect()
    const top = Math.max(0, visualViewport.offsetTop - workspace.top)
    const height = Math.max(
      0,
      Math.min(
        workspace.height - top,
        visualViewport.height - Math.max(0, workspace.top - visualViewport.offsetTop)
      )
    )
    setEditorBounds((current) =>
      current?.top === top && current.height === height ? current : { top, height }
    )
  }, [mobileSettings, visualViewport, settingsOpenRequest])
  useEffect(() => {
    if (!mobileSettings || !keyboardOpen) return
    const focused = document.activeElement
    if (focused instanceof HTMLElement && settingsScrollRef.current?.contains(focused)) {
      focused.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    }
  }, [mobileSettings, keyboardOpen, editorBounds])
  const acceptAutomation = (next: ProactiveEnvelope) => {
    queryClient.setQueryData(key, next)
    setEditor((current) =>
      current?.scope === scope
        ? {
            ...current,
            revision: next.config_revision,
            base: editableConfiguration(next.settings),
            draft: { ...current.draft, enabled: next.settings.enabled },
          }
        : current
    )
  }
  const accept = (next: ProactiveEnvelope) => {
    queryClient.setQueryData(key, next)
    const configuration = editableConfiguration(next.settings)
    setEditor({ scope, revision: next.config_revision, base: configuration, draft: configuration })
  }
  const action = async (operation: () => Promise<void>) => {
    if (busy) return
    const owner = scope
    setBusy(true)
    try {
      await operation()
    } catch (failure) {
      if (scopeRef.current === owner) {
        if (failure instanceof ProactiveApiError && failure.notificationQueued) {
          void refreshNotifications()
        } else {
          const copy = saveFailureCopy(failure)
          let body = copy.body ?? undefined
          if (failure instanceof ProactiveApiError && failure.code === 'PROACTIVE_STALE_REVISION') {
            // Someone saved in between: take over the newest revision, keep the unsaved draft.
            try {
              const next = await proactiveApi.get()
              if (scopeRef.current === owner) {
                queryClient.setQueryData(key, next)
                setEditor((current) => current?.scope === owner ? {
                  ...current,
                  revision: next.config_revision,
                  base: editableConfiguration(next.settings),
                } : current)
                body = t('conflictReloaded')
              }
            } catch {
              // The generic conflict text stays; a later save attempt fails the same way until reload.
            }
          }
          toast.error({ title: copy.title, description: body })
        }
      }
    } finally {
      if (scopeRef.current === owner) setBusy(false)
    }
  }
  useEffect(() => {
    if (!query.isError || query.failureCount < 3) {
      if (!query.isError) notifiedLoadError.current = null
      return
    }
    const signature = `${scope}:${query.error instanceof ProactiveApiError ? query.error.code : 'failed'}`
    if (notifiedLoadError.current === signature) return
    notifiedLoadError.current = signature
    // The existing notification channel owns persistent failures; no error row replaces content.
    if (query.error instanceof ProactiveApiError && query.error.notificationQueued) void refreshNotifications()
  }, [query.isError, query.failureCount, query.error, scope, refreshNotifications])
  if (!data || !ownedEditor) {
    return (
      <div className={styles.loading}>
        <SaraSettingsTabs active="proactive" />
        <div className={styles.loadingBody} aria-busy="true">
          <Skeleton size="md" />
          <Skeleton size="lg" className={styles.loadingField} />
          <Skeleton size="md" />
          <Skeleton size="md" />
        </div>
      </div>
    )
  }
  return (
    <div
      className={styles.screen}
      data-proactive-screen
      data-settings-open={mobileSettings || undefined}
      data-keyboard-open={keyboardOpen || undefined}
      ref={workspaceRef}
    >
      <SaraSettingsTabs active="proactive" />
      {resetTarget ? (
        <ProactiveResetDialog
          key={JSON.stringify(resetTarget)}
          target={resetTarget}
          isCurrent={isCurrentReset}
          currentEnvelope={() => queryClient.getQueryData<ProactiveEnvelope>(key)}
          refresh={async () => {
            const refreshed = await query.refetch()
            if (refreshed.error) throw refreshed.error
            return refreshed.data
          }}
          onApplied={acceptAutomation}
          onClose={() => setResetTarget(null)}
        />
      ) : null}
      <div className={`${styles.panes} ${mobileSettings ? styles.panesWithSettings : ''}`}>
        <div
          className={`${styles.settingsColumn} ${!desktopSettingsOpen ? styles.settingsCollapsed : ''}`}
        >
          <header className={styles.header}>
            <div className={styles.headerTop}>
              <h1>{t('proactive')}</h1>
              <TooltipProvider delayDuration={200} skipDelayDuration={300}>
                <div className={styles.headerControls}>
                  <HeaderAction
                    icon={data.settings.enabled ? 'status.paused' : 'action.present'}
                    label={data.settings.enabled ? t('pause') : t('activate')}
                    description={data.settings.enabled ? t('pause') : t('activate')}
                    pressed={data.settings.enabled}
                    disabled={busy}
                    onClick={() =>
                      void action(async () => {
                        const next = data.settings.enabled
                          ? await proactiveApi.pause(data.config_revision)
                          : await proactiveApi.update(data.config_revision, { enabled: true })
                        if (scopeRef.current === scope) acceptAutomation(next)
                      })
                    }
                  />
                  <HeaderAction
                    icon="entity.automation"
                    label={t('wakeNow')}
                    description={
                      busy
                        ? t('actionPending')
                        : data.needs_setup
                          ? t('setupRequired')
                          : data.effective_model.status !== 'available'
                            ? t('modelUnavailable')
                            : !data.settings.enabled
                              ? t('wakeRequiresAutomation')
                              : dirty
                                ? t('wakeRequiresSave')
                                : data.session.active_run_id
                                  ? t('runningNow')
                                  : t('wakeNow')
                    }
                    disabled={
                      busy ||
                      data.needs_setup ||
                      !data.settings.enabled ||
                      data.effective_model.status !== 'available' ||
                      dirty ||
                      Boolean(data.session.active_run_id)
                    }
                    onClick={() =>
                      void action(async () => {
                        wakeKey.current ??= crypto.randomUUID()
                        const receipt = await proactiveApi.wake(wakeKey.current)
                        if (scopeRef.current !== scope) return
                        wakeKey.current = null
                        toast.confirmation({ title: t(receipt.status) })
                        await query.refetch()
                      })
                    }
                  />
                  <HeaderAction
                    icon="action.close"
                    label={t('stop')}
                    disabled={busy || !data.session.active_run_id}
                    onClick={() => void action(async () => {
                      const result = await cancelActiveChatRun(data.settings.thread_id)
                      if (scopeRef.current !== scope) return
                      toast.confirmation({ title: t(result.cancelled ? 'stopped' : 'noActiveRun') })
                      await query.refetch()
                    })}
                  />
                  <HeaderAction
                    icon="navigation.settings"
                    label={t('settings')}
                    description={t('settings')}
                    controls="proactive-settings-editor"
                    expanded={desktop ? desktopSettingsOpen : mobileSettings}
                    onClick={() => {
                      if (desktop) setDesktopSettingsOpen((open) => !open)
                      else openSettings()
                    }}
                  />
                  <HeaderAction
                    icon="action.retry"
                    label={t('resetSession')}
                    description={busy ? t('actionPending') : t('resetSession')}
                    disabled={busy}
                    onClick={() =>
                      setResetTarget({
                        scope,
                        threadId: data.settings.thread_id,
                        sessionId: data.settings.session_id,
                      })
                    }
                  />
                </div>
              </TooltipProvider>
            </div>
            <p className={styles.headerStatus}>
              {t('automation')}: {data.settings.enabled ? t('on') : t('off')} ·{' '}
              {data.session.active_run_id ? t('runningNow') : t('idle')}
            </p>
          </header>
          <aside
            className={`${styles.settings} ${mobileSettings ? styles.settingsOpen : ''}`}
            aria-label={t('settings')}
            id="proactive-settings-editor"
            style={
              editorBounds
                ? ({
                    '--proactive-editor-top': `${editorBounds.top}px`,
                    '--proactive-editor-height': `${editorBounds.height}px`,
                  } as CSSProperties)
                : undefined
            }
          >
            <div
              className={styles.mobileControl}
            >
              <h2>{t('settings')}</h2>
              <Button
                variant="ghost"
                iconOnly
                icon="action.close"
                aria-label={t('closeSettings')}
                onClick={() => setMobileSettings(false)}
              />
            </div>
            <div
              ref={settingsScrollRef}
              className={styles.settingsScroll}
              data-proactive-form-scroller
            >
              <ProactiveRunHistory
                scope={scope}
                sessionId={data.settings.session_id}
                lastProcessedAt={data.last_wake?.processed_at ?? null}
              />
              <ProactiveSettingsPanel
                data={data}
                draft={ownedEditor.draft}
                busy={busy}
                onChange={(draft) => setEditor({ ...ownedEditor, draft })}
              />
            </div>
            <div className={styles.saveBar}>
              <Button
                disabled={
                  busy || !dirty ||
                  (!ownedEditor.draft.system_prompt.trim() && ownedEditor.draft.include_sara_persona !== true)
                }
                onClick={() =>
                  void action(async () => {
                    const next = await proactiveApi.update(ownedEditor.revision, {
                      system_prompt: ownedEditor.draft.system_prompt,
                      wake_prompt: ownedEditor.draft.wake_prompt,
                      model: ownedEditor.draft.model,
                      interval_minutes: ownedEditor.draft.interval_minutes,
                      prepare_mail_drafts: ownedEditor.draft.prepare_mail_drafts,
                      fact_check: ownedEditor.draft.fact_check,
                      include_sara_persona: ownedEditor.draft.include_sara_persona,
                      tool_denylist: ownedEditor.draft.tool_denylist,
                      delta_sources: ownedEditor.draft.delta_sources,
                    })
                    if (scopeRef.current === scope) {
                      accept(next)
                      toast.confirmation({ title: t('saved') })
                    }
                  })
                }
              >
                {t('save')}
              </Button>
            </div>
          </aside>
        </div>
        <main
          className={`${styles.chat} ${mobileSettings ? styles.chatHidden : ''}`}
          aria-label={t('debugChat')}
        >
          {data.needs_setup ? (
            <section className={styles.setupGuidance} aria-label={t('setupTitle')}>
              <div>
                <h2>{t('setupTitle')}</h2>
                <p>{t('setupHint')}</p>
              </div>
              <Button onClick={openSettings}>{t('setupAction')}</Button>
            </section>
          ) : null}
          <div className={styles.chatSurface}>
            <ChatScreen
              key={`${scope}:${data.settings.thread_id}`}
              variant="proactive"
              fixedThreadId={data.settings.thread_id}
              proactiveSendDisabled={
                data.needs_setup || data.effective_model.status !== 'available'
              }
            />
          </div>
        </main>
      </div>
    </div>
  )
}
