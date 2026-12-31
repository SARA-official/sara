'use client'

import { useDeferredValue, useState } from 'react'
import Link from 'next/link'
import { LinkOpeningMark } from '@/lib/navigation/record-open'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  SearchField,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StatTile,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/design-system'
import { listAdminTenants, retryTenantBootstrap, type TenantStatus } from '@/lib/api/admin-tenants'

import { AdminPage } from '../AdminPage'
import styles from '../admin.module.css'

const STATUS_LABELS: Record<string, string> = {
  provisioning: 'Provisioning',
  active: 'Active',
  suspended: 'Suspended',
  cancelled: 'Cancelled',
}

export function TenantRegistry() {
  const queryClient = useQueryClient()
  const [search, setSearch] = useState('')
  const deferredSearch = useDeferredValue(search)
  const [status, setStatus] = useState<TenantStatus | ''>('')
  const [retrying, setRetrying] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const query = useQuery({
    queryKey: ['admin-tenants', deferredSearch, status],
    queryFn: ({ signal }) => listAdminTenants({ search: deferredSearch, status, signal }),
    staleTime: 15_000,
    retry: false,
  })

  const retry = async (operationId: string) => {
    const reason = window.prompt('Audit reason for retrying this bootstrap:')?.trim()
    if (!reason) return
    setRetrying(operationId)
    setError(null)
    try {
      await retryTenantBootstrap(operationId, reason)
      await queryClient.invalidateQueries({ queryKey: ['admin-tenants'] })
    } catch (retryError) {
      setError(retryError instanceof Error ? retryError.message : 'Bootstrap retry failed.')
    } finally {
      setRetrying(null)
    }
  }

  const totals = query.data?.totals
  return (
    <AdminPage
      eyebrow="Platform registry"
      title="Tenants"
      description="Create and inspect SARA workspaces without exposing tenant content."
      actions={
        <Button asChild size="sm" leadingIcon="action.create">
          <Link href="/admin/tenants/new">Create tenant</Link>
        </Button>
      }
    >
      <section className={styles.tiles} aria-label="Tenant summary">
        {(
          [
            ['Total tenants', totals?.all],
            ['Active', totals?.active],
            ['Suspended', totals?.suspended],
            ['Bootstrap issues', totals?.bootstrap_issues],
          ] as const
        ).map(([label, value]) => (
          <StatTile
            key={label}
            label={label}
            value={query.isPending ? <Skeleton size="sm" /> : (value ?? 0)}
          />
        ))}
      </section>

      <div className={styles.stack}>
        <div className={styles.filters}>
          <SearchField
            value={search}
            onChange={setSearch}
            aria-label="Search tenants by name"
            placeholder="Search tenants by name"
            clearLabel="Clear search"
          />
          <Select
            value={status || 'all'}
            onValueChange={(value) => setStatus(value === 'all' ? '' : (value as TenantStatus))}
          >
            <SelectTrigger size="sm" fill aria-label="Status">
              <SelectValue placeholder="All statuses" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All statuses</SelectItem>
              <SelectItem value="provisioning">Provisioning</SelectItem>
              <SelectItem value="active">Active</SelectItem>
              <SelectItem value="suspended">Suspended</SelectItem>
              <SelectItem value="cancelled">Cancelled</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {error ? <Alert tone="danger" icon="status.error" description={error} /> : null}
        {query.isPending ? (
          <div className={styles.stackTight} role="status" aria-label="Loading tenants">
            {[0, 1, 2, 3, 4, 5, 6, 7].map((row) => (
              <Skeleton key={row} size="lg" />
            ))}
          </div>
        ) : query.error ? (
          <Alert
            tone="danger"
            icon="status.error"
            description={
              query.error instanceof Error ? query.error.message : 'Tenants could not be loaded.'
            }
          />
        ) : query.data?.items.length === 0 ? (
          <EmptyState
            state="empty"
            icon="entity.company"
            title="No tenants found"
            description="Create the first workspace and assign its initial owner."
          />
        ) : (
          <Card flush>
            <Table density="compact" className={styles.tableNoWrap}>
              <TableHeader>
                <TableRow>
                  <TableHead>Tenant</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Owner</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead>Bootstrap</TableHead>
                  <TableHead numeric>Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data?.items.map((tenant) => (
                  <TableRow key={tenant.id}>
                    <TableCell>
                      <div className={styles.record}>
                        <Link href={`/admin/tenants/${tenant.id}`} className={styles.recordLink}>
                          {tenant.name}
                          <LinkOpeningMark />
                        </Link>
                        <code className={styles.recordId}>{tenant.id.slice(0, 8)}</code>
                      </div>
                    </TableCell>
                    <TableCell>
                      <Badge
                        size="xs"
                        tone={
                          tenant.status === 'active'
                            ? 'success'
                            : tenant.status === 'suspended'
                              ? 'warning'
                              : 'neutral'
                        }
                      >
                        {STATUS_LABELS[tenant.status]}
                      </Badge>
                    </TableCell>
                    <TableCell>{tenant.owner_email ?? '—'}</TableCell>
                    <TableCell>{new Date(tenant.created_at).toLocaleDateString()}</TableCell>
                    <TableCell>
                      {tenant.bootstrap_status === 'failed' ? (
                        <Badge size="xs" tone="warning">
                          {tenant.bootstrap_status}
                        </Badge>
                      ) : (
                        tenant.bootstrap_status
                      )}
                    </TableCell>
                    <TableCell>
                      <div className={styles.actionsEnd}>
                        {tenant.bootstrap_status === 'failed' && tenant.bootstrap_operation_id ? (
                          <Button
                            variant="secondary"
                            size="xs"
                            leadingIcon="action.retry"
                            loading={retrying === tenant.bootstrap_operation_id}
                            onClick={() => void retry(tenant.bootstrap_operation_id!)}
                          >
                            Retry
                          </Button>
                        ) : null}
                        <Button asChild variant="neutral" size="xs">
                          <Link href={`/admin/tenants/${tenant.id}`}>
                            Open
                            <LinkOpeningMark />
                          </Link>
                        </Button>
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => void navigator.clipboard.writeText(tenant.id)}
                        >
                          Copy ID
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        )}
      </div>
    </AdminPage>
  )
}
