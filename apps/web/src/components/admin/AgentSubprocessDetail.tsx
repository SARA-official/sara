'use client'

import { useQuery } from '@tanstack/react-query'
import { ReviewCenterState } from '@/components/review-center/ReviewCenterState'
import { Badge, PanelCard } from '@/design-system'
import {
  getAgentRuntimeSubprocessDetail,
  type AgentSubprocessDetail as AgentSubprocessDetailResponse,
  type AgentSubprocessTreeNode,
} from '@/lib/api/agent-runtime'

import { AdminPage } from './AdminPage'
import styles from './admin.module.css'

function requestStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('status' in error)) return null
  const status = error.status
  return typeof status === 'number' ? status : null
}

function formatLabel(value: string): string {
  return value.replace(/_/g, ' ')
}

function displayValue(value: string | null): string {
  return value ?? 'Not recorded'
}

function reportingLineEntryLabel(
  entry: AgentSubprocessDetailResponse['reportingLine'][number]
): string {
  switch (entry.kind) {
    case 'subprocess':
      return `Subprocess: ${entry.ref}`
    case 'employee':
      return `Employee: ${entry.employeeId}`
    case 'response_owner':
      return `Response owner: ${entry.employeeId}`
  }
}

function SubprocessTreeNode({ node }: { node: AgentSubprocessTreeNode }) {
  return (
    <li className={styles.stackTight}>
      <PanelCard
        tone="inset"
        as="h3"
        title={<code className={styles.mono}>{node.subprocessRef}</code>}
        actions={
          <Badge size="xs" icon={false}>
            {formatLabel(node.state)}
          </Badge>
        }
      >
        <dl className={styles.stackedFacts} data-columns="3">
          <div>
            <dt>Work</dt>
            <dd className={styles.mono}>{node.workRef}</dd>
          </div>
          <div>
            <dt>Result</dt>
            <dd className={styles.mono}>{displayValue(node.resultRef)}</dd>
          </div>
          <div>
            <dt>Delivery</dt>
            <dd>{formatLabel(node.deliveryState)}</dd>
          </div>
        </dl>
        {node.deliveryBlockedReasonCode ? (
          <p className={styles.warningText}>Delivery blocker: {node.deliveryBlockedReasonCode}</p>
        ) : null}
      </PanelCard>
      {node.children.length > 0 ? (
        <ul
          className={`${styles.list} ${styles.nested}`}
          aria-label={`Children of ${node.subprocessRef}`}
        >
          {node.children.map((child) => (
            <SubprocessTreeNode key={child.subprocessRef} node={child} />
          ))}
        </ul>
      ) : null}
    </li>
  )
}

export function AgentSubprocessDetail({ subprocessId }: { subprocessId: string }) {
  const query = useQuery({
    queryKey: ['admin-agent-subprocess-detail', subprocessId],
    queryFn: ({ signal }) => getAgentRuntimeSubprocessDetail(subprocessId, signal),
    enabled: subprocessId.trim().length > 0,
    staleTime: 5_000,
    retry: false,
  })

  if (query.isPending) {
    return (
      <main className={styles.page} data-width="detail">
        <ReviewCenterState
          title="Loading subprocess detail"
          description="Reading the authenticated, tenant-scoped coordination record."
          busy
        />
      </main>
    )
  }

  if (query.error || !query.data) {
    const status = requestStatus(query.error)
    const state =
      status === 403
        ? {
            title: 'Subprocess detail unavailable',
            description: 'The authenticated account is not authorized to inspect this record.',
            tone: 'warning' as const,
          }
        : status === 404
          ? {
              title: 'Subprocess not found',
              description: 'This subprocess is not visible in the active workspace.',
              tone: 'warning' as const,
            }
          : {
              title: 'Subprocess detail unavailable',
              description:
                query.error instanceof Error
                  ? query.error.message
                  : 'The coordination record could not be loaded.',
              tone: 'danger' as const,
            }

    return (
      <main className={styles.page} data-width="detail">
        <ReviewCenterState
          {...state}
          onRetry={() => void query.refetch()}
          backHref="/admin/runtime"
        />
      </main>
    )
  }

  const detail = query.data
  const subprocess = detail.subprocess

  return (
    <AdminPage
      width="detail"
      back={{ href: '/admin/runtime', label: 'Platform Runtime' }}
      eyebrow="Coordination read model"
      title="Subprocess detail"
      description="Read-only operational metadata for the authenticated active workspace. Tenant scope and platform-admin authorization are resolved by Core."
      actions={<Badge icon={false}>{formatLabel(subprocess.state)}</Badge>}
    >
      <div className={styles.columns}>
        <PanelCard
          size="lg"
          title="Identity and ownership"
          description="Server-projected references from the tenant-scoped read model."
        >
          <dl className={styles.stackedFacts}>
            <div>
              <dt>Subprocess</dt>
              <dd className={styles.mono}>{subprocess.subprocessRef}</dd>
            </div>
            <div>
              <dt>Tenant</dt>
              <dd className={styles.mono}>{detail.tenantId}</dd>
            </div>
            <div>
              <dt>Owner</dt>
              <dd className={styles.mono}>{subprocess.ownerEmployeeId}</dd>
            </div>
            <div>
              <dt>Work</dt>
              <dd className={styles.mono}>{subprocess.workRef}</dd>
            </div>
            <div>
              <dt>Requester</dt>
              <dd className={styles.mono}>{detail.requesterEmployeeId}</dd>
            </div>
            <div>
              <dt>Response owner</dt>
              <dd className={styles.mono}>{detail.responseOwnerEmployeeId}</dd>
            </div>
          </dl>
          <div className={styles.stackTight} role="group" aria-labelledby="reporting-line-heading">
            <h3 id="reporting-line-heading" className={styles.subheading}>
              Reporting line
            </h3>
            {detail.reportingLine.length > 0 ? (
              <ol aria-labelledby="reporting-line-heading" className={styles.list}>
                {detail.reportingLine.map((entry, index) => (
                  <li key={`${entry.kind}-${index}`} className={styles.mono}>
                    {reportingLineEntryLabel(entry)}
                  </li>
                ))}
              </ol>
            ) : (
              <p role="status" className={styles.meta}>
                No reporting line recorded.
              </p>
            )}
          </div>
        </PanelCard>

        <PanelCard
          size="lg"
          title="Persisted status and result"
          description="Current execution and delivery facts returned by Core."
        >
          <dl className={styles.stackedFacts}>
            <div>
              <dt>Execution</dt>
              <dd>{formatLabel(subprocess.state)}</dd>
            </div>
            <div>
              <dt>Delivery</dt>
              <dd>{formatLabel(subprocess.deliveryState)}</dd>
            </div>
            <div className={styles.factWide}>
              <dt>Result reference</dt>
              <dd className={styles.mono}>{displayValue(subprocess.resultRef)}</dd>
            </div>
            <div className={styles.factWide}>
              <dt>Delivery blocker</dt>
              <dd className={styles.mono}>{displayValue(subprocess.deliveryBlockedReasonCode)}</dd>
            </div>
          </dl>
        </PanelCard>
      </div>

      <PanelCard
        size="lg"
        title="Subprocess chain"
        description="Bounded child references returned by the read model."
      >
        <ul className={styles.list} aria-label="Subprocess chain">
          <SubprocessTreeNode node={subprocess} />
        </ul>
      </PanelCard>
    </AdminPage>
  )
}
