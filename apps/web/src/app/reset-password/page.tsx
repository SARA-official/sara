/**
 * Reset password page: new password form (accessed via email link).
 */

import { Suspense } from 'react'
import { getTranslations } from 'next-intl/server'
import { ResetPasswordForm } from '@/components/auth/ResetPasswordForm'
import { AuthFrame } from '@/design-system/patterns/AuthFrame'

export default async function ResetPasswordPage() {
  const t = await getTranslations('auth.login')

  return (
    <AuthFrame brand={t('brand')} tagline={t('tagline')}>
      <Suspense fallback={null}>
        <ResetPasswordForm />
      </Suspense>
    </AuthFrame>
  )
}
