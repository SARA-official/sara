/**
 * WorkItemList Component
 *
 * Displays a list of work items for an AI agent
 * Shows status badges and action buttons
 */

'use client'

import { useState, useEffect } from 'react'
import { getWorkItems, WorkItem, WorkItemStatus } from '@/lib/api/work-items'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Badge,
  Card,
  Skeleton,
  StateNotice,
  type IconName,
} from '@/design-system'
import styles from './employees.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface WorkItemListProps {
  agentId: string
}

const statusConfig: Record<
  WorkItemStatus,
  { label: string; tone: 'neutral' | 'info' | 'danger' | 'success'; icon?: IconName }
> = {
  open: { label: 'Open', tone: 'neutral', icon: 'status.notStarted' },
  in_progress: { label: 'In Progress', tone: 'info', icon: 'status.running' },
  blocked: { label: 'Blocked', tone: 'danger', icon: 'status.blocked' },
  done: { label: 'Done', tone: 'success' },
}

export function WorkItemList({ agentId }: WorkItemListProps) {
  const [workItems, setWorkItems] = useState<WorkItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [expandedItems, setExpandedItems] = useState<Set<string>>(new Set())

  const fetchWorkItems = async () => {
    setLoading(true)
    setError(null)

    try {
      const items = await getWorkItems({ agent_id: agentId })
      setWorkItems(items)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch work items')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchWorkItems()
  }, [agentId])

  if (loading) {
    return (
      <div className="space-y-3" aria-busy="true">
        {[0, 1, 2].map((row) => (
          <Card key={row} size="md" className="space-y-3">
            <Skeleton size="md" className="w-1/3" />
            <Skeleton size="xs" className="w-1/4" />
          </Card>
        ))}
      </div>
    )
  }

  if (error) {
    return (
      <Card size="md">
        <StateNotice
          kind="error"
          message={error}
          action={{ label: 'Retry', onAction: () => void fetchWorkItems() }}
        />
      </Card>
    )
  }

  if (workItems.length === 0) {
    return (
      <Card size="md">
        <StateNotice kind="empty" message="No active work items for this agent" />
      </Card>
    )
  }

  return (
    <div className="space-y-3">
      <h3 className="text-base font-semibold">Work Items ({workItems.length})</h3>
      <Accordion
        type="multiple"
        variant="card"
        value={[...expandedItems]}
        onValueChange={(ids) => setExpandedItems(new Set(ids))}
      >
        {workItems.map((item) => {
          const config = statusConfig[item.status]

          return (
            <AccordionItem key={item.id} value={item.id}>
              <AccordionTrigger
                description={`Created ${new Date(item.created_at).toLocaleDateString()}`}
                aside={
                  <span className="flex flex-wrap items-center justify-end gap-2">
                    <Badge size="xs" tone={config.tone} icon={config.icon}>
                      {config.label}
                    </Badge>
                    <span className={styles.quiet}>
                      {expandedItems.has(item.id) ? 'Show Less' : 'Show Details'}
                    </span>
                  </span>
                }
              >
                Work Item {item.id.slice(0, 8)}
              </AccordionTrigger>
              <AccordionContent>
                <dl className={styles.facts}>
                  <div className={styles.fact}>
                    <dt>Project ID</dt>
                    <dd>{item.project_id}</dd>
                  </div>
                  {item.required_skills.length > 0 && (
                    <div className={styles.fact}>
                      <dt>Required skills</dt>
                      <dd className="flex flex-wrap justify-end gap-1">
                        {item.required_skills.map((skill) => (
                          <Badge key={skill} size="xs" icon={false}>
                            {skill}
                          </Badge>
                        ))}
                      </dd>
                    </div>
                  )}
                  {item.required_tools.length > 0 && (
                    <div className={styles.fact}>
                      <dt>Required tools</dt>
                      <dd className="flex flex-wrap justify-end gap-1">
                        {item.required_tools.map((tool) => (
                          <Badge key={tool} size="xs" icon={false}>
                            {tool}
                          </Badge>
                        ))}
                      </dd>
                    </div>
                  )}
                  {item.started_at && (
                    <div className={styles.fact}>
                      <dt>Started at</dt>
                      <dd>{formatDisplayStamp(null, item.started_at, undefined, { style: STAMP.full })}</dd>
                    </div>
                  )}
                  {item.completed_at && (
                    <div className={styles.fact}>
                      <dt>Completed at</dt>
                      <dd>{formatDisplayStamp(null, item.completed_at, undefined, { style: STAMP.full })}</dd>
                    </div>
                  )}
                </dl>
              </AccordionContent>
            </AccordionItem>
          )
        })}
      </Accordion>
    </div>
  )
}
