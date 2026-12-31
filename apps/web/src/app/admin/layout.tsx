import { headers } from 'next/headers'
import { redirect } from 'next/navigation'

import { AuthGuard } from '@/components/auth/AuthGuard'
import { PlatformAdminShell } from '@/components/admin/PlatformAdminShell'
import { ROUTE_PATH_HEADER } from '@/i18n/client-catalog'

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  // The guards below hold their page back until the browser knows the session. A redirect thrown by
  // the page itself therefore never became an HTTP redirect, it ran in the browser while the whole
  // frame changed and left an empty page. From here the server answers 307 before anything is drawn.
  if ((await headers()).get(ROUTE_PATH_HEADER) === '/admin/plugins') redirect('/settings/plugins')
  return (
    <AuthGuard>
      <PlatformAdminShell>{children}</PlatformAdminShell>
    </AuthGuard>
  )
}
