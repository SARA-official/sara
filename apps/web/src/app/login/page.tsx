import { Suspense } from 'react'
import { getTranslations } from 'next-intl/server'
import { AuthFrame } from '@/design-system/patterns/AuthFrame'
import { LoginFormClientOnly } from '@/components/auth/LoginFormClientOnly'
import { LoginFormSkeleton } from '@/components/auth/LoginFormSkeleton'

export default async function LoginPage() {
  const t = await getTranslations('auth.login')

  return (
    <AuthFrame brand={t('brand')} tagline={t('tagline')}>
      <Suspense fallback={<LoginFormSkeleton label={t('loadingForm')} />}>
        {/* Self-hosted setup requires public registration to be closed. */}
        <LoginFormClientOnly registrationOpen={process.env.SARA_DEPLOYMENT_MODE !== 'foss'} />
      </Suspense>
    </AuthFrame>
  )
}
