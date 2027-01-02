import 'server-only'

import { headers } from 'next/headers'
import { getCurrentUser } from '@/lib/supabase/server'

const demoOrigin = 'https://demo.hosted-sara.example'
export const onboardingPreviewReturnPath = '/settings/routes'

export async function canOpenWelcomePreview(): Promise<boolean> {
  if (process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/$/, '') !== demoOrigin) return false
  const request = await headers()
  const host = request.get('x-forwarded-host') ?? request.get('host')
  if (host !== new URL(demoOrigin).host) return false
  return Boolean(await getCurrentUser())
}
