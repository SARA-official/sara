'use client'

import { useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Field,
  Input,
  PanelCard,
  SaraIcon,
  Spinner,
  StateNotice,
  Textarea,
} from '@/design-system'
import {
  claimTenantInvitation,
  executeTenantBootstrap,
  getTenantBootstrapOperation,
  previewTenantBootstrap,
  retryTenantBootstrap,
  type TenantBootstrapOperation,
  type TenantBootstrapPreview,
} from '@/lib/api/admin-tenants'

import { AdminPage } from '../AdminPage'
import styles from '../admin.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const RESUME_KEY = 'sara.admin.tenant-bootstrap-operation'

function stepLabel(key: string): string {
  return key.replace(/_/g, ' ').replace(/^./, (value: string) => value.toUpperCase())
}

export function TenantBootstrapWizard() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const [name, setName] = useState('')
  const [ownerEmail, setOwnerEmail] = useState('')
  const [internalNote, setInternalNote] = useState('')
  const [preview, setPreview] = useState<TenantBootstrapPreview | null>(null)
  const [confirmedName, setConfirmedName] = useState('')
  const [acknowledged, setAcknowledged] = useState(false)
  const [operation, setOperation] = useState<TenantBootstrapOperation | null>(null)
  const [invitationUrl, setInvitationUrl] = useState<string | null>(null)
  const [busy, setBusy] = useState<'preview' | 'execute' | 'retry' | 'claim' | 'resume' | null>(
    null
  )
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (searchParams.has('tenant')) router.replace('/admin/tenants/new', { scroll: false })
  }, [router, searchParams])

  useEffect(() => {
    const operationId = sessionStorage.getItem(RESUME_KEY)
    if (!operationId) return
    setBusy('resume')
    getTenantBootstrapOperation(operationId)
      .then(setOperation)
      .catch(() => sessionStorage.removeItem(RESUME_KEY))
      .finally(() => setBusy(null))
  }, [])

  const requestPreview = async () => {
    setBusy('preview')
    setError(null)
    setInvitationUrl(null)
    try {
      const next = await previewTenantBootstrap({ name, ownerEmail })
      setPreview(next)
      setName(next.normalized_input.name)
      setOwnerEmail(next.normalized_input.owner_email)
      setConfirmedName('')
      setAcknowledged(false)
    } catch (previewError) {
      setError(previewError instanceof Error ? previewError.message : 'Preview failed.')
    } finally {
      setBusy(null)
    }
  }

  const execute = async () => {
    if (!preview) return
    setBusy('execute')
    setError(null)
    try {
      const next = await executeTenantBootstrap({
        preview,
        internalNote,
        confirmedName,
        idempotencyKey: crypto.randomUUID(),
      })
      setOperation(next)
      sessionStorage.setItem(RESUME_KEY, next.id)
      setPreview(null)
    } catch (executeError) {
      setError(executeError instanceof Error ? executeError.message : 'Tenant bootstrap failed.')
    } finally {
      setBusy(null)
    }
  }

  const retry = async () => {
    if (!operation) return
    setBusy('retry')
    setError(null)
    try {
      setOperation(
        await retryTenantBootstrap(
          operation.id,
          internalNote.trim() || 'Retry incomplete tenant bootstrap'
        )
      )
    } catch (retryError) {
      setError(retryError instanceof Error ? retryError.message : 'Retry failed.')
    } finally {
      setBusy(null)
    }
  }

  const claim = async () => {
    if (!operation) return
    setBusy('claim')
    setError(null)
    try {
      const invitation = await claimTenantInvitation(
        operation.id,
        internalNote.trim() || 'Reveal initial owner invitation'
      )
      const url = `${window.location.origin}/register?invite=${encodeURIComponent(invitation.token)}`
      setInvitationUrl(url)
      setOperation({
        ...operation,
        invitation_available: true,
        invitation_claimed_at: new Date().toISOString(),
      })
    } catch (claimError) {
      setError(
        claimError instanceof Error ? claimError.message : 'Invitation could not be revealed.'
      )
    } finally {
      setBusy(null)
    }
  }

  const reset = () => {
    sessionStorage.removeItem(RESUME_KEY)
    setOperation(null)
    setPreview(null)
    setInvitationUrl(null)
    setInternalNote('')
    setConfirmedName('')
    setAcknowledged(false)
    setError(null)
  }

  return (
    <AdminPage
      width="narrow"
      back={{ href: '/admin/tenants', label: 'Tenant registry' }}
      title="Create tenant"
      description="Preview every planned effect, confirm the exact workspace, and create one durable bootstrap operation."
    >
      {error ? <Alert tone="danger" icon="status.error" description={error} /> : null}
      {busy === 'resume' ? (
        <StateNotice kind="loading" message="Resuming bootstrap status" />
      ) : null}

      {!operation ? (
        <PanelCard
          size="lg"
          title="Tenant identity"
          description="The initial owner is always a workspace administrator."
        >
          <div className={styles.stack}>
            <Field label="Tenant name">
              <Input
                id="tenant-name"
                value={name}
                onChange={(event) => {
                  setName(event.target.value)
                  setPreview(null)
                }}
                disabled={Boolean(busy)}
                maxLength={160}
              />
            </Field>
            <Field label="Owner email">
              <Input
                id="owner-email"
                type="email"
                value={ownerEmail}
                onChange={(event) => {
                  setOwnerEmail(event.target.value)
                  setPreview(null)
                }}
                disabled={Boolean(busy)}
              />
            </Field>
            <Field
              label="Internal note (optional)"
              description="The system records the creation automatically. Add a note only when it helps your team identify the customer or request later."
            >
              <Textarea
                id="internal-note"
                value={internalNote}
                onChange={(event) => setInternalNote(event.target.value)}
                placeholder="Customer, contract, or internal reference"
                maxLength={500}
                disabled={Boolean(busy)}
              />
            </Field>

            {!preview ? (
              <div>
                <Button
                  onClick={() => void requestPreview()}
                  loading={busy === 'preview'}
                  disabled={Boolean(busy) || !name.trim() || !ownerEmail.trim()}
                >
                  Preview bootstrap
                </Button>
              </div>
            ) : (
              <PanelCard
                tone="inset"
                title="Dry-run preview"
                description={`Expires ${formatDisplayStamp(null, preview.expires_at, undefined, { style: STAMP.full })}. No database row or file was created.`}
              >
                <div className={styles.stack}>
                  <dl className={styles.stackedFacts}>
                    <div>
                      <dt>Tenant</dt>
                      <dd>{preview.normalized_input.name}</dd>
                    </div>
                    <div>
                      <dt>Owner</dt>
                      <dd>{preview.normalized_input.owner_email} · admin</dd>
                    </div>
                    <div>
                      <dt>Standard team</dt>
                      <dd>{preview.planned.standard_team.total} employees planned</dd>
                    </div>
                    <div>
                      <dt>Defaults</dt>
                      <dd>Policy, search, runtime profiles, prompts</dd>
                    </div>
                  </dl>
                  <Field label="Type the exact tenant name to confirm">
                    <Input
                      id="confirm-name"
                      value={confirmedName}
                      onChange={(event) => setConfirmedName(event.target.value)}
                      autoComplete="off"
                    />
                  </Field>
                  <label className={styles.check}>
                    <Checkbox
                      flush
                      checked={acknowledged}
                      onCheckedChange={(checked) => setAcknowledged(checked === true)}
                    />
                    <span>
                      I understand that execution creates a workspace, defaults, and an owner
                      invitation.
                    </span>
                  </label>
                  <div className={styles.row}>
                    <Button
                      leadingIcon="status.securityWarning"
                      onClick={() => void execute()}
                      loading={busy === 'execute'}
                      disabled={
                        Boolean(busy) ||
                        !acknowledged ||
                        confirmedName !== preview.normalized_input.name
                      }
                    >
                      Create tenant
                    </Button>
                    <Button
                      variant="neutral"
                      onClick={() => setPreview(null)}
                      disabled={Boolean(busy)}
                    >
                      Edit identity
                    </Button>
                  </div>
                </div>
              </PanelCard>
            )}
          </div>
        </PanelCard>
      ) : (
        <>
          <PanelCard
            size="lg"
            title={operation.tenant?.name ?? 'Tenant bootstrap'}
            description={`Operation ${operation.id}`}
            actions={
              <Badge
                tone={
                  operation.status === 'failed'
                    ? 'danger'
                    : operation.status === 'partial'
                      ? 'warning'
                      : 'neutral'
                }
              >
                {operation.status}
              </Badge>
            }
          >
            <ol className={styles.list}>
              {operation.steps.map((step) => (
                <li key={step.key} className={styles.step}>
                  <span className={styles.stepMark} data-status={step.status}>
                    {step.status === 'running' ? (
                      <Spinner size="md" decorative />
                    ) : (
                      <SaraIcon
                        name={
                          step.status === 'succeeded' ? 'status.completed' : 'status.notStarted'
                        }
                        size="md"
                        decorative
                      />
                    )}
                  </span>
                  <span>
                    <span className={styles.strong}>{stepLabel(step.key)}</span>{' '}
                    <span className={styles.muted}>{step.status}</span>
                    {step.message ? (
                      <span className={styles.stepMessage}>{step.message}</span>
                    ) : null}
                  </span>
                </li>
              ))}
            </ol>
            {operation.error ? (
              <Alert
                tone="danger"
                icon="status.error"
                description={`${operation.error.message} (${operation.error.code})`}
              />
            ) : null}
            <div className={styles.row}>
              {operation.status === 'partial' || operation.status === 'failed' ? (
                <Button
                  size="sm"
                  leadingIcon="action.retry"
                  onClick={() => void retry()}
                  loading={busy === 'retry'}
                  disabled={Boolean(busy)}
                >
                  Retry failed steps
                </Button>
              ) : null}
              {operation.invitation_available ? (
                <Button
                  size="sm"
                  onClick={() => void claim()}
                  loading={busy === 'claim'}
                  disabled={Boolean(busy)}
                >
                  Show invitation link
                </Button>
              ) : null}
              <Button variant="neutral" size="sm" onClick={reset}>
                Start another
              </Button>
              {operation.tenant ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void navigator.clipboard.writeText(operation.tenant!.id)}
                >
                  Copy tenant ID
                </Button>
              ) : null}
            </div>
          </PanelCard>

          {invitationUrl ? (
            <PanelCard
              size="lg"
              title="Owner invitation"
              icon="entity.key"
              description="This page does not persist the link. You can show it again from the tenant detail page until it is accepted, replaced, revoked, or expired."
            >
              <div className={styles.copyRow}>
                <Input
                  typography="code"
                  readOnly
                  value={invitationUrl}
                  aria-label="Owner invitation"
                />
                <Button
                  size="sm"
                  leadingIcon="action.copy"
                  onClick={() => void navigator.clipboard.writeText(invitationUrl)}
                >
                  Copy link
                </Button>
              </div>
            </PanelCard>
          ) : null}
        </>
      )}
    </AdminPage>
  )
}
