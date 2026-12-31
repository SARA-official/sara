/**
 * Registration page: new account with email, invitation token and password.
 */

import { Suspense } from 'react'
import { getTranslations } from 'next-intl/server'
import { RegisterForm } from '@/components/auth/RegisterForm'
import { AuthFrame } from '@/design-system/patterns/AuthFrame'

export default async function RegisterPage() {
  const t = await getTranslations('auth.login')

  return (
    <AuthFrame brand={t('brand')} tagline={t('tagline')}>
      <Suspense fallback={null}>
        <RegisterForm />
      </Suspense>
    </AuthFrame>
  )
}
