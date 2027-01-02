'use client'

import Link from 'next/link'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import { SelectControl } from '@/components/settings/shared/SettingsControls'
import { SettingsPageFrame } from '@/components/settings/shared/SettingsPageFrame'
import {
  Alert,
  Badge,
  Button,
  CodeBlock,
  Field,
  Input,
  StatTile,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
} from '@/design-system'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import {
  getTaskPromptState,
  publishTaskPromptDraft,
  updateTaskPromptDraft,
  type TaskPromptManifest,
  type TaskPromptRevision,
  type TaskPromptState,
} from '@/lib/api/task-prompt'

import styles from './page.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const PREVIEW_PROTOCOLS = [
  'plan',
  'research',
  'analysis',
  'draft',
  'execution',
  'coordination',
] as const

type PreviewProtocol = (typeof PREVIEW_PROTOCOLS)[number]

/** One entry of a list card: name and origin, a state badge, the reason, optional content. */
function Entry({
  title,
  origin,
  aside,
  children,
}: {
  title: string
  origin: string
  aside: ReactNode
  children: ReactNode
}) {
  return (
    <div className={styles.entry}>
      <div className={styles.entryHead}>
        <span className={styles.entryText}>
          <span className={styles.strong}>{title}</span>
          <span className={styles.quiet}>{origin}</span>
        </span>
        {aside}
      </div>
      {children}
    </div>
  )
}

function revisionStatusLabel(status: string, t: (key: string) => string) {
  const labels: Record<string, string> = {
    draft: t('revisionStatus.draft'),
    published: t('revisionStatus.published'),
    archived: t('revisionStatus.archived'),
  }
  return labels[status] ?? status
}

function revisionLabel(
  revision: TaskPromptRevision | null | undefined,
  t: (key: string) => string
) {
  if (!revision) return t('values.none')
  return `v${revision.revision_number} · ${revisionStatusLabel(revision.status, t)}`
}

function promptRevisionDate(
  value: string | null | undefined,
  format: ReturnType<typeof useFormatter>,
  t: (key: string) => string
) {
  if (!value) return t('values.notRecorded')
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return t('values.unavailable')
  return formatDisplayStamp(null, date, undefined, { style: STAMP.medium, plain: true })
}

export default function PromptBuilderPage() {
  const t = useTranslations('settings.promptEditor')
  const format = useFormatter()
  const [previewProtocol, setPreviewProtocol] = useState<PreviewProtocol>('execution')
  const [state, setState] = useState<TaskPromptState | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)

  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [globalPrompt, setGlobalPrompt] = useState('')
  const [overlayPrompt, setOverlayPrompt] = useState('')
  const [protocolPolicyText, setProtocolPolicyText] = useState('')
  const [toolPolicyText, setToolPolicyText] = useState('')
  const [contextPolicyText, setContextPolicyText] = useState('')

  const activeRevision =
    state?.active_revision || state?.draft_revision || state?.published_revision
  const manifest: TaskPromptManifest | null = state?.manifest || null

  const hydrateForm = (nextState: TaskPromptState) => {
    const source =
      nextState.draft_revision || nextState.active_revision || nextState.published_revision
    if (!source) return
    setName(source.name)
    setDescription(source.description || '')
    setGlobalPrompt(source.global_prompt || '')
    setOverlayPrompt(source.overlay_prompt || '')
    setProtocolPolicyText(JSON.stringify(source.protocol_policy_json, null, 2))
    setToolPolicyText(JSON.stringify(source.tool_policy_json, null, 2))
    setContextPolicyText(JSON.stringify(source.context_policy_json, null, 2))
  }

  const loadState = async (protocol: PreviewProtocol, hydrate = false) => {
    try {
      setLoading(true)
      setError(null)
      const nextState = await getTaskPromptState(protocol)
      setState(nextState)
      if (hydrate || !name.trim()) {
        hydrateForm(nextState)
      }
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : t('errors.loadFallback'))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadState(previewProtocol, true)
  }, [])

  const manifestPreview = useMemo(() => manifest, [manifest])

  const handleSave = async () => {
    try {
      setSaving(true)
      setError(null)
      const protocolPolicy = JSON.parse(protocolPolicyText || '{}')
      const toolPolicy = JSON.parse(toolPolicyText || '{}')
      const contextPolicy = JSON.parse(contextPolicyText || '{}')
      await updateTaskPromptDraft({
        name,
        description: description.trim().length > 0 ? description : null,
        global_prompt: globalPrompt,
        overlay_prompt: overlayPrompt.trim().length > 0 ? overlayPrompt : null,
        protocol_policy_json: protocolPolicy,
        tool_policy_json: toolPolicy,
        context_policy_json: contextPolicy,
      })
      await loadState(previewProtocol, true)
      setStatusMessage(t('messages.saved'))
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : t('errors.saveFallback'))
    } finally {
      setSaving(false)
    }
  }

  const handlePublish = async () => {
    try {
      setPublishing(true)
      setError(null)
      await publishTaskPromptDraft()
      await loadState(previewProtocol, true)
      setStatusMessage(t('messages.published'))
    } catch (publishError) {
      setError(publishError instanceof Error ? publishError.message : t('errors.publishFallback'))
    } finally {
      setPublishing(false)
    }
  }

  const refreshManifest = async (nextProtocol: PreviewProtocol) => {
    setPreviewProtocol(nextProtocol)
    await loadState(nextProtocol, false)
  }

  const promptSegments = manifestPreview?.prompt_segments || []
  const toolMatrix = manifestPreview?.tool_matrix || []
  const contextSources = manifestPreview?.context_sources || []

  return (
    <SettingsPageFrame
      title={t('title')}
      description={t('description')}
      actions={
        <>
          <Button
            variant="neutral"
            size="sm"
            onClick={() => void handlePublish()}
            loading={publishing}
            disabled={saving}
          >
            {t('actions.publishDraft')}
          </Button>
          <Button
            size="sm"
            onClick={() => void handleSave()}
            loading={saving}
            disabled={publishing}
          >
            {t('actions.saveDraft')}
          </Button>
        </>
      }
    >
      {statusMessage ? (
        <Alert tone="success" density="compact" icon="status.success" title={statusMessage} />
      ) : null}
      {error ? <Alert tone="danger" density="compact" icon="status.danger" title={error} /> : null}

      <SettingsGroup padded title={t('cards.promptSource')}>
        <div className={styles.tiles}>
          <StatTile
            size="sm"
            label={t('labels.activeRevision')}
            value={revisionLabel(activeRevision, t)}
            hint={
              activeRevision
                ? activeRevision.revision_hash.slice(0, 10)
                : t('values.noActiveRevision')
            }
          />
          <StatTile
            size="sm"
            label={t('labels.previewProtocol')}
            value={t(`protocols.${previewProtocol}`)}
            hint={t('details.previewProtocol')}
          />
          <StatTile
            size="sm"
            label={t('fields.manifestStatus')}
            value={
              loading
                ? '–'
                : manifestPreview?.active_revision_id
                  ? t('states.ready')
                  : t('states.noManifest')
            }
          />
        </div>

        <Field label={t('fields.promptName')}>
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t('placeholders.promptName')}
          />
        </Field>
        <Field label={t('fields.description')}>
          <Textarea
            autoGrow
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            rows={3}
            placeholder={t('placeholders.description')}
          />
        </Field>
        <Field label={t('fields.globalPrompt')}>
          <Textarea
            autoGrow
            value={globalPrompt}
            onChange={(event) => setGlobalPrompt(event.target.value)}
            rows={12}
            placeholder={t('placeholders.globalPrompt')}
          />
        </Field>
        <Field label={t('fields.globalOverlay')}>
          <Textarea
            autoGrow
            value={overlayPrompt}
            onChange={(event) => setOverlayPrompt(event.target.value)}
            rows={6}
            placeholder={t('placeholders.globalOverlay')}
          />
        </Field>
        <Field label={t('fields.previewProtocol')}>
          <SelectControl
            value={previewProtocol}
            onChange={(value) => void refreshManifest(value as PreviewProtocol)}
            options={PREVIEW_PROTOCOLS.map((protocol) => ({
              value: protocol,
              label: t(`protocols.${protocol}`),
            }))}
          />
        </Field>
        <Field label={t('fields.protocolPolicyJson')}>
          <Textarea
            typography="code"
            value={protocolPolicyText}
            onChange={(event) => setProtocolPolicyText(event.target.value)}
            rows={10}
          />
        </Field>
        <Field label={t('fields.toolPolicyJson')}>
          <Textarea
            typography="code"
            value={toolPolicyText}
            onChange={(event) => setToolPolicyText(event.target.value)}
            rows={10}
          />
        </Field>
        <Field label={t('fields.contextPolicyJson')}>
          <Textarea
            typography="code"
            value={contextPolicyText}
            onChange={(event) => setContextPolicyText(event.target.value)}
            rows={8}
          />
        </Field>
      </SettingsGroup>

      <SettingsGroup
        padded
        title={t('cards.currentPromptPreview')}
        headerAction={
          <div className={styles.headerButtons}>
            <Button variant="neutral" size="sm" asChild>
              <Link href="/operations/runtime/sessions">{t('actions.backToRuntime')}</Link>
            </Button>
            <Button
              variant="neutral"
              size="sm"
              leadingIcon="action.refresh"
              onClick={() => void loadState(previewProtocol, false)}
            >
              {t('actions.refreshManifest')}
            </Button>
          </div>
        }
      >
        <div className={styles.tiles}>
          <StatTile
            size="sm"
            label={t('labels.finalPrompt')}
            value={t('values.characterCount', {
              count: manifestPreview?.final_prompt?.length || 0,
            })}
            hint={t('details.finalPrompt')}
          />
          <StatTile
            size="sm"
            label={t('labels.toolEntries')}
            value={toolMatrix.length}
            hint={t('details.toolEntries')}
          />
          <StatTile
            size="sm"
            label={t('labels.contextSources')}
            value={contextSources.length}
            hint={t('details.contextSources')}
          />
          <StatTile
            size="sm"
            label={t('labels.segments')}
            value={promptSegments.length}
            hint={t('details.segments')}
          />
        </div>
        <CodeBlock label={t('cards.currentPromptPreview')} maxHeight="lg" wrap>
          {manifestPreview?.final_prompt || t('values.noPromptPreview')}
        </CodeBlock>
      </SettingsGroup>

      <SettingsGroup
        padded
        title={t('cards.promptSegments')}
        headerAction={
          <Badge size="xs" icon={false}>
            {promptSegments.length}
          </Badge>
        }
      >
        {promptSegments.map((segment) => (
          <Entry
            key={`${segment.slot}-${segment.title}`}
            title={segment.title}
            origin={`${segment.slot} · ${segment.source}`}
            aside={
              <Badge size="xs" tone={segment.included ? 'success' : 'neutral'}>
                {segment.included ? t('states.included') : t('states.excluded')}
              </Badge>
            }
          >
            <span className={styles.quiet}>{segment.reason}</span>
            <CodeBlock label={segment.title} maxHeight="sm" wrap>
              {segment.text || t('values.empty')}
            </CodeBlock>
          </Entry>
        ))}
      </SettingsGroup>

      <SettingsGroup padded title={t('cards.toolInjection')}>
        <div className={styles.tiles}>
          <StatTile
            size="sm"
            label={t('toolStatuses.injected')}
            value={toolMatrix.filter((tool) => tool.status === 'injected').length}
          />
          <StatTile
            size="sm"
            label={t('toolStatuses.available')}
            value={toolMatrix.filter((tool) => tool.status === 'available').length}
          />
          <StatTile
            size="sm"
            label={t('labels.blockedExcluded')}
            value={
              toolMatrix.filter((tool) => tool.status !== 'injected' && tool.status !== 'available')
                .length
            }
          />
        </div>
        <Table appearance="quiet">
          <TableCaption visuallyHidden>{t('cards.toolInjection')}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead>{t('table.tool')}</TableHead>
              <TableHead>{t('table.category')}</TableHead>
              <TableHead>{t('table.status')}</TableHead>
              <TableHead>{t('table.reason')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {toolMatrix.map((tool) => (
              <TableRow key={tool.tool_key}>
                <TableCell>
                  <span className={styles.strong}>{tool.display_name}</span>
                  <span className={styles.quiet}>{tool.tool_key}</span>
                </TableCell>
                <TableCell>{tool.category}</TableCell>
                <TableCell>
                  <Badge
                    size="xs"
                    tone={
                      tool.status === 'injected'
                        ? 'success'
                        : tool.status === 'available'
                          ? 'info'
                          : 'neutral'
                    }
                  >
                    {{
                      injected: t('toolStatuses.injected'),
                      available: t('toolStatuses.available'),
                      blocked: t('toolStatuses.blocked'),
                      excluded: t('toolStatuses.excluded'),
                    }[tool.status] ?? tool.status}
                  </Badge>
                </TableCell>
                <TableCell>{tool.reason}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </SettingsGroup>

      <SettingsGroup padded title={t('cards.contextSources')}>
        <div className={styles.tiles}>
          <StatTile
            size="sm"
            label={t('states.included')}
            value={contextSources.filter((source) => source.included).length}
          />
          <StatTile
            size="sm"
            label={t('toolStatuses.blocked')}
            value={contextSources.filter((source) => !source.included).length}
          />
          <StatTile
            size="sm"
            label={t('labels.required')}
            value={contextSources.filter((source) => /required/i.test(source.reason)).length}
          />
        </div>
        {contextSources.map((source) => (
          <Entry
            key={source.source}
            title={source.label}
            origin={source.source}
            aside={
              <Badge size="xs" tone={source.included ? 'success' : 'neutral'}>
                {source.included ? t('states.included') : t('toolStatuses.blocked')}
              </Badge>
            }
          >
            <span className={styles.quiet}>{source.reason}</span>
          </Entry>
        ))}
      </SettingsGroup>

      <SettingsGroup padded title={t('cards.manifestJson')}>
        <CodeBlock label={t('cards.manifestJson')} maxHeight="lg">
          {JSON.stringify(manifestPreview || {}, null, 2)}
        </CodeBlock>
      </SettingsGroup>

      <SettingsGroup padded title={t('cards.revisionHistory')}>
        {(state?.revisions || []).map((revision) => (
          <Entry
            key={revision.id}
            title={revision.name}
            origin={t('values.revisionUpdated', {
              revision: revision.revision_number,
              status: revisionStatusLabel(revision.status, t),
              date: promptRevisionDate(revision.updated_at, format, t),
            })}
            aside={<code className={styles.quiet}>{revision.revision_hash.slice(0, 12)}</code>}
          >
            <span className={styles.quiet}>
              {revision.description || t('values.noDescription')}
            </span>
          </Entry>
        ))}
      </SettingsGroup>
    </SettingsPageFrame>
  )
}
