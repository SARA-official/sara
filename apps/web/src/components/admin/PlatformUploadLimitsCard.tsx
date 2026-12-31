'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  Alert,
  Button,
  PanelCard,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/design-system'
import {
  getPlatformChatUploadLimits,
  type ChatUploadLimitField,
  type EffectiveChatUploadLimits,
} from '@/components/settings/upload-limits/api'

import styles from './admin.module.css'

interface PlatformUploadLimitsCardProps {
  initialPolicy?: EffectiveChatUploadLimits | null
  loadPolicy?: () => Promise<EffectiveChatUploadLimits>
}

const rows: Array<{ field: ChatUploadLimitField; label: string; bytes: boolean }> = [
  { field: 'maxFilesPerMessage', label: 'Files per message', bytes: false },
  { field: 'maxFileBytes', label: 'Maximum file size', bytes: true },
  { field: 'maxAggregateBytes', label: 'Aggregate message size', bytes: true },
]

function formatValue(value: number, bytes: boolean): string {
  if (!bytes) return value.toLocaleString()
  const MiB = 1024 * 1024
  return `${Number((value / MiB).toFixed(1))} MiB`
}

export function PlatformUploadLimitsCard({
  initialPolicy = null,
  loadPolicy = getPlatformChatUploadLimits,
}: PlatformUploadLimitsCardProps) {
  const [policy, setPolicy] = useState(initialPolicy)
  const [loading, setLoading] = useState(!initialPolicy)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setPolicy(await loadPolicy())
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Unable to load platform limits')
    } finally {
      setLoading(false)
    }
  }, [loadPolicy])

  useEffect(() => {
    if (!initialPolicy) void refresh()
  }, [initialPolicy, refresh])

  return (
    <PanelCard
      size="lg"
      title="Platform upload policy"
      // The table runs from edge to edge; a notice or the skeleton keeps the card inset.
      flush={Boolean(policy) && !error}
      icon="entity.policy"
      description="Defaults inherited by workspaces, assignable maxima, and immutable safety ceilings."
      actions={
        <Button
          iconOnly
          icon="action.refresh"
          variant="ghost"
          size="sm"
          onClick={() => void refresh()}
          loading={loading}
          aria-label="Refresh platform upload limits"
        />
      }
    >
      {error ? (
        <Alert tone="danger" icon="status.error" description={error} />
      ) : loading && !policy ? (
        <div className={styles.stackTight} role="status" aria-label="Loading platform policy">
          {[0, 1, 2, 3].map((row) => (
            <Skeleton key={row} size="lg" />
          ))}
        </div>
      ) : policy ? (
        <>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Limit</TableHead>
                <TableHead numeric>Default</TableHead>
                <TableHead numeric>Assignable maximum</TableHead>
                <TableHead numeric>Safety ceiling</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.field}>
                  <TableCell className={styles.strong}>{row.label}</TableCell>
                  <TableCell numeric>
                    {formatValue(policy.platformDefaults[row.field], row.bytes)}
                  </TableCell>
                  <TableCell numeric>
                    {formatValue(policy.platformMaximums[row.field], row.bytes)}
                  </TableCell>
                  <TableCell numeric>
                    {formatValue(policy.hardCeilings[row.field], row.bytes)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <p className={`${styles.meta} ${styles.tableNote}`}>
            Policy revision: {policy.platformRevision ?? 'product defaults'}. This projection is
            read-only; guarded reasoned mutations remain on the canonical platform API.
          </p>
        </>
      ) : null}
    </PanelCard>
  )
}
