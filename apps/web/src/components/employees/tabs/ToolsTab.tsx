/**
 * ToolsTab Component
 *
 * Shows effective tools available to the employee based on their policy
 */

import { useQuery } from '@tanstack/react-query'
import {
  Alert,
  AlertDescription,
  Badge,
  Card,
  EmptyState,
  PanelCard,
  SaraIcon,
  Skeleton,
} from '@/design-system'
import { authFetch } from '@/lib/auth-utils'
import styles from '../employees.module.css'

interface ToolsTabProps {
  agent: any
}

export function ToolsTab({ agent }: ToolsTabProps) {
  // Fetch policy to get allowed tools
  const {
    data: policy,
    isLoading,
    error,
  } = useQuery({
    queryKey: ['policy', agent.policy_id],
    queryFn: async () => {
      if (!agent.policy_id) return null
      const res = await authFetch(`/api/policies/${agent.policy_id}`)
      if (!res.ok) throw new Error('Failed to fetch policy')
      return res.json()
    },
    enabled: !!agent.policy_id,
  })

  if (isLoading) {
    return (
      <Card size="lg" className="space-y-4" aria-busy="true">
        <Skeleton size="md" className="w-1/3" />
        <Skeleton size="xs" className="w-2/3" />
        <Skeleton size="lg" />
        <Skeleton size="lg" />
      </Card>
    )
  }

  if (error) {
    return (
      <Alert
        tone="danger"
        icon="status.error"
        title="Error loading tools"
        description={(error as Error).message}
      />
    )
  }

  const tools = policy?.allowed_tools || []

  if (tools.length === 0) {
    return (
      <EmptyState
        state="empty"
        icon="entity.tool"
        title="No tools assigned"
        description={
          agent.policy_id
            ? "This agent's policy doesn't specify any allowed tools. Update the policy to grant tool access."
            : 'This agent uses the default policy. Create a policy and assign it to customize tool permissions.'
        }
      />
    )
  }

  return (
    <div className="space-y-4">
      <PanelCard
        size="lg"
        title="Effective tools"
        description="Tools this agent can use based on assigned policy"
        aside={`${tools.length} available tools`}
      >
        {tools.map((tool: string, idx: number) => (
          <div key={idx} className={styles.toolRow}>
            <SaraIcon
              name="entity.tool"
              size="md"
              decorative
              className="mt-0.5 shrink-0 text-sara-color-text-secondary"
            />
            <div className="min-w-0 flex-1">
              <p className="break-words text-sm font-medium">{tool}</p>
              <p className={styles.quiet}>{getToolDescription(tool)}</p>
            </div>
            <Badge size="xs" tone={RISK_TONE[getToolRiskLevel(tool)]}>
              {getToolRiskLevel(tool)} risk
            </Badge>
          </div>
        ))}
      </PanelCard>

      <Alert tone="neutral">
        <AlertDescription>
          <strong>Note:</strong> Tool availability is controlled by the assigned policy. To modify
          these permissions, edit the policy or assign a different one.
        </AlertDescription>
      </Alert>
    </div>
  )
}

const RISK_TONE = { high: 'danger', medium: 'warning', low: 'success' } as const

// Helper functions for tool metadata
function getToolDescription(tool: string): string {
  const descriptions: Record<string, string> = {
    web_search: 'Search the web for current information',
    web_fetch: 'Fetch and read web pages',
    file_read: 'Read files from the file system',
    file_write: 'Write files to the file system',
    database_query: 'Execute database queries',
    api_call: 'Make HTTP API requests',
    code_execute: 'Execute code in a sandboxed environment',
    email_send: 'Send emails',
  }

  return descriptions[tool] || 'No description available'
}

function getToolRiskLevel(tool: string): 'low' | 'medium' | 'high' {
  const highRiskTools = ['file_write', 'database_query', 'code_execute', 'email_send']
  const mediumRiskTools = ['api_call', 'web_fetch']

  if (highRiskTools.includes(tool)) return 'high'
  if (mediumRiskTools.includes(tool)) return 'medium'
  return 'low'
}
