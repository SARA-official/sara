'use client'

import { useEffect, useState } from 'react'
import { PolicyDetailPage } from '@/components/settings/PolicyDetailPage'

interface PageProps {
  params: Promise<{
    id: string
  }>
}

export default function PolicyDetailPageRoute({ params }: PageProps) {
  const [policyId, setPolicyId] = useState<string>('')

  useEffect(() => {
    params.then((resolvedParams) => {
      setPolicyId(resolvedParams.id)
    })
  }, [params])

  if (!policyId) return null

  return <PolicyDetailPage policyId={policyId} />
}
