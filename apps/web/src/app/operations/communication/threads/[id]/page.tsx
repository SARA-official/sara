'use client'

import { useParams } from 'next/navigation'
import { CommunicationThreadDetailPage } from '@/components/dashboard/CommunicationDetailPages'

export default function OperationsCommunicationThreadDetailRoute() {
  const params = useParams<{ id: string }>()
  return <CommunicationThreadDetailPage id={String(params.id)} />
}
