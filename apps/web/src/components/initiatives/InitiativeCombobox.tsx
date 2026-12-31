'use client'

import { useEffect, useState } from 'react'
import { useLocale } from 'next-intl'

import { getAuthHeaders } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import { Combobox, SaraIcon, type ComboboxOption } from '@/design-system'
import { contactDisplayLabel } from '@/components/contacts/contactDisplayLabels'

interface Initiative {
  id: string
  hat_id: string
  name: string
  status?: string
}

interface Hat {
  id: string
  name: string
}

interface InitiativeComboboxProps {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  disabled?: boolean
  className?: string
}

export function InitiativeCombobox({
  value,
  onChange,
  placeholder,
  disabled = false,
  className,
}: InitiativeComboboxProps) {
  const locale = useLocale()
  const isGerman = locale.toLowerCase().startsWith('de')
  const [initiatives, setInitiatives] = useState<Initiative[]>([])
  const [hatsById, setHatsById] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    const fetchData = async () => {
      setLoading(true)
      try {
        const baseUrl = getApiBaseUrl()
        const authHeaders = await getAuthHeaders()

        const [hatsResponse, initiativesResponse] = await Promise.all([
          fetch(`${baseUrl}/api/hats`, { headers: authHeaders }),
          fetch(`${baseUrl}/api/initiatives?limit=200`, { headers: authHeaders }),
        ])

        if (!hatsResponse.ok) {
          throw new Error('Failed to fetch hats')
        }
        if (!initiativesResponse.ok) {
          throw new Error('Failed to fetch initiatives')
        }

        const hatsData = await hatsResponse.json()
        const initiativesData = await initiativesResponse.json()
        const hats = Array.isArray(hatsData) ? hatsData : []
        const initiativesList = Array.isArray(initiativesData) ? initiativesData : []

        const mappedHats: Record<string, string> = {}
        for (const hat of hats as Hat[]) {
          if (hat?.id) {
            mappedHats[hat.id] = hat.name
          }
        }

        setHatsById(mappedHats)
        setInitiatives(
          initiativesList.filter((item: Initiative) => item && item.status !== 'archived')
        )
      } catch (error) {
        console.error('Error fetching initiatives:', error)
      } finally {
        setLoading(false)
      }
    }

    fetchData()
  }, [])

  const options: ComboboxOption[] = initiatives.map((initiative) => {
    const hatName = hatsById[initiative.hat_id]
    const status = initiative.status ? ` · ${contactDisplayLabel(initiative.status, isGerman)}` : ''
    const hatSuffix = hatName ? ` (${hatName})` : ''
    return {
      value: initiative.id,
      label: `${initiative.name}${hatSuffix}${status}`,
      leading: <SaraIcon name="entity.goal" size="sm" decorative />,
    }
  })

  return (
    <Combobox
      label={placeholder ?? (isGerman ? 'Initiative auswählen…' : 'Select an initiative…')}
      options={options}
      value={value || null}
      onValueChange={(next) => onChange(next ?? '')}
      placeholder={placeholder ?? (isGerman ? 'Initiative auswählen…' : 'Select an initiative…')}
      searchLabel={isGerman ? 'Initiativen suchen…' : 'Search initiatives…'}
      searchPlaceholder={isGerman ? 'Initiativen suchen…' : 'Search initiatives…'}
      emptyMessage={isGerman ? 'Keine Initiativen gefunden.' : 'No initiatives found.'}
      disabled={disabled}
      optionsLoading={loading}
      loadingMessage={isGerman ? 'Initiativen werden geladen…' : 'Loading initiatives…'}
      className={className}
    />
  )
}
