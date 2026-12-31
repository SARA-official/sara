/**
 * OverviewTab Component
 *
 * Shows read-only employee information
 */

import Link from 'next/link'
import { useFormatter } from 'next-intl'
import { Badge, PanelCard } from '@/design-system'
import { employeeStatusTone } from '../status'
import styles from '../employees.module.css'

interface OverviewTabProps {
  agent: any
}

export function OverviewTab({ agent }: OverviewTabProps) {
  const format = useFormatter()
  // Locale and time zone of the app, so the server and the browser write the same text.
  const formatTimestamp = (value: string) =>
    format.dateTime(new Date(value), { dateStyle: 'medium', timeStyle: 'medium' })
  const roleDescriptions: Record<string, string> = {
    executive: 'Reviews and approves decisions',
    planner: 'Creates plans and strategies',
    communicator: 'Writes reports and communicates',
    project: 'Manages projects and tasks',
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-4 md:grid-cols-2">
        <PanelCard size="lg" title="Basic information">
          <dl className={styles.facts}>
            <div className={styles.fact}>
              <dt>Name</dt>
              <dd>{agent.name}</dd>
            </div>
            <div className={styles.fact}>
              <dt>Role</dt>
              <dd>
                <span className="capitalize">{agent.role}</span>
                <p className={styles.quiet}>
                  {roleDescriptions[agent.role] || 'No description available'}
                </p>
              </dd>
            </div>
            <div className={styles.fact}>
              <dt>Status</dt>
              <dd>
                <Badge size="xs" tone={employeeStatusTone(agent.status)}>
                  {agent.status}
                </Badge>
              </dd>
            </div>
          </dl>
        </PanelCard>

        <PanelCard size="lg" title="Policy">
          <dl className={styles.facts}>
            <div className={styles.fact}>
              <dt>Assigned policy</dt>
              <dd>
                {agent.policy_id && agent.policy ? (
                  <Link
                    href={`/policies/${agent.policy_id}`}
                    className="text-sara-color-text-link hover:underline"
                  >
                    {agent.policy.name}
                  </Link>
                ) : (
                  'Default Policy (implicit)'
                )}
              </dd>
            </div>
          </dl>
          <p className={styles.quiet}>
            {agent.policy_id && agent.policy
              ? 'This agent is governed by an explicit policy that controls tools, data scope, and rate limits.'
              : 'This agent uses the default policy. Assign a specific policy to customize permissions.'}
          </p>
        </PanelCard>
      </div>

      <PanelCard size="lg" title="Metadata">
        <dl className={styles.facts}>
          <div className={styles.fact}>
            <dt>Agent ID</dt>
            <dd>
              <code>{agent.id}</code>
            </dd>
          </div>
          {agent.created_at && (
            <div className={styles.fact}>
              <dt>Created</dt>
              <dd>{formatTimestamp(agent.created_at)}</dd>
            </div>
          )}
          {agent.updated_at && (
            <div className={styles.fact}>
              <dt>Last updated</dt>
              <dd>{formatTimestamp(agent.updated_at)}</dd>
            </div>
          )}
        </dl>
      </PanelCard>
    </div>
  )
}
