import { getLocale } from 'next-intl/server'
import { notFound, redirect } from 'next/navigation'
import { readWelcomeSetupAvailability } from '@/app/api/onboarding/setup-core'
import { WelcomeEntry } from '@/features/onboarding/WelcomeEntry'
import { welcomeAppDestination, welcomeSignInHref } from '@/features/onboarding/entry-routing'
import { isUiLocale } from '@/i18n/config'
import { getCurrentUser } from '@/lib/supabase/server'
import { canOpenWelcomePreview, onboardingPreviewReturnPath } from '@/features/onboarding/welcome-preview-access'

export default async function WelcomePage({
  searchParams,
}: {
  searchParams: Promise<{ returnUrl?: string | string[]; preview?: string | string[]; scripted?: string | string[]; setup?: string | string[] }>
}) {
  const [query, requested] = await Promise.all([searchParams, getLocale()])
  const browserLocale = isUiLocale(requested) ? requested : 'en'
  if (query.preview !== undefined) {
    const mode = query.preview
    if ((mode !== 'saas' && mode !== 'foss') || !await canOpenWelcomePreview()) notFound()
    const preview = query.scripted === '1' ? 'scripted' : 'workspace'
    return <WelcomeEntry key={`${mode}:${preview}`} mode={mode} preview={preview} browserLocale={browserLocale} returnHref={onboardingPreviewReturnPath} signInHref={welcomeSignInHref()} />
  }

  const user = await getCurrentUser()
  const returnUrl = typeof query.returnUrl === 'string' ? query.returnUrl : null
  const signInHref = welcomeSignInHref(returnUrl)

  if (!user && (process.env.SARA_DEPLOYMENT_MODE !== 'foss' || await readWelcomeSetupAvailability() === 'closed')) {
    redirect(signInHref)
  }

  return <WelcomeEntry
    mode={user ? 'saas' : 'foss'}
    browserLocale={browserLocale}
    setupFailed={!user && (query.setup === 'retry' || query.setup === 'registration-open') ? query.setup : undefined}
    returnHref={welcomeAppDestination(returnUrl)}
    signInHref={signInHref}
  />
}
