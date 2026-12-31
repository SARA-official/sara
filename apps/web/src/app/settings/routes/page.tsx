import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { getTranslations } from 'next-intl/server'
import { SettingsPageFrame } from '@/components/settings/shared/SettingsPageFrame'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import { buildRouteTree, countRoutes } from '@/lib/routes/route-tree.mjs'
import type { RouteNode } from '@/lib/routes/types'
import routeTreeSnapshot from '@/lib/generated/route-tree.json'
import { RouteTreeExplorer } from './RouteTreeExplorer'
import { WelcomePreviewLinks } from './WelcomePreviewLinks'

interface LoadedRouteTree {
  root: RouteNode
  count: number
  mode: 'live' | 'build snapshot'
}

/**
 * Local dev and Demo run `next dev` directly (no `predev`), so the committed
 * JSON snapshot can go stale there. When `src/app` is present on disk — true
 * for any environment that ships source, false for a deployed build that
 * only ships `.next` output — build the tree live from the same logic the
 * generator script uses. Otherwise fall back to the committed snapshot,
 * which `prebuild` keeps current for real builds.
 */
function loadRouteTree(): LoadedRouteTree {
  const appDir = join(process.cwd(), 'src', 'app')

  if (existsSync(appDir)) {
    try {
      const root = buildRouteTree(appDir) as RouteNode
      return { root, count: countRoutes(root), mode: 'live' }
    } catch {
      // Fall through to the committed snapshot below.
    }
  }

  return {
    root: routeTreeSnapshot.root as RouteNode,
    count: routeTreeSnapshot.count,
    mode: 'build snapshot',
  }
}

export default async function SettingsRoutesPage() {
  const { root, count, mode } = loadRouteTree()
  const t = await getTranslations('settings.routesPage')

  return (
    <SettingsPageFrame title={t('title')} description={t('description')}>
      <WelcomePreviewLinks />
      <SettingsGroup
        padded
        wrapDescription
        title={t('treeTitle')}
        description={
          <>
            {t('routeCount', { count })} · {mode === 'live' ? t('mode.live') : t('mode.snapshot')}
          </>
        }
      >
        <RouteTreeExplorer root={root} />
      </SettingsGroup>
    </SettingsPageFrame>
  )
}
