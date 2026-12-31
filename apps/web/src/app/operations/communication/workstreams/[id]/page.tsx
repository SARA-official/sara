'use client'

import { useParams } from 'next/navigation'
import { CommunicationWorkstreamDetailPage } from '@/components/dashboard/CommunicationDetailPages'

export default function OperationsCommunicationWorkstreamDetailRoute() {
  const params = useParams<{ id: string }>()
  return <CommunicationWorkstreamDetailPage id={String(params.id)} />
}
