/**
 * New Thread Page
 *
 * Form to create a new forum thread
 */

'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import { useQuery } from '@tanstack/react-query'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useCreateThread } from '@/lib/forum-queries'
import type { CreateThreadInput } from '@/lib/forum-types'
import { AuthGuard } from '@/components/auth/AuthGuard'
import { useAuth, getTenantId as getTenantIdFromUser } from '@/lib/supabase/auth-context'
import { getApiBaseUrl } from '@/lib/api-config'
import {
  Alert,
  Button,
  Combobox,
  Field,
  Input,
  PageHeader,
  PanelCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@/design-system'
import { getAuthHeaders } from '@/lib/auth-utils'

import styles from '@/components/forum/forum.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface Entity {
  id: string
  name: string
  [key: string]: any
}

/** What tells an entry without a name apart from the next one: an address or a domain. */
function entityHint(entity: Entity): string | undefined {
  return [entity.email, entity.primary_email, entity.domain, entity.website].find(
    (value) => typeof value === 'string' && value.trim() !== ''
  )
}

function NewThreadPageContent() {
  const t = useTranslations('common')
  const router = useRouter()
  const createThread = useCreateThread()
  const { user } = useAuth()

  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [scopeType, setScopeType] = useState<'global' | 'project' | 'company' | 'contact' | 'task'>(
    'global'
  )
  const [scopeId, setScopeId] = useState('')
  const [tags, setTags] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const tenantId = useMemo(() => getTenantIdFromUser(user), [user])
  const scopeSelectionRequired = scopeType !== 'global' && !scopeId

  // Fetch entities based on scope type
  const { data: entities = [], isLoading: isLoadingEntities } = useQuery({
    queryKey: ['entities', scopeType],
    queryFn: async (): Promise<Entity[]> => {
      if (scopeType === 'global') return []
      const baseUrl = getApiBaseUrl()
      const response = await fetch(`${baseUrl}/api/${scopeType}s?limit=100`, {
        headers: await getAuthHeaders(),
      })
      if (!response.ok) return []
      const data = await response.json()
      // Handle different response formats
      const items = data.data || data.items || data
      const entities = Array.isArray(items) ? items : []

      // Normalize contact names (first_name + last_name)
      return entities.map((entity: any) => {
        if (scopeType === 'contact' && entity.first_name) {
          return {
            ...entity,
            name: `${entity.first_name} ${entity.last_name || ''}`.trim(),
          }
        }
        return entity
      })
    },
    enabled: scopeType !== 'global' && !!tenantId,
  })

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    if (!title.trim() || !content.trim() || !tenantId) {
      return
    }

    if (scopeType !== 'global' && !scopeId) {
      return
    }

    setIsSubmitting(true)

    try {
      const data: CreateThreadInput = {
        tenant_id: tenantId,
        scope_type: scopeType,
        scope_id: scopeType === 'global' ? null : scopeId || null,
        author_id: user?.id || 'anonymous',
        title: title.trim(),
        content: content.trim(),
        tags: tags
          ? tags
              .split(',')
              .map((t) => t.trim())
              .filter(Boolean)
          : [],
      }

      await createThread.mutateAsync(data)

      // Navigate to forum page on success
      router.push('/forum')
    } catch (error) {
      console.error('Error creating thread:', error)
      setIsSubmitting(false)
    }
  }

  const entityOptions = entities.map((entity) => {
    const name = entity.name?.trim() || entity.title?.trim()
    if (name) return { value: entity.id, label: name }
    const created = entity.created_at ? new Date(entity.created_at) : null
    return {
      value: entity.id,
      label: t('unnamed'),
      description:
        entityHint(entity) ??
        (created && !Number.isNaN(created.getTime())
          ? formatDisplayStamp(null, created, undefined, { style: STAMP.medium, plain: true })
          : undefined),
    }
  })
  const selectedEntityName = entityOptions.find((option) => option.value === scopeId)?.label

  return (
    <div className={styles.page}>
      <div className={`${styles.stack} ${styles.narrow}`}>
        <div>
          <Button asChild variant="ghost" size="sm" leadingIcon="navigation.back">
            <Link href="/forum">Back to Forum</Link>
          </Button>
        </div>
        <PageHeader title="New Thread" description="Start a new discussion" />

        <PanelCard
          size="lg"
          title="Create Thread"
          description="Fill in the details to start a new discussion thread"
        >
          <form onSubmit={handleSubmit} className={styles.stack}>
            <Field
              controlId="title"
              label="Title"
              required
              requiredText="Required"
              description={`${title.length}/500 characters`}
            >
              <Input
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Enter a descriptive title"
                maxLength={500}
              />
            </Field>

            <Select
              value={scopeType}
              onValueChange={(value) => {
                setScopeType(value as typeof scopeType)
                setScopeId('')
              }}
            >
              <Field
                className={styles.fill}
                controlId="scope"
                label="Scope"
                required
                requiredText="Required"
                description={
                  scopeType === 'global'
                    ? 'This thread will be visible to everyone'
                    : `This thread will be scoped to a specific ${scopeType}`
                }
              >
                <SelectTrigger fill>
                  <SelectValue />
                </SelectTrigger>
              </Field>
              <SelectContent>
                <SelectItem value="global">Global</SelectItem>
                <SelectItem value="project">Project</SelectItem>
                <SelectItem value="company">Company</SelectItem>
                <SelectItem value="contact">Contact</SelectItem>
                <SelectItem value="task">Task</SelectItem>
              </SelectContent>
            </Select>

            {/* Entity Selector (conditional) */}
            {scopeType !== 'global' && (
              <div className={styles.pickRow}>
                <Field
                  className={styles.search}
                  controlId="entity"
                  label={`Select ${scopeType.charAt(0).toUpperCase() + scopeType.slice(1)}`}
                  description={
                    scopeId
                      ? `Selected: ${selectedEntityName ?? ''}`
                      : `Start typing to search for a ${scopeType}`
                  }
                >
                  <Combobox
                    label={`Select ${scopeType}`}
                    placeholder={`Search for a ${scopeType}`}
                    searchLabel={`Search for a ${scopeType}`}
                    searchPlaceholder={`Search for a ${scopeType}`}
                    emptyMessage={`No ${scopeType}s found`}
                    optionsLoading={isLoadingEntities}
                    loadingMessage={`Fetching ${scopeType}s`}
                    options={entityOptions}
                    value={scopeId || null}
                    onValueChange={(value) => setScopeId(value ?? '')}
                  />
                </Field>
                {scopeId ? (
                  <Button
                    iconOnly
                    icon="action.close"
                    variant="ghost"
                    aria-label="Clear selection"
                    onClick={() => setScopeId('')}
                  />
                ) : null}
              </div>
            )}

            <Field
              controlId="content"
              label="Content"
              required
              requiredText="Required"
              description={`${content.length}/50000 characters`}
            >
              <Textarea
                value={content}
                onChange={(e) => setContent(e.target.value)}
                placeholder="Write your thread content here..."
                rows={10}
                maxLength={50000}
              />
            </Field>

            <Field controlId="tags" label="Tags" description="Example: discussion, help, question">
              <Input
                value={tags}
                onChange={(e) => setTags(e.target.value)}
                placeholder="Enter tags separated by commas"
              />
            </Field>

            {createThread.isError && (
              <Alert
                tone="danger"
                density="compact"
                description="Failed to create thread. Please try again."
              />
            )}

            {/* Actions */}
            <div className={styles.end}>
              <Button asChild variant="neutral" disabled={isSubmitting}>
                <Link href="/forum">Cancel</Link>
              </Button>
              <Button
                type="submit"
                loading={isSubmitting}
                disabled={!title.trim() || !content.trim() || scopeSelectionRequired}
              >
                Create Thread
              </Button>
            </div>
          </form>
        </PanelCard>
      </div>
    </div>
  )
}

export default function NewThreadPage() {
  return (
    <AuthGuard>
      <NewThreadPageContent />
    </AuthGuard>
  )
}
