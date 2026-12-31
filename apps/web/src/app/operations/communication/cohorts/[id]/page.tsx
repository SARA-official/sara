'use client'

import { useParams } from 'next/navigation'
import { CommunicationCohortDetailPage } from '@/components/dashboard/CommunicationDetailPages'

export default function OperationsCommunicationCohortDetailRoute() {
  const params = useParams<{ id: string }>()
  return <CommunicationCohortDetailPage id={String(params.id)} />
}
