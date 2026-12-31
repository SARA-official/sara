'use client'

import { LoginForm } from '@/components/auth/LoginForm'

export function LoginFormClientOnly({ registrationOpen }: { registrationOpen: boolean }) {
  return <LoginForm registrationOpen={registrationOpen} />
}
