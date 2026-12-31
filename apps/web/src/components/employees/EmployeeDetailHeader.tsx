/**
 * EmployeeDetailHeader Component
 *
 * Header for employee detail page
 * Shows avatar, name, badges, and action buttons
 */

'use client'

import { useRef, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { EmployeeUpsertModal, type Agent } from './EmployeeUpsertModal'
import { Alert, AlertDescription, Avatar, Badge, Button, Input, PageHeader } from '@/design-system'
import { employeeInitials, employeeStatusTone } from './status'
import styles from './employees.module.css'
import { renderPolicyBadgeSimple } from './PolicyBadge'
import { getApiBaseUrl, rewriteStorageUrl } from '@/lib/api-config'
import { authFetch, getAuthHeaders } from '@/lib/auth-utils'

interface EmployeeDetailHeaderProps {
  agent: Agent
}

export function EmployeeDetailHeader({ agent }: EmployeeDetailHeaderProps) {
  const ta = useTranslations('common.actions')
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [showEditModal, setShowEditModal] = useState(false)
  const [isUploadingAvatar, setIsUploadingAvatar] = useState(false)
  const [avatarError, setAvatarError] = useState<string | null>(null)

  const handleUploadAvatar = async (file: File) => {
    setIsUploadingAvatar(true)
    setAvatarError(null)
    try {
      const formData = new FormData()
      formData.append('file', file)
      const auth = await getAuthHeaders()
      const headers = new Headers(auth)
      headers.delete('content-type')
      headers.delete('Content-Type')
      const response = await fetch(`${getApiBaseUrl()}/api/employees/${agent.id}/avatar`, {
        method: 'POST',
        headers,
        body: formData,
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok) {
        throw new Error(payload?.error?.message || payload?.error || 'Failed to upload avatar')
      }
      window.location.reload()
    } catch (error) {
      setAvatarError(error instanceof Error ? error.message : 'Failed to upload avatar')
    } finally {
      setIsUploadingAvatar(false)
    }
  }

  const avatarSrc = agent.avatar_url
    ? rewriteStorageUrl(agent.avatar_url) || agent.avatar_url
    : null

  const roleDescriptions: Record<string, string> = {
    executive: 'Reviews and approves decisions',
    planner: 'Creates plans and strategies',
    communicator: 'Writes reports and communicates',
    project: 'Manages projects and tasks',
  }

  return (
    <>
      <div className="space-y-4">
        <nav className={styles.breadcrumb}>
          <Button asChild variant="ghost" appearance="link" size="xs" flush>
            <Link href="/employees">Employees</Link>
          </Button>
          <span aria-hidden="true">/</span>
          <span className="min-w-0 truncate font-medium text-sara-color-text-primary">
            {agent.name}
          </span>
        </nav>

        <PageHeader
          leading={
            <div className={styles.portrait}>
              <Avatar
                size="xl"
                src={avatarSrc ?? undefined}
                name={agent.name}
                initials={employeeInitials(agent.name)}
              />
              <span className="sr-only" aria-hidden="true">
                <Input
                  ref={fileInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif"
                  tabIndex={-1}
                  disabled={isUploadingAvatar}
                  onChange={(event) => {
                    const file = event.target.files?.[0]
                    if (file) void handleUploadAvatar(file)
                    event.currentTarget.value = ''
                  }}
                />
              </span>
              <Button
                className={styles.portraitUpload}
                variant="neutral"
                size="2xs"
                shape="pill"
                iconOnly
                icon="action.upload"
                aria-label={ta('uploadAvatar')}
                loading={isUploadingAvatar}
                onClick={() => fileInputRef.current?.click()}
              />
            </div>
          }
          title={agent.name}
          description={
            <>
              {roleDescriptions[agent.role] || 'AI Employee'}
              <span className={styles.headerBadges}>
                <Badge size="xs" icon={false}>
                  {agent.role}
                </Badge>
                <Badge size="xs" tone={employeeStatusTone(agent.status)}>
                  {agent.status}
                </Badge>
                <Badge size="xs" icon="entity.policy">
                  {renderPolicyBadgeSimple(agent.policy, agent.policy_id)}
                </Badge>
              </span>
            </>
          }
          actions={
            <>
              <Button variant="secondary" size="sm" onClick={() => setShowEditModal(true)}>
                Manage
              </Button>
              {agent.policy_id && agent.policy && (
                <Button asChild variant="neutral" size="sm">
                  <Link href={`/policies/${agent.policy_id}`}>Open policy</Link>
                </Button>
              )}
            </>
          }
        />

        {avatarError ? <Alert tone="danger" icon="status.error" description={avatarError} /> : null}

        <Alert tone="neutral">
          <AlertDescription>
            <span className="font-medium">Role:</span>{' '}
            <span className="capitalize">{agent.role}</span> —{' '}
            {roleDescriptions[agent.role] || 'No description available'}
          </AlertDescription>
        </Alert>
      </div>

      {/* Edit Modal */}
      <EmployeeUpsertModal
        mode="edit"
        open={showEditModal}
        onOpenChange={setShowEditModal}
        agent={agent}
        onUpdate={async (id, updates) => {
          const response = await authFetch(`/api/employees/${id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(updates),
          })
          const payload = await response.json().catch(() => null)
          if (!response.ok) {
            throw new Error(payload?.error?.message || payload?.error || 'Failed to save employee')
          }
          setShowEditModal(false)
          window.location.reload()
        }}
        source="detail"
      />
    </>
  )
}
