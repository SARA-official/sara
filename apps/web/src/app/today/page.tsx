import { randomUUID } from 'node:crypto'

import type { Metadata } from 'next'
import { cookies, headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'

import { INSTALL_OFFER_COOKIE, offeredWay, signInId } from '@/components/pwa/install-offer'
import { TodayScreen } from '@/features/today'
import { DEFAULT_TODAY_RAIL_WIDTH, readTodayRailOpen, readTodayRailWidth } from '@/features/today/rail-prefs'
import { authorizeTodayBootstrap, preloadToday } from '@/features/today/server/load-today'
import { createClient } from '@/lib/supabase/server'

/**
 * `/today` is the Today redesign (v5). It does not depend on the previous start page.
 */
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('today')
  return { title: t('title') }
}

export const dynamic = 'force-dynamic'

export default async function TodayPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>
} = {}) {
  const supabase = await createClient()
  // Local session first (short lock), then the stored page beside the verified user: one pass.
  const id = randomUUID()
  const session = supabase.auth.getSession()
  const preload = preloadToday({
    id,
    session,
    cookieHeader: cookies().then((store) => store.toString()),
  })
  const [verified, candidate] = await Promise.all([supabase.auth.getUser(), preload])
  const user = verified.data.user
  if (!user) redirect('/login?returnUrl=/today')

  const cookieHeader = (await headers()).get('cookie') ?? undefined
  const initialRail = {
    width: readTodayRailWidth(cookieHeader) ?? DEFAULT_TODAY_RAIL_WIDTH,
    open: readTodayRailOpen(cookieHeader),
  }
  // The mail-banner preview (`?mailError=`) exists for design review only, never in production.
  const raw = process.env.NODE_ENV === 'production' ? undefined : (await searchParams)?.mailError
  const mailPreview = typeof raw === 'string' ? raw : null
  const installOffer = offeredWay(
    (await cookies()).get(INSTALL_OFFER_COOKIE)?.value,
    signInId((await session).data.session?.access_token),
  )
  return (
    <TodayScreen
      bootstrap={authorizeTodayBootstrap(candidate, user.id, id)}
      mailPreview={mailPreview}
      initialRail={initialRail}
      installOffer={installOffer}
    />
  )
}
