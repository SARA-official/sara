'use client'

import { useEffect, useState } from 'react'
import { useLocale } from 'next-intl'

import { getAuthHeaders } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import { Combobox, SaraIcon, type ComboboxOption } from '@/design-system'
import { getCurrentTenantId } from '@/lib/api/current-tenant'

interface Hat {
  id: string
  name: string
}

interface HatComboboxProps {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  disabled?: boolean
  className?: string
}

export function HatCombobox({
  value,
  onChange,
  placeholder,
  disabled = false,
  className,
}: HatComboboxProps) {
  const locale = useLocale()
  const isGerman = locale.toLowerCase().startsWith('de')
  const [hats, setHats] = useState<Hat[]>([])
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    const fetchHats = async () => {
      setLoading(true)
      try {
        const baseUrl = getApiBaseUrl()
        const authHeaders = await getAuthHeaders()
        const tenantId = await getCurrentTenantId()
        if (!tenantId) {
          throw new Error('No current tenant found')
        }

        const hatsResponse = await fetch(`${baseUrl}/api/hats?tenant_id=${tenantId}`, {
          headers: authHeaders,
        })
        if (!hatsResponse.ok) {
          throw new Error('Failed to fetch hats')
        }

        const hatsData = await hatsResponse.json()
        setHats(Array.isArray(hatsData) ? hatsData : [])
      } catch (error) {
        console.error('Error fetching hats:', error)
      } finally {
        setLoading(false)
      }
    }

    fetchHats()
  }, [])

  const options: ComboboxOption[] = hats.map((hat) => ({
    value: hat.id,
    label: hat.name,
    leading: <SaraIcon name="entity.work" size="sm" decorative />,
  }))

  return (
    <Combobox
      label={placeholder ?? (isGerman ? 'Kontext auswählen…' : 'Select a context…')}
      options={options}
      value={value || null}
      onValueChange={(next) => onChange(next ?? '')}
      placeholder={placeholder ?? (isGerman ? 'Kontext auswählen…' : 'Select a context…')}
      searchLabel={isGerman ? 'Kontexte suchen…' : 'Search contexts…'}
      searchPlaceholder={isGerman ? 'Kontexte suchen…' : 'Search contexts…'}
      emptyMessage={isGerman ? 'Keine Kontexte gefunden.' : 'No contexts found.'}
      disabled={disabled}
      optionsLoading={loading}
      loadingMessage={isGerman ? 'Kontexte werden geladen…' : 'Loading contexts…'}
      className={className}
    />
  )
}
