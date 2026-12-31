'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  archiveInitiative,
  completeInitiative,
  createInitiative,
  getInitiatives,
  restoreInitiative,
  type Initiative,
  updateInitiative,
} from '@/lib/api/initiatives'
import {
  Alert,
  AlertDialog,
  AlertDialogContent,
  Badge,
  Button,
  Card,
  Input,
  PanelCard,
  Skeleton,
  StateNotice,
  StatTile,
} from '@/design-system'
import styles from './initiatives.module.css'

interface HatInitiativesPageProps {
  hatId: string
}

const STATUS_TONE: Record<Initiative['status'], 'success' | 'warning' | 'info' | 'neutral'> = {
  active: 'success',
  paused: 'warning',
  completed: 'info',
  archived: 'neutral',
}

export function HatInitiativesPage({ hatId }: HatInitiativesPageProps) {
  const ta = useTranslations('common.actions')
  const [initiatives, setInitiatives] = useState<Initiative[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  const [newCode, setNewCode] = useState('')
  const [newDefinition, setNewDefinition] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [actingId, setActingId] = useState<string | null>(null)
  const [archiveTarget, setArchiveTarget] = useState<Initiative | null>(null)

  const loadInitiatives = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const data = await getInitiatives({ hat_id: hatId, limit: 100 })
      setInitiatives(data)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load initiatives')
    } finally {
      setLoading(false)
    }
  }, [hatId])

  useEffect(() => {
    void loadInitiatives()
  }, [loadInitiatives])

  const counts = useMemo(() => {
    const byStatus: Record<Initiative['status'], number> = {
      active: 0,
      paused: 0,
      completed: 0,
      archived: 0,
    }
    for (const item of initiatives) {
      byStatus[item.status] += 1
    }
    return byStatus
  }, [initiatives])

  const onCreate = async (event: FormEvent) => {
    event.preventDefault()
    const name = newName.trim()
    if (!name) return
    setSubmitting(true)
    setError(null)
    try {
      await createInitiative({
        hat_id: hatId,
        name,
        code: newCode.trim() || null,
        definition: newDefinition.trim() || null,
      })
      setNewName('')
      setNewCode('')
      setNewDefinition('')
      await loadInitiatives()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create initiative')
    } finally {
      setSubmitting(false)
    }
  }

  const performAction = async (
    initiative: Initiative,
    action: 'pause' | 'activate' | 'complete' | 'archive' | 'restore'
  ) => {
    setActingId(initiative.id)
    setError(null)
    try {
      if (action === 'pause') {
        await updateInitiative(initiative.id, { status: 'paused' })
      } else if (action === 'activate') {
        await updateInitiative(initiative.id, { status: 'active' })
      } else if (action === 'complete') {
        await completeInitiative(initiative.id)
      } else if (action === 'archive') {
        await archiveInitiative(initiative.id, initiative.updated_at)
      } else {
        await restoreInitiative(initiative.id)
      }
      await loadInitiatives()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update initiative')
    } finally {
      setActingId(null)
    }
  }

  return (
    <div className="space-y-4">
      <PanelCard
        size="lg"
        title="New Initiative (V2)"
        description="Strategic container with goals, deliverables, stakeholders, dependencies, and tags."
      >
        <form className="grid gap-3 sm:grid-cols-4" onSubmit={onCreate}>
          <Input
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            placeholder="Initiative name"
            aria-label="Initiative name"
          />
          <Input
            value={newCode}
            onChange={(event) => setNewCode(event.target.value)}
            placeholder="Code (optional)"
            aria-label="Code (optional)"
          />
          <div className="sm:col-span-2">
            <Input
              value={newDefinition}
              onChange={(event) => setNewDefinition(event.target.value)}
              placeholder="Definition (optional)"
              aria-label="Definition (optional)"
            />
          </div>
          <div className="flex justify-end sm:col-span-4">
            <Button
              type="submit"
              size="sm"
              loading={submitting}
              disabled={newName.trim().length === 0}
            >
              Create Initiative
            </Button>
          </div>
        </form>
      </PanelCard>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {(['active', 'paused', 'completed', 'archived'] as const).map((status) => (
          <StatTile
            key={status}
            label={<span className="capitalize">{status}</span>}
            value={counts[status]}
          />
        ))}
      </div>

      {error ? <Alert tone="danger" icon="status.error" description={error} /> : null}

      {loading ? (
        <div className="space-y-3" aria-busy="true">
          {[0, 1, 2].map((row) => (
            <Card key={row} size="md" className="space-y-3">
              <Skeleton size="md" className="w-1/3" />
              <Skeleton size="xs" />
              <Skeleton size="xs" className="w-1/2" />
            </Card>
          ))}
        </div>
      ) : initiatives.length === 0 ? (
        <Card size="md">
          <StateNotice kind="empty" message="No initiatives yet for this hat." />
        </Card>
      ) : (
        <div className="space-y-3">
          {initiatives.map((initiative) => (
            <Card key={initiative.id} role="article" size="md" className="space-y-3">
              <div className={styles.itemHead}>
                <div className="min-w-0 space-y-1">
                  <Link
                    href={`/hats/${hatId}/initiatives/${initiative.id}`}
                    className={styles.nameLink}
                  >
                    {initiative.name}
                  </Link>
                  {initiative.code ? (
                    <p className="text-xs text-sara-color-text-muted">
                      <code>{initiative.code}</code>
                    </p>
                  ) : null}
                  <p className="break-words text-sm text-sara-color-text-secondary">
                    {initiative.definition || 'No definition yet.'}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Badge
                    size="xs"
                    tone={STATUS_TONE[initiative.status] ?? 'neutral'}
                    icon={initiative.status === 'archived' ? 'action.archive' : undefined}
                  >
                    {initiative.status}
                  </Badge>
                  <Button asChild variant="secondary" size="sm">
                    <Link href={`/hats/${hatId}/initiatives/${initiative.id}`}>Edit Details</Link>
                  </Button>
                </div>
              </div>
              <div className={styles.facts}>
                <span>
                  Owner: <span className="font-medium">{initiative.owner_contact_id || 'n/a'}</span>
                </span>
                <span>
                  AI Lead: <span className="font-medium">{initiative.lead_agent_id || 'n/a'}</span>
                </span>
                <span>
                  Theme:{' '}
                  <span className="font-medium">{initiative.strategic_theme_id || 'n/a'}</span>
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button asChild variant="neutral" size="sm">
                  <Link href={`/hats/${hatId}/initiatives/${initiative.id}`}>Edit</Link>
                </Button>
                {initiative.status === 'active' ? (
                  <>
                    <Button
                      variant="neutral"
                      size="sm"
                      onClick={() => performAction(initiative, 'pause')}
                      disabled={actingId === initiative.id}
                    >
                      Pause
                    </Button>
                    <Button
                      variant="neutral"
                      size="sm"
                      onClick={() => performAction(initiative, 'complete')}
                      disabled={actingId === initiative.id}
                    >
                      Complete
                    </Button>
                  </>
                ) : null}
                {initiative.status === 'paused' ? (
                  <Button
                    variant="neutral"
                    size="sm"
                    onClick={() => performAction(initiative, 'activate')}
                    disabled={actingId === initiative.id}
                  >
                    Activate
                  </Button>
                ) : null}
                {initiative.status === 'completed' ? (
                  <Button
                    variant="neutral"
                    size="sm"
                    onClick={() => setArchiveTarget(initiative)}
                    disabled={actingId === initiative.id}
                  >
                    Archive
                  </Button>
                ) : null}
                {initiative.status === 'archived' ? (
                  <Button
                    variant="neutral"
                    size="sm"
                    onClick={() => performAction(initiative, 'restore')}
                    disabled={actingId === initiative.id}
                  >
                    Restore
                  </Button>
                ) : null}
              </div>
            </Card>
          ))}
        </div>
      )}

      <AlertDialog
        open={archiveTarget !== null}
        onOpenChange={(open) => {
          if (!open) setArchiveTarget(null)
        }}
      >
        <AlertDialogContent
          title="Archive"
          description={`Archive “${archiveTarget?.name ?? ''}”? You can restore it later.`}
          cancelLabel={ta('cancel')}
          confirmLabel="Archive"
          confirmTone="primary"
          onConfirm={() => {
            if (archiveTarget) void performAction(archiveTarget, 'archive')
          }}
        />
      </AlertDialog>
    </div>
  )
}
