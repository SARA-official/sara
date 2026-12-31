import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { connection } from 'next/server'
import { SettingsLayout } from '@/components/settings/SettingsLayout'
import { AuthGuard } from '@/components/auth/AuthGuard'
import { ROUTE_PATH_HEADER } from '@/i18n/client-catalog'
import { getSettingsReleaseMetadata } from '@/lib/release-metadata.server'

export default async function Layout({ children }: { children: React.ReactNode }) {
  await connection()
  // AuthGuard holds its page back until the browser knows the session, so a redirect thrown by the
  // page answers 200 and runs in the browser. From here the server answers 307. The target lies
  // under this same layout, its guard stays in force.
  if ((await headers()).get(ROUTE_PATH_HEADER) === '/settings/memory') redirect('/settings/wiki-editor')
  const releaseMetadata = await getSettingsReleaseMetadata()
  return (
    <AuthGuard>
      <SettingsLayout releaseMetadata={releaseMetadata}>{children}</SettingsLayout>
    </AuthGuard>
  )
}
