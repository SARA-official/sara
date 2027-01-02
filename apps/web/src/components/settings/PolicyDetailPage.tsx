'use client'

import { useQuery } from '@tanstack/react-query'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Badge, Button, CodeBlock, EmptyState, Skeleton, StatTile } from '@/design-system'
import { InlineRow, SettingsGroup } from './shared/SettingsControls'
import { getToolByName } from '@/lib/tools-registry'
import { authFetch } from '@/lib/auth-utils'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import styles from './Policies.module.css'
import { policyRiskTone } from './PolicyToolPicker'
import { isWorkspaceAdminTenant } from './settings-route-policy'
import { SettingsNotice, SettingsPageFrame } from './shared/SettingsPageFrame'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const POLICY_NOT_FOUND = 'Policy not found'

interface PolicyDetailPageProps {
  policyId: string
}

export function PolicyDetailPage({ policyId }: PolicyDetailPageProps) {
  const tErrors = useTranslations('errors')
  const tCommon = useTranslations('common')
  const { data: currentTenant, isLoading: isLoadingAccess } = useQuery({
    queryKey: ['current-tenant', 'policy-detail'],
    queryFn: getCurrentTenant,
  })
  const canManage = isWorkspaceAdminTenant(currentTenant ?? null)
  // Fetch policy details
  const {
    data: policy,
    isLoading,
    isFetching,
    error,
    refetch,
  } = useQuery({
    queryKey: ['policy', policyId],
    queryFn: async () => {
      const res = await authFetch(`/api/policies/${encodeURIComponent(policyId)}`)
      if (!res.ok) {
        if (res.status === 404) {
          throw new Error(POLICY_NOT_FOUND)
        }
        throw new Error('Failed to fetch policy')
      }
      return res.json()
    },
  })

  // Fetch agents using this policy for usage count
  const { data: agents } = useQuery({
    queryKey: ['agents', 'by-policy', policyId],
    queryFn: async () => {
      const res = await authFetch('/api/agents')
      if (!res.ok) throw new Error('Failed to fetch agents')
      const allAgents = await res.json()
      return allAgents.filter((agent: any) => agent.policy_id === policyId)
    },
  })

  const back = (
    <Button
      asChild
      variant="ghost"
      size="sm"
      iconOnly
      icon="navigation.back"
      aria-label="Back to Policies"
    >
      <Link href="/policies" />
    </Button>
  )

  // A retry after a failed load shows the skeleton again.
  if (isLoading || isLoadingAccess || (isFetching && !policy)) {
    return (
      <SettingsPageFrame title="Policy" back={back}>
        <div role="status" aria-label="Loading policy details" className={styles.form}>
          <Skeleton size="lg" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </div>
      </SettingsPageFrame>
    )
  }

  if (error && (error as Error).message !== POLICY_NOT_FOUND) {
    return (
      <SettingsPageFrame title="Policy" back={back}>
        <SettingsNotice
          kind="error"
          message={tErrors('POLICY_LOAD_FAILED')}
          retryLabel={tCommon('routeState.retry')}
          onRetry={() => void refetch()}
        />
      </SettingsPageFrame>
    )
  }

  if (error || !policy) {
    return (
      <SettingsPageFrame title="Policy" back={back}>
        <EmptyState
          state="empty"
          icon="entity.policy"
          title={tErrors('POLICY_NOT_FOUND')}
          description={tErrors('HTTP_404')}
          action={
            <Button asChild variant="neutral">
              <Link href="/policies">Back to Policies</Link>
            </Button>
          }
        />
      </SettingsPageFrame>
    )
  }

  const usageCount = agents?.length || 0

  // Get tool details for each allowed tool
  const allowedTools = policy.allowed_tools || []
  const toolDetails = allowedTools
    .map((toolName: string) => getToolByName(toolName))
    .filter(Boolean)

  // Group tools by category
  const toolsByCategory = toolDetails.reduce((acc: Record<string, any[]>, tool: any) => {
    if (!acc[tool.category]) {
      acc[tool.category] = []
    }
    acc[tool.category].push(tool)
    return acc
  }, {})

  const categoryOrder = ['data', 'integration', 'communication', 'analysis']

  // Format dates
  const formatDate = (dateString: string) => {
    return formatDisplayStamp(null, dateString, undefined, { style: STAMP.full })
  }

  const configuration = [
    { title: 'Data Scope', value: policy.data_scope },
    { title: 'Rate Limits', value: policy.rate_limits },
    { title: 'Approval Rules', value: policy.approval_rules },
  ]

  return (
    <SettingsPageFrame
      back={back}
      title={policy.name}
      description={policy.description || 'No description provided'}
      actions={
        canManage ? (
          <>
            <Button variant="neutral" size="sm" leadingIcon="action.copy">
              Duplicate Policy
            </Button>
            <Button size="sm" leadingIcon="action.edit">
              Edit Policy
            </Button>
          </>
        ) : (
          <Badge icon="action.lock">Read-only access</Badge>
        )
      }
    >
      <div className={styles.tiles}>
        <StatTile
          icon="navigation.contacts"
          label="Used by"
          value={`${usageCount} employee${usageCount !== 1 ? 's' : ''}`}
        />
        <StatTile
          icon="status.pending"
          label="Last updated"
          value={formatDate(policy.updated_at)}
        />
      </div>

      <SettingsGroup
        padded
        title="Allowed Tools"
        headerAction={
          <Badge size="xs" icon={false}>
            {allowedTools.length} tools
          </Badge>
        }
      >
        {allowedTools.length === 0 ? (
          <p className={styles.quiet}>No tools configured for this policy.</p>
        ) : (
          categoryOrder.map((category) => {
            const categoryTools = toolsByCategory[category]
            if (!categoryTools || categoryTools.length === 0) return null

            const categoryLabel =
              {
                data: 'Data Access',
                integration: 'Web & External',
                communication: 'Communication',
                analysis: 'Analysis & Reporting',
              }[category] || category

            return (
              <section key={category} className={styles.toolGroup}>
                <h3 className={styles.toolCategory}>{categoryLabel}</h3>
                <div className={styles.toolList}>
                  {categoryTools.map((tool: any) => (
                    <div key={tool.name} className={styles.toolOption}>
                      <div className={styles.toolText}>
                        <span className={styles.toolHead}>
                          <span className={styles.toolsLegend}>{tool.label}</span>
                          <Badge size="xs" tone={policyRiskTone(tool.risk_level)}>
                            {tool.risk_level}
                          </Badge>
                        </span>
                        <span className={styles.quiet}>{tool.description}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )
          })
        )}
      </SettingsGroup>

      <div className={styles.config}>
        {configuration.map(({ title, value }) => (
          <SettingsGroup padded key={title} title={title}>
            {value && Object.keys(value).length > 0 ? (
              <CodeBlock label={title}>{JSON.stringify(value, null, 2)}</CodeBlock>
            ) : (
              <p className={styles.quiet}>Not configured</p>
            )}
          </SettingsGroup>
        ))}

        <SettingsGroup padded title="Metadata">
          <dl className={styles.facts}>
            <div className={styles.fact}>
              <dt>Policy ID:</dt>
              <dd>
                <code>{policy.id}</code>
              </dd>
            </div>
            <div className={styles.fact}>
              <dt>Created:</dt>
              <dd>{formatDate(policy.created_at)}</dd>
            </div>
            <div className={styles.fact}>
              <dt>Updated:</dt>
              <dd>{formatDate(policy.updated_at)}</dd>
            </div>
          </dl>
        </SettingsGroup>
      </div>

      {usageCount > 0 ? (
        <SettingsGroup title="Assign to More Employees">
          <InlineRow
            label={`This policy is currently assigned to ${usageCount} employee${usageCount !== 1 ? 's' : ''}`}
            wide={false}
          >
            <Button asChild variant="neutral" size="sm">
              <Link href="/employees">Manage Employees</Link>
            </Button>
          </InlineRow>
        </SettingsGroup>
      ) : null}
    </SettingsPageFrame>
  )
}
