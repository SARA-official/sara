'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useQuery } from '@tanstack/react-query'
import {
  Alert,
  AlertDialog,
  AlertDialogContent,
  AlertDialogTrigger,
  Badge,
  Button,
  Card,
  Field,
  Input,
  PanelCard,
  SaraIcon,
  Skeleton,
  Textarea,
} from '@/design-system'
import {
  deleteUnusedTenant,
  getAdminTenant,
  getTenantDeletionPreview,
  replaceOwnerInvitation,
  revealOwnerInvitation,
} from '@/lib/api/admin-tenants'

import { AdminPage } from '../AdminPage'
import styles from '../admin.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const REGISTRY = { href: '/admin/tenants', label: 'Tenant registry' }

function inviteUrl(token: string): string {
  return `${window.location.origin}/register?invite=${encodeURIComponent(token)}`
}

function formatDate(value: string | null): string {
  if (!value) return '—'
  return formatDisplayStamp(null, value, undefined, { style: STAMP.full })
}

export function TenantDetail({ tenantId }: { tenantId: string }) {
  const router = useRouter()
  const [invitationUrl, setInvitationUrl] = useState<string | null>(null)
  const [busy, setBusy] = useState<'reveal' | 'replace' | 'delete' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmedName, setConfirmedName] = useState('')
  const [internalNote, setInternalNote] = useState('')
  const [deleteOpen, setDeleteOpen] = useState(false)
  const query = useQuery({
    queryKey: ['admin-tenant', tenantId],
    queryFn: () => getAdminTenant(tenantId),
    staleTime: 10_000,
    retry: false,
  })
  const deletionQuery = useQuery({
    queryKey: ['admin-tenant-deletion-preview', tenantId],
    queryFn: () => getTenantDeletionPreview(tenantId),
    enabled: query.isSuccess,
    staleTime: 10_000,
    retry: false,
  })

  const reveal = async () => {
    setBusy('reveal')
    setError(null)
    try {
      const invitation = await revealOwnerInvitation(tenantId)
      setInvitationUrl(inviteUrl(invitation.token))
      await query.refetch()
    } catch (requestError) {
      setError(
        requestError instanceof Error ? requestError.message : 'Invitation could not be shown.'
      )
    } finally {
      setBusy(null)
    }
  }

  const replace = async () => {
    if (!window.confirm('Replace the current invitation? The previous link will stop working.')) {
      return
    }
    setBusy('replace')
    setError(null)
    try {
      const invitation = await replaceOwnerInvitation(tenantId, crypto.randomUUID())
      setInvitationUrl(inviteUrl(invitation.token))
      await query.refetch()
    } catch (requestError) {
      setError(
        requestError instanceof Error ? requestError.message : 'Invitation could not be replaced.'
      )
    } finally {
      setBusy(null)
    }
  }

  const remove = async () => {
    if (!query.data || confirmedName !== query.data.name) return
    setBusy('delete')
    setError(null)
    try {
      await deleteUnusedTenant({
        tenantId,
        expectedName: confirmedName,
        internalNote,
        idempotencyKey: crypto.randomUUID(),
      })
      setDeleteOpen(false)
      router.replace('/admin/tenants')
      router.refresh()
    } catch (requestError) {
      setError(
        requestError instanceof Error ? requestError.message : 'Tenant could not be deleted.'
      )
      setDeleteOpen(false)
      await Promise.all([query.refetch(), deletionQuery.refetch()])
    } finally {
      setBusy(null)
    }
  }

  if (query.isPending) {
    return (
      <AdminPage width="detail" back={REGISTRY} title="Tenant">
        <div className={styles.columns} role="status" aria-label="Loading tenant">
          {['Overview', 'Owner invitation'].map((title) => (
            <PanelCard size="lg" key={title} title={title}>
              <Skeleton size="sm" />
              <Skeleton size="sm" />
              <Skeleton size="sm" />
            </PanelCard>
          ))}
        </div>
      </AdminPage>
    )
  }
  if (query.error || !query.data) {
    return (
      <AdminPage width="detail" back={REGISTRY} title="Tenant">
        <Alert
          tone="danger"
          icon="status.error"
          title="Tenant unavailable"
          description={
            query.error instanceof Error
              ? query.error.message
              : 'Tenant details could not be loaded.'
          }
        />
      </AdminPage>
    )
  }

  const tenant = query.data
  const deletion = deletionQuery.data
  const generatedCount = deletion
    ? Object.values(deletion.generated_rows).reduce((sum, count) => sum + count, 0)
    : 0

  return (
    <AdminPage
      width="detail"
      back={REGISTRY}
      title={tenant.name}
      description={<code className={styles.mono}>{tenant.id}</code>}
      actions={
        <Badge
          tone={
            tenant.status === 'active'
              ? 'success'
              : tenant.status === 'suspended'
                ? 'warning'
                : 'neutral'
          }
        >
          {tenant.status}
        </Badge>
      }
    >
      {error ? <Alert tone="danger" icon="status.error" description={error} /> : null}

      <div className={styles.columns}>
        <PanelCard
          size="lg"
          title="Overview"
          description="Operational metadata only. Tenant content is not shown."
        >
          <dl className={styles.facts}>
            <div className={styles.fact}>
              <dt>Created</dt>
              <dd>{formatDate(tenant.created_at)}</dd>
            </div>
            <div className={styles.fact}>
              <dt>Bootstrap</dt>
              <dd>{tenant.bootstrap.status}</dd>
            </div>
            <div className={styles.fact}>
              <dt>Completed</dt>
              <dd>{formatDate(tenant.bootstrap.completed_at)}</dd>
            </div>
          </dl>
        </PanelCard>

        <PanelCard
          size="lg"
          title="Owner invitation"
          description="Pending links can be copied again. Replacing a link invalidates the previous one."
        >
          <dl className={styles.facts}>
            <div className={styles.fact}>
              <dt>Owner</dt>
              <dd>{tenant.owner_invitation.email ?? '—'}</dd>
            </div>
            <div className={styles.fact}>
              <dt>State</dt>
              <dd>
                <Badge size="xs" icon={false}>
                  {tenant.owner_invitation.state}
                </Badge>
              </dd>
            </div>
            <div className={styles.fact}>
              <dt>Expires</dt>
              <dd>{formatDate(tenant.owner_invitation.expires_at)}</dd>
            </div>
          </dl>
          {tenant.owner_invitation.link_available ||
          tenant.owner_invitation.replacement_available ? (
            <div className={styles.row}>
              {tenant.owner_invitation.link_available ? (
                <Button
                  size="sm"
                  leadingIcon="entity.key"
                  onClick={() => void reveal()}
                  loading={busy === 'reveal'}
                  disabled={Boolean(busy)}
                >
                  Show invitation link
                </Button>
              ) : null}
              {tenant.owner_invitation.replacement_available ? (
                <Button
                  variant="neutral"
                  size="sm"
                  leadingIcon="action.refresh"
                  onClick={() => void replace()}
                  loading={busy === 'replace'}
                  disabled={Boolean(busy)}
                >
                  Generate replacement link
                </Button>
              ) : null}
            </div>
          ) : null}
          {invitationUrl ? (
            <div className={styles.copyRow}>
              <Field
                label="Invitation link"
                description="This page does not store the link. You can show it again while it remains pending."
              >
                <Input typography="code" id="owner-invitation-url" value={invitationUrl} readOnly />
              </Field>
              <Button
                variant="neutral"
                size="sm"
                leadingIcon="action.copy"
                onClick={() => void navigator.clipboard.writeText(invitationUrl)}
              >
                Copy
              </Button>
            </div>
          ) : null}
        </PanelCard>
      </div>

      <Card variant="danger">
        <section className={styles.stack} aria-labelledby="tenant-danger-heading">
          <div className={styles.dangerHead}>
            <SaraIcon name="status.warning" size="md" decorative />
            <div>
              <h2 id="tenant-danger-heading" className={styles.dangerTitle}>
                Danger zone
              </h2>
              <p className={styles.meta}>
                Permanent deletion is available only for unused, bootstrap-only tenants.
              </p>
            </div>
          </div>
          {deletionQuery.isPending ? (
            <div role="status" aria-label="Checking deletion eligibility">
              <Skeleton size="md" />
            </div>
          ) : deletionQuery.error || !deletion ? (
            <Alert tone="danger" icon="status.error">
              <div className={styles.rowBetween}>
                <span>
                  {deletionQuery.error instanceof Error
                    ? deletionQuery.error.message
                    : 'Deletion eligibility could not be loaded.'}
                </span>
                <Button variant="neutral" size="sm" onClick={() => void deletionQuery.refetch()}>
                  Retry
                </Button>
              </div>
            </Alert>
          ) : deletion.eligible ? (
            <>
              <Alert
                tone="success"
                icon="status.success"
                description={`Eligible: no owner accepted the invitation and no user, business, integration, storage, job, or accounting data was found. ${generatedCount} bootstrap-generated rows will be removed.`}
              />
              <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
                <div>
                  <AlertDialogTrigger asChild>
                    <Button variant="danger" size="sm" leadingIcon="action.delete">
                      Delete tenant permanently
                    </Button>
                  </AlertDialogTrigger>
                </div>
                <AlertDialogContent
                  title={`Delete “${tenant.name}” permanently?`}
                  description="This removes the unused tenant and its bootstrap-generated rows. The deletion tombstone and redacted bootstrap evidence remain for platform accountability."
                  cancelLabel="Cancel"
                  confirmLabel="Delete permanently"
                  confirmDisabled={busy === 'delete' || confirmedName !== tenant.name}
                  confirmLoading={busy === 'delete'}
                  onConfirm={(event) => {
                    event.preventDefault()
                    void remove()
                  }}
                >
                  <div className={styles.stack}>
                    <Field
                      label={
                        <>
                          Type <span className={styles.strong}>{tenant.name}</span> to confirm
                        </>
                      }
                    >
                      <Input
                        id="confirm-tenant-name"
                        value={confirmedName}
                        onChange={(event) => setConfirmedName(event.target.value)}
                        autoComplete="off"
                      />
                    </Field>
                    <Field label="Internal note (optional)">
                      <Textarea
                        id="deletion-note"
                        value={internalNote}
                        maxLength={500}
                        onChange={(event) => setInternalNote(event.target.value)}
                        placeholder="For example: duplicate created during onboarding test"
                      />
                    </Field>
                  </div>
                </AlertDialogContent>
              </AlertDialog>
            </>
          ) : (
            <div className={styles.stackTight}>
              <p className={styles.subheading}>Deletion is blocked.</p>
              <ul className={styles.bulletList}>
                {deletion.blockers.map((blocker, index) => (
                  <li key={`${blocker.code}-${blocker.table}-${index}`}>
                    {blocker.message}
                    {blocker.table ? ` (${blocker.table})` : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      </Card>
    </AdminPage>
  )
}
