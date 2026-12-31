'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Alert, Button, Card, PageHeader } from '@/design-system'
import { getPluginGatewayOrigin } from '@/lib/api-config'
import { pluginNavigationLabel, usePluginNavigationEntries } from '@/lib/api/plugin-navigation'
import { useAuth } from '@/lib/supabase/auth-context'
import {
  PluginSurfaceHost,
  type PluginSurfaceDescriptor,
  type PluginSurfaceLoadState,
} from './PluginSurfaceHost'
import { PluginLoadError, PluginLoading } from './PluginStates'
import styles from './plugins.module.css'

export const PLUGIN_APP_NAMESPACE = 'settings.plugins.app' as const

/**
 * The gate the host opens the surface under. Core answers `surfaceGranted` (the installation holds
 * every scope its active release declares) instead of handing the scopes to every member, so the
 * page grants this one sentinel exactly when that holds -- the same shape as the settings detail.
 */
const SURFACE_GATE_SCOPE = 'plugin.installation.surface.granted'

function humanizeSurfaceKey(key: string): string {
  return key
    .split('-')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

export interface PluginAppViewProps {
  readonly installationId: string
}

/**
 * The full page a plugin's main-navigation entry opens: the installation's first UI surface in
 * `PluginSurfaceHost`. It reads the same tenant-scoped list the sidebar does, so an installation
 * that is not active (or not this tenant's) is simply not there and says so.
 */
export function PluginAppView({ installationId }: PluginAppViewProps) {
  const t = useTranslations(PLUGIN_APP_NAMESPACE)
  const tRoot = useTranslations()
  const { user, loading: authLoading } = useAuth()
  const query = usePluginNavigationEntries()

  if (authLoading || (user && query.isPending)) return <PluginLoading label={t('loading')} />

  if (!user) return <Alert description={t('signIn')} />

  if (query.isError) {
    return (
      <PluginLoadError
        message={t('loadError')}
        retryLabel={t('retry')}
        onRetry={() => void query.refetch()}
      />
    )
  }

  const entry = (query.data ?? []).find((candidate) => candidate.installationId === installationId)
  if (!entry) {
    return (
      <div className={styles.stack} data-testid="plugin-app-unavailable">
        <Alert description={t('unavailable')} />
        <div className={styles.row}>
          <Button asChild variant="secondary" size="sm">
            <Link href="/settings/plugins">{t('toPluginSettings')}</Link>
          </Button>
        </div>
      </div>
    )
  }

  const surface: PluginSurfaceDescriptor = {
    pluginSlug: entry.pluginSlug ?? entry.installationId,
    key: entry.surface.id,
    kind: entry.surface.kind as PluginSurfaceDescriptor['kind'],
    route: entry.surface.entry,
    label: tRoot.has(entry.surface.title)
      ? tRoot(entry.surface.title)
      : humanizeSurfaceKey(entry.surface.id),
    requiredScope: SURFACE_GATE_SCOPE,
  }
  const state: PluginSurfaceLoadState = { status: 'loaded', surfaces: [surface] }

  return (
    <div className={styles.stack}>
      <PageHeader title={pluginNavigationLabel(entry)} />
      <Card>
        <PluginSurfaceHost
          state={state}
          grantedScopes={entry.surfaceGranted ? [SURFACE_GATE_SCOPE] : []}
          gatewayOrigin={getPluginGatewayOrigin()}
          installationId={entry.installationId}
          // The surfaces list only carries active installations, so an entry found here is active.
          installationState="active"
        />
      </Card>
    </div>
  )
}
