import { redirect } from 'next/navigation'
import { readWelcomeSetupAvailability } from '@/app/api/onboarding/setup-core'

/**
 * A fresh FOSS installation enters its own setup. Core decides whether installation setup is open.
 *
 * A server redirect rather than a second render of Today: `/today` owns its own authentication gate
 * (an unauthenticated visitor lands on `/login?returnUrl=/today`, so signing in ends on Today), its
 * metadata and its preload, and a copy of any of that here would drift.
 */
export const dynamic = 'force-dynamic'

export default async function HomePage() {
  if (process.env.SARA_DEPLOYMENT_MODE === 'foss' && await readWelcomeSetupAvailability() !== 'closed') {
    redirect('/welcome')
  }
  redirect('/today')
}
