'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useQuery } from '@tanstack/react-query'
import { SettingsPageFrame } from '@/components/settings/shared/SettingsPageFrame'
import { Alert, Badge, Button, Card, PanelCard } from '@/design-system'
import { getPluginGatewayOrigin } from '@/lib/api-config'
import { getCurrentTenantId } from '@/lib/api/current-tenant'
import {
  getPluginInstallation,
  isPluginInstallationNotFound,
  type PluginInstallationSummary,
} from '@/lib/api/plugin-installation'
import { useAuth } from '@/lib/supabase/auth-context'
import {
  PluginSurfaceHost,
  type PluginSurfaceDescriptor,
  type PluginSurfaceLoadState,
} from './PluginSurfaceHost'
import { PluginLoadError, PluginLoading } from './PluginStates'
import styles from './plugins.module.css'

export const PLUGIN_INSTALLATION_NAMESPACE = 'settings.plugins.installation' as const

const STATE_MESSAGE_KEYS: Record<PluginInstallationSummary['state'], string> = {
  draft: 'state.draft',
  testing: 'state.testing',
  active: 'state.active',
  disabled: 'state.disabled',
  uninstall_pending: 'state.uninstallPending',
  uninstalled: 'state.uninstalled',
  failed: 'state.failed',
}

const STATE_TONES: Record<
  PluginInstallationSummary['state'],
  'neutral' | 'info' | 'success' | 'warning' | 'danger'
> = {
  draft: 'neutral',
  testing: 'info',
  active: 'success',
  disabled: 'neutral',
  uninstall_pending: 'warning',
  uninstalled: 'neutral',
  failed: 'danger',
}

export const pluginInstallationQueryKeys = {
  currentTenant: (userId: string) => ['current-tenant', userId] as const,
  detail: (tenantId: string, installationId: string) =>
    ['plugin-installation', tenantId, installationId] as const,
}

export interface PluginInstallationDetailProps {
  readonly installationId: string
}

/**
 * The gate the `PluginSurfaceHost` iframe is opened under for the one surface this page renders.
 * The route returns the installation's actual `effectiveScopes` and the active release's
 * `declaredScopes`, not a per-surface required scope (the manifest's `required_scope` per surface
 * stays internal -- see `installation-admin.ts`'s `InstallationSurfaceSummary`). This page's own
 * gating question is coarser: "does this installation hold everything its active release declares?"
 * This sentinel scope is granted to the host exactly when that holds, so the existing granted/denied
 * rendering in `PluginSurfaceHost` applies without widening what it can express per surface.
 */
const SURFACE_GATE_SCOPE = 'plugin.installation.surface.granted'

/**
 * A manifest surface carries only `label_i18n_key` (`packages/plugin-contracts/src/manifest.ts`),
 * never a literal display string -- it is always a key meant to be looked up, in the plugin's own
 * `ui.translations` bundle. The host does not fetch and parse that bundle (a separate, heavier
 * change), and the API today hands back the raw key as `title`
 * (`apps/core/.../installation-admin.ts`'s `surfacesFromManifest`), so rendering it as-is shows an
 * operator a dotted key like `plugins.devControl.surfaces.sessions` instead of a name.
 *
 * This resolves it two ways, in order: (1) the app's own translation catalogue, on the chance the
 * plugin's key happens to be a real app-catalogue key (`tRoot.has`) -- never assume the app owns an
 * arbitrary plugin key, only use it when it is actually there; (2) failing that, a fallback built
 * from the surface's technical `key` (e.g. `sessions` -> `Sessions`), which is at least readable
 * and never a raw i18n key.
 */
function humanizeSurfaceKey(key: string): string {
  return key
    .split('-')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

/**
 * PLG-L03: shows one installed plugin's page from Settings -> Plugins, reached via
 * `PluginDirectory`'s "view details" link.
 *
 * The GET route now carries the active version's manifest (`ui.surfaces`, reduced to
 * id/title/entry/kind) and the installation's effective granted scopes
 * (`InstallationDetail`, `apps/core/src/plugins/installation/installation-admin.ts`). Without a
 * publication (`activeVersion === null`) there is nothing to render yet, so `PluginSurfaceHost` is
 * still mounted in its `not-wired` state with an honest reason -- the same pattern it already uses
 * for "no gateway origin configured". With a publication, only the first declared surface is handed
 * to `PluginSurfaceHost`; the rest are listed as data below it.
 */
export function PluginInstallationDetail({ installationId }: PluginInstallationDetailProps) {
  const t = useTranslations(PLUGIN_INSTALLATION_NAMESPACE)
  const tRoot = useTranslations()
  const { user, loading: authLoading } = useAuth()

  const tenantQuery = useQuery({
    queryKey: pluginInstallationQueryKeys.currentTenant(user?.id ?? 'anonymous'),
    queryFn: () => getCurrentTenantId(),
    enabled: !authLoading && Boolean(user),
    staleTime: 60_000,
    retry: false,
  })
  const tenantId = tenantQuery.data ?? null

  const installationQuery = useQuery({
    queryKey: tenantId
      ? pluginInstallationQueryKeys.detail(tenantId, installationId)
      : (['plugin-installation', 'pending'] as const),
    queryFn: ({ signal }) => getPluginInstallation(tenantId as string, installationId, signal),
    enabled: !authLoading && Boolean(user) && Boolean(tenantId),
    staleTime: 30_000,
    retry: false,
  })

  // No arrow: on the phone the settings bar above already carries the one back arrow (to the overview).
  const toDirectory = (
    <Button asChild variant="neutral" size="sm">
      <Link href="/settings/plugins">{t('backToDirectory')}</Link>
    </Button>
  )
  const beforeDetail = (content: ReactNode) => (
    <SettingsPageFrame title={tRoot('settings.plugins.page.title')} actions={toDirectory}>
      {content}
    </SettingsPageFrame>
  )

  if (authLoading) return beforeDetail(<PluginLoading label={t('checkingSession')} />)

  if (!user) return beforeDetail(<Alert description={t('signIn')} />)

  if (tenantQuery.isPending) return beforeDetail(<PluginLoading label={t('loading')} />)

  if (!tenantId) return beforeDetail(<Alert tone="danger" description={t('tenantUnavailable')} />)

  if (installationQuery.isPending) return beforeDetail(<PluginLoading label={t('loading')} />)

  if (installationQuery.isError) {
    if (isPluginInstallationNotFound(installationQuery.error)) {
      return beforeDetail(
        <Alert tone="danger" description={t('notFound')} data-testid="installation-not-found" />
      )
    }
    return beforeDetail(
      <PluginLoadError
        message={t('loadError')}
        retryLabel={t('retry')}
        onRetry={() => void installationQuery.refetch()}
      />
    )
  }

  const installation = installationQuery.data
  const release = installation.publication
  const gatewayOrigin = getPluginGatewayOrigin()
  const activeVersion = installation.activeVersion
  const effectiveScopes = installation.effectiveScopes
  const declaredScopes = activeVersion?.declaredScopes ?? []
  const surfaces = activeVersion?.surfaces ?? []
  const installationGranted = declaredScopes.every((scope) => effectiveScopes.includes(scope))

  const resolveSurfaceLabel = (rawLabel: string, surfaceKey: string): string =>
    tRoot.has(rawLabel) ? tRoot(rawLabel) : humanizeSurfaceKey(surfaceKey)

  let surfaceState: PluginSurfaceLoadState
  if (!activeVersion) {
    surfaceState = { status: 'not-wired', missing: t('surfacesNotWired') }
  } else if (surfaces.length === 0) {
    surfaceState = { status: 'loaded', surfaces: [] }
  } else {
    const first = surfaces[0]!
    surfaceState = {
      status: 'loaded',
      surfaces: [
        {
          pluginSlug: installation.pluginSlug ?? installation.pluginId,
          key: first.id,
          kind: first.kind as PluginSurfaceDescriptor['kind'],
          route: first.entry,
          label: resolveSurfaceLabel(first.title, first.id),
          requiredScope: SURFACE_GATE_SCOPE,
        },
      ],
    }
  }
  const hostGrantedScopes = installationGranted ? [SURFACE_GATE_SCOPE] : []

  return (
    <SettingsPageFrame
      title={installation.pluginName ?? t('unknownPlugin')}
      description={installation.pluginSlug ?? installation.pluginId}
      actions={
        <>
          <Badge size="xs" tone={STATE_TONES[installation.state]}>
            {t(STATE_MESSAGE_KEYS[installation.state])}
          </Badge>
          {toDirectory}
        </>
      }
    >
      <Card>
        <div className={styles.group}>
          {release ? (
            <>
              <p className={styles.muted}>
                {t('activeRelease', { version: release.version ?? t('unknownVersion') })}
              </p>
              {release.releaseStatus ? (
                <p className={styles.muted}>
                  {t('releaseStatus', { status: release.releaseStatus })}
                </p>
              ) : null}
            </>
          ) : (
            <p className={styles.muted}>{t('noPublication')}</p>
          )}
          {installation.disabledReason ? (
            <p className={styles.muted}>{installation.disabledReason}</p>
          ) : null}
        </div>
      </Card>
      {activeVersion ? (
        <PanelCard size="lg" title={t('scopesHeading')}>
          <div className={styles.group}>
            <p className={styles.muted}>
              {t('declaredScopes', {
                scopes:
                  declaredScopes.length > 0 ? declaredScopes.join(', ') : t('noScopesDeclared'),
              })}
            </p>
            <p className={styles.muted}>
              {t('effectiveScopes', {
                scopes:
                  effectiveScopes.length > 0 ? effectiveScopes.join(', ') : t('noScopesDeclared'),
              })}
            </p>
          </div>
        </PanelCard>
      ) : null}
      <PanelCard size="lg" title={t('surfacesHeading')} aria-label={t('surfacesAriaLabel')}>
        {activeVersion && surfaces.length === 0 ? (
          <p className={styles.muted}>{t('surfacesEmpty')}</p>
        ) : null}
        {surfaces.length > 1 ? (
          <ul className={styles.list} data-testid="surface-list">
            {surfaces.map((surface) => (
              <li key={surface.id} className={styles.muted}>
                {resolveSurfaceLabel(surface.title, surface.id)} · {surface.kind}
              </li>
            ))}
          </ul>
        ) : null}
        {activeVersion && surfaces.length === 0 ? null : (
          <PluginSurfaceHost
            state={surfaceState}
            grantedScopes={hostGrantedScopes}
            gatewayOrigin={gatewayOrigin}
            installationId={installation.installationId}
            installationState={installation.state}
          />
        )}
      </PanelCard>
    </SettingsPageFrame>
  )
}
