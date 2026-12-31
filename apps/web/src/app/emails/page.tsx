import { Suspense } from 'react'
import { EmailRouteV2Shell } from '@/components/emails-v2/EmailRouteV2Shell'

export default function EmailsPage() {
  return <Suspense fallback={null}><EmailRouteV2Shell /></Suspense>
}
