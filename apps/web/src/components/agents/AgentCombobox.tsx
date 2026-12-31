'use client'

import { useState, useEffect } from 'react'

import { getAuthHeaders } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import { Combobox, SaraIcon, type ComboboxOption } from '@/design-system'
import { getCurrentTenantId } from '@/lib/api/current-tenant'

interface Agent {
  id: string
  name: string
  role: string
  status: 'active' | 'disabled' | 'archived'
}

interface AgentComboboxProps {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  disabled?: boolean
  className?: string
}

export function AgentCombobox({
  value,
  onChange,
  placeholder = 'Select an AI-Employee...',
  disabled = false,
  className,
}: AgentComboboxProps) {
  const [agents, setAgents] = useState<Agent[]>([])
  const [loading, setLoading] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')

  // Fetch agents when component mounts
  useEffect(() => {
    const fetchAgents = async () => {
      setLoading(true)
      try {
        const baseUrl = getApiBaseUrl()

        const tenantId = await getCurrentTenantId()
        if (!tenantId) {
          throw new Error('No current tenant found')
        }

        // Fetch agents
        const agentsResponse = await fetch(`${baseUrl}/api/agents?tenant_id=${tenantId}`, {
          headers: await getAuthHeaders(),
        })

        if (!agentsResponse.ok) {
          throw new Error('Failed to fetch agents')
        }

        const agentsData = await agentsResponse.json()
        // Filter to only active agents
        const activeAgents = (agentsData.agents || agentsData || []).filter(
          (agent: Agent) => agent.status === 'active'
        )
        setAgents(activeAgents)
      } catch (err) {
        console.error('Error fetching agents:', err)
      } finally {
        setLoading(false)
      }
    }

    fetchAgents()
  }, [])

  // Convert agents to combobox options
  const options: ComboboxOption[] = agents
    .filter((agent) => {
      if (!searchQuery) return true
      const search = searchQuery.toLowerCase()
      return agent.name.toLowerCase().includes(search) || agent.role.toLowerCase().includes(search)
    })
    .map((agent) => ({
      value: agent.id,
      label: agent.name,
      description: agent.role,
      leading: <SaraIcon name="entity.employee" size="sm" decorative />,
    }))

  return (
    <Combobox
      label={placeholder}
      options={options}
      showSelectedDescription
      value={value || null}
      onValueChange={(next) => onChange(next ?? '')}
      placeholder={placeholder}
      searchLabel="Search AI-Employees..."
      searchPlaceholder="Search AI-Employees..."
      emptyMessage="No AI-Employees found"
      disabled={disabled}
      optionsLoading={loading}
      loadingMessage={'Loading AI-Employees...'}
      className={className}
    />
  )
}
