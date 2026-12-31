'use client'

import { useEffect, useMemo, useReducer, useState } from 'react'
import Link from 'next/link'
import { LinkOpeningMark } from '@/lib/navigation/record-open'
import { useTranslations } from 'next-intl'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { PluginListItem } from '@sara/contracts'
import { Alert, Badge, Button, EmptyState, PanelCard } from '@/design-system'
import { listPlugins } from '@/lib/api/plugins'
import { setPluginInstallationEnabled } from '@/lib/api/plugin-installation'
import { pluginNavigationQueryKeys } from '@/lib/api/plugin-navigation'
import { usePlatformAdminCapability } from '@/lib/hooks/usePlatformAdminCapability'
import { ACTIVE_WORKSPACE_CHANGE_EVENT, getActiveWorkspaceId } from '@/lib/active-workspace'
import { useAuth } from '@/lib/supabase/auth-context'
import { PluginLoadError, PluginLoading } from './PluginStates'
import styles from './plugins.module.css'

export const PLUGIN_DIRECTORY_NAMESPACE = 'settings.plugins.directory' as const

export interface PluginDirectoryQuerySubject {
  userId: string
  workspaceId: string | null
}

export const pluginDirectoryQueryKeys = {
  all: ['plugin-directory'] as const,
  subject: ({ userId, workspaceId }: PluginDirectoryQuerySubject) =>
    ['plugin-directory', 'user', userId, 'workspace', workspaceId ?? 'session-default'] as const,
}

export function getPluginDirectoryQuerySubject(
  user: ReturnType<typeof useAuth>['user']
): PluginDirectoryQuerySubject | null {
  if (!user?.id) return null
  return { userId: user.id, workspaceId: getActiveWorkspaceId(user.id) }
}

type PluginInstallation = NonNullable<PluginListItem['installation']>

const INSTALLATION_STATE_MESSAGE_KEYS: Record<PluginInstallation['state'], string> = {
  draft: 'state.draft',
  testing: 'state.testing',
  active: 'state.active',
  disabled: 'state.disabled',
  uninstall_pending: 'state.uninstallPending',
  uninstalled: 'state.uninstalled',
  failed: 'state.failed',
}

const CATALOG_STATUS_MESSAGE_KEYS: Record<PluginListItem['status'], string> = {
  active: 'catalogStatus.active',
  deprecated: 'catalogStatus.deprecated',
  blocked: 'catalogStatus.blocked',
}

/** A status is information, not an action: an outline badge with its subject named in front. */
function LabelledStatus({ label, value }: { label: string; value: string }) {
  return (
    <Badge size="xs" icon={false}>
      <span className={styles.badgeLabel}>{label}</span>
      <span>{value}</span>
    </Badge>
  )
}

function InstallationToggle({
  tenantId,
  installation,
}: {
  tenantId: string
  installation: PluginInstallation
}) {
  const t = useTranslations(PLUGIN_DIRECTORY_NAMESPACE)
  const queryClient = useQueryClient()
  const [confirmedState, setConfirmedState] = useState<PluginInstallation['state'] | null>(null)
  const canDisable = installation.state === 'active' || installation.state === 'testing'
  const canEnable = installation.state === 'disabled'
  const mutation = useMutation({
    mutationFn: (enabled: boolean) =>
      setPluginInstallationEnabled(tenantId, installation.id, enabled),
    onSuccess: async (result) => {
      setConfirmedState(result.state)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: pluginDirectoryQueryKeys.all }),
        queryClient.invalidateQueries({ queryKey: pluginNavigationQueryKeys.all }),
      ])
    },
  })

  if (!canDisable && !canEnable && confirmedState === null) return null

  return (
    <div className={styles.group}>
      {canDisable || canEnable ? (
        <div className={styles.row}>
          <Button
            size="sm"
            variant={canDisable ? 'secondary' : 'primary'}
            loading={mutation.isPending}
            onClick={() => {
              setConfirmedState(null)
              mutation.mutate(canEnable)
            }}
          >
            {canDisable ? t('disable') : t('enable')}
          </Button>
        </div>
      ) : null}
      {confirmedState ? (
        <p role="status" className={styles.muted}>
          {t('stateChanged', { state: t(INSTALLATION_STATE_MESSAGE_KEYS[confirmedState]) })}
        </p>
      ) : null}
      {mutation.isError ? (
        <Alert tone="danger" density="compact" description={t('stateChangeFailed')} />
      ) : null}
    </div>
  )
}

function PluginCard({
  plugin,
  tenantId,
  canManage,
}: {
  plugin: PluginListItem
  tenantId: string
  canManage: boolean
}) {
  const t = useTranslations(PLUGIN_DIRECTORY_NAMESPACE)
  const installation = plugin.installation
  const release = installation?.publication?.release
  const isInstalled = installation?.state !== 'uninstalled'

  return (
    <PanelCard
      title={plugin.name}
      description={`${plugin.publisher} · ${plugin.slug}`}
      actions={
        <>
          <Badge size="xs" icon={false}>
            {plugin.trust_level}
          </Badge>
          <LabelledStatus
            label={t('catalogLabel')}
            value={t(CATALOG_STATUS_MESSAGE_KEYS[plugin.status])}
          />
        </>
      }
    >
      {plugin.description ? <p className={styles.text}>{plugin.description}</p> : null}
      {installation ? (
        <PanelCard
          as="h3"
          tone="inset"
          title={isInstalled ? t('installed') : t('notInstalled')}
          actions={
            <LabelledStatus
              label={t('installationLabel')}
              value={t(INSTALLATION_STATE_MESSAGE_KEYS[installation.state])}
            />
          }
        >
          <div className={styles.group}>
            <p className={styles.muted}>
              {release
                ? t('release', { version: release.version, apiVersion: release.api_version })
                : t('noPublication')}
            </p>
            {installation.disabled_reason ? (
              <p className={styles.muted}>{installation.disabled_reason}</p>
            ) : null}
          </div>
          {canManage ? (
            <InstallationToggle tenantId={tenantId} installation={installation} />
          ) : null}
          <div className={styles.row}>
            <Button asChild variant="secondary" size="sm">
              <Link href={`/settings/plugins/${installation.id}`}>
                {t('viewInstallation')}
                <LinkOpeningMark />
              </Link>
            </Button>
          </div>
        </PanelCard>
      ) : (
        <p className={styles.muted}>{t('notPublished')}</p>
      )}
    </PanelCard>
  )
}

export function PluginDirectory() {
  const t = useTranslations(PLUGIN_DIRECTORY_NAMESPACE)
  const { user, loading: authLoading } = useAuth()
  const { isPlatformAdmin } = usePlatformAdminCapability()
  const [workspaceRevision, refreshWorkspace] = useReducer((revision) => revision + 1, 0)

  useEffect(() => {
    if (!user?.id) return

    const handleWorkspaceChange = (event: Event) => {
      const detail = (event as CustomEvent<{ userId?: string }>).detail
      if (!detail?.userId || detail.userId === user.id) refreshWorkspace()
    }
    const handleStorage = () => refreshWorkspace()

    window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, handleWorkspaceChange)
    window.addEventListener('storage', handleStorage)
    return () => {
      window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, handleWorkspaceChange)
      window.removeEventListener('storage', handleStorage)
    }
  }, [user?.id])

  const querySubject = useMemo(
    () => getPluginDirectoryQuerySubject(user),
    [user, workspaceRevision]
  )
  const query = useQuery({
    queryKey: querySubject
      ? pluginDirectoryQueryKeys.subject(querySubject)
      : [...pluginDirectoryQueryKeys.all, 'inactive'],
    queryFn: ({ signal }) => listPlugins(signal),
    enabled: !authLoading && Boolean(querySubject),
    staleTime: 60_000,
    retry: false,
  })

  if (authLoading) return <PluginLoading label={t('checkingSession')} cards={2} />

  if (!user) return <Alert description={t('signIn')} />

  if (query.isPending) return <PluginLoading label={t('loading')} cards={2} />

  if (query.isError) {
    return (
      <PluginLoadError
        message={t('loadError')}
        retryLabel={t('retry')}
        onRetry={() => void query.refetch()}
      />
    )
  }

  if (query.data.items.length === 0) {
    return (
      <EmptyState
        state="empty"
        icon="navigation.plugin"
        title={t('empty')}
        description={t('summary', { count: 0 })}
      />
    )
  }

  return (
    <section aria-label={t('ariaLabel')} className={styles.stack}>
      <p className={styles.muted}>{t('summary', { count: query.data.items.length })}</p>
      <div className={styles.grid}>
        {query.data.items.map((plugin) => (
          <PluginCard
            key={plugin.id}
            plugin={plugin}
            tenantId={query.data.scope.tenant_id}
            canManage={isPlatformAdmin}
          />
        ))}
      </div>
    </section>
  )
}
