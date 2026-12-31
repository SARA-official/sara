'use client'

import { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { useRecordOpen } from '@/lib/navigation/record-open'
import { Hat } from '@/types/hats'
import { HatCard } from './HatCard'

import { getAuthHeaders } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import { Alert, AlertDescription, Card, Skeleton, StateNotice } from '@/design-system'
import { getCurrentTenantId } from '@/lib/api/current-tenant'

interface HatManagerPageProps {
  initialHats?: Hat[]
}

export function HatManagerPage({ initialHats = [] }: HatManagerPageProps) {
  const router = useRouter()
  const { open, opening } = useRecordOpen()
  const [hats, setHats] = useState<Hat[]>(initialHats)
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const fetchHats = async () => {
    setIsLoading(true)
    setError(null)

    try {
      const headers = await getAuthHeaders()

      const tenantId = await getCurrentTenantId()
      if (!tenantId) {
        throw new Error('No current tenant found')
      }

      const response = await fetch(`${getApiBaseUrl()}/api/hats?tenant_id=${tenantId}`, { headers })

      if (!response.ok) {
        throw new Error('Failed to fetch hats')
      }

      const data: Hat[] = await response.json()
      setHats(data)
    } catch (err) {
      console.error('Error fetching hats:', err)
      setError(err instanceof Error ? err.message : 'Failed to load hats')
    } finally {
      setIsLoading(false)
    }
  }

  useEffect(() => {
    if (initialHats.length === 0) {
      fetchHats()
    }
  }, [])

  const handleEdit = (hat: Hat) => open(`/hats/${hat.id}`, hat.id)

  const handleSetDefault = async (hat: Hat) => {
    setIsLoading(true)
    setError(null)

    try {
      const headers = await getAuthHeaders()

      const tenantId = await getCurrentTenantId()
      if (!tenantId) {
        throw new Error('No current tenant found')
      }

      const response = await fetch(`${getApiBaseUrl()}/api/hats/${hat.id}/set-default`, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ tenant_id: tenantId }),
      })

      if (!response.ok) {
        throw new Error('Failed to set default hat')
      }

      // Update local state
      setHats((prev) =>
        prev.map((h) => ({
          ...h,
          is_default: h.id === hat.id,
        }))
      )
      router.refresh()
    } catch (err) {
      console.error('Error setting default hat:', err)
      setError(err instanceof Error ? err.message : 'Failed to set default hat')
    } finally {
      setIsLoading(false)
    }
  }

  if (isLoading && hats.length === 0) {
    return (
      <div className="space-y-3" aria-busy="true">
        {[0, 1, 2].map((row) => (
          <Card key={row} size="md" className="space-y-3">
            <Skeleton size="md" className="w-1/3" />
            <Skeleton size="xs" className="w-2/3" />
          </Card>
        ))}
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {error && (
        <Alert tone="danger" icon="status.error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {hats.length === 0 ? (
        <StateNotice kind="empty" message="No hats yet. Create your first hat to get started." />
      ) : (
        <div className="space-y-3">
          {hats.map((hat) => (
            <HatCard
              key={hat.id}
              hat={hat}
              opening={opening === hat.id}
              onEdit={handleEdit}
              onSetDefault={handleSetDefault}
            />
          ))}
        </div>
      )}
    </div>
  )
}
