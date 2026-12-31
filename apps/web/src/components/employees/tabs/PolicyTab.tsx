/**
 * PolicyTab Component
 *
 * Shows policy details for the employee
 */

import { useQuery } from '@tanstack/react-query'
import Link from 'next/link'
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  EmptyState,
  PanelCard,
  Skeleton,
} from '@/design-system'
import styles from '../employees.module.css'
import { authFetch } from '@/lib/auth-utils'

interface PolicyTabProps {
  agent: any
}

export function PolicyTab({ agent }: PolicyTabProps) {
  // Fetch policy details if policy_id exists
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
        title="Error loading policy"
        description={(error as Error).message}
      />
    )
  }

  // No explicit policy assigned
  if (!agent.policy_id) {
    return (
      <div className="space-y-4">
        <EmptyState
          state="empty"
          icon="entity.policy"
          title="Using default policy"
          description="This agent doesn't have an explicit policy assigned. It uses the default policy which provides standard permissions."
          action={
            <Button asChild size="sm">
              <Link href="/policies">View policies</Link>
            </Button>
          }
        />
        <PanelCard
          title="Default policy permissions"
          description="The default policy provides baseline permissions for AI employees. To customize tools, data scope, or rate limits for this agent, create a new policy and assign it."
        />
      </div>
    )
  }

  // Policy not found despite policy_id
  if (!policy) {
    return (
      <Alert tone="warning" icon="status.warning">
        <AlertTitle>Policy not found</AlertTitle>
        <AlertDescription className="space-y-3">
          <p>The assigned policy could not be found. It may have been deleted.</p>
          <Button asChild variant="neutral" size="sm">
            <Link href={`/employees/${agent.id}`}>Assign new policy</Link>
          </Button>
        </AlertDescription>
      </Alert>
    )
  }

  // Show policy details
  return (
    <PanelCard
      size="lg"
      title={policy.name}
      description={policy.description || undefined}
      actions={
        <Button asChild variant="secondary" size="sm">
          <Link href={`/policies/${agent.policy_id}`}>Edit policy</Link>
        </Button>
      }
    >
      <dl className={styles.facts}>
        <div className={styles.fact}>
          <dt>Allowed tools</dt>
          <dd>
            {policy.allowed_tools?.length || 0}
            <p className={styles.quiet}>tools available to this agent</p>
          </dd>
        </div>
        <div className={styles.fact}>
          <dt>Data scope</dt>
          <dd>{policy.data_scope ? policy.data_scope : 'Not configured'}</dd>
        </div>
        <div className={styles.fact}>
          <dt>Rate limits</dt>
          <dd>{policy.rate_limits ? policy.rate_limits : 'Not configured'}</dd>
        </div>
      </dl>
      {policy.allowed_tools && policy.allowed_tools.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {policy.allowed_tools.map((tool: string, idx: number) => (
            <Badge key={idx} size="xs" tone="success">
              {tool}
            </Badge>
          ))}
        </div>
      ) : (
        <p className={styles.quiet}>No tools configured</p>
      )}
    </PanelCard>
  )
}
