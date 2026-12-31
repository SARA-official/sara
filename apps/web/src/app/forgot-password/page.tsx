/**
 * Forgot password page: request a reset link.
 */

import { getTranslations } from 'next-intl/server'
import { ForgotPasswordForm } from '@/components/auth/ForgotPasswordForm'
import { AuthFrame } from '@/design-system/patterns/AuthFrame'

export default async function ForgotPasswordPage() {
  const t = await getTranslations('auth.login')

  return (
    <AuthFrame brand={t('brand')} tagline={t('tagline')}>
      <ForgotPasswordForm selfHosted={process.env.SARA_DEPLOYMENT_MODE === 'foss'} />
    </AuthFrame>
  )
}
