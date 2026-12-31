'use client'

import Link from 'next/link'
import { LinkOpeningMark } from '@/lib/navigation/record-open'
import { renderPolicyBadgeSimple } from './PolicyBadge'
import { Avatar, Badge, Button, Card } from '@/design-system'
import { employeeInitials, employeeStatusTone } from './status'
import styles from './employees.module.css'
import { rewriteStorageUrl } from '@/lib/api-config'
import { cn } from '@/lib/utils'

/**
 * AgentCard
 *
 * Renders one real AI employee as a design-system card: avatar, name, role,
 * status, and the existing view/manage actions. Only fields that actually
 * exist on the employee record are rendered — no invented data.
 */
export interface AgentCardData {
  id: string
  name: string
  display_name?: string | null
  role: string
  role_name?: string | null
  department?: string | null
  reports_to_role_name?: string | null
  status: 'active' | 'disabled' | 'archived'
  avatar_url?: string | null
  policy_id?: string | null
  policy?: { name: string } | null
}

const STATUS_LABEL: Record<AgentCardData['status'], string> = {
  active: 'Active',
  disabled: 'Disabled',
  archived: 'Archived',
}

interface AgentCardProps {
  agent: AgentCardData
  className?: string
}

export function AgentCard({ agent, className }: AgentCardProps) {
  const displayName = agent.display_name || agent.name
  const roleLabel = agent.role_name || agent.role
  const avatarSrc = agent.avatar_url
    ? rewriteStorageUrl(agent.avatar_url) || agent.avatar_url
    : null

  return (
    <Card size="md" className={cn(styles.agentCard, className)}>
      <div className="flex items-start gap-3">
        <Avatar
          size="lg"
          src={avatarSrc ?? undefined}
          name={displayName}
          initials={employeeInitials(displayName)}
          decorative
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-base font-semibold text-sara-color-text-primary">
            {displayName}
          </p>
          <p className="truncate text-sm capitalize text-sara-color-text-secondary">{roleLabel}</p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Badge size="xs" tone={employeeStatusTone(agent.status)}>
          {STATUS_LABEL[agent.status] ?? STATUS_LABEL.disabled}
        </Badge>
        {agent.department ? (
          <Badge size="xs" icon={false}>
            {agent.department}
          </Badge>
        ) : null}
      </div>

      {agent.reports_to_role_name ? (
        <p className={styles.quiet}>Reports to {agent.reports_to_role_name}</p>
      ) : null}

      <div className={styles.quiet}>
        Policy: {renderPolicyBadgeSimple(agent.policy, agent.policy_id ?? null)}
      </div>

      <div className={styles.agentActions}>
        <Button asChild size="sm" variant="secondary">
          <Link href={`/employees/${agent.id}`}>
            View details
            <LinkOpeningMark />
          </Link>
        </Button>
        <Button asChild size="sm" variant="neutral">
          <Link href={`/employees/${agent.id}`}>
            Manage
            <LinkOpeningMark />
          </Link>
        </Button>
      </div>
    </Card>
  )
}
