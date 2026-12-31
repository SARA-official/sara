'use client'

import { useTranslations } from 'next-intl'

import { useEffect, useState } from 'react'

import {
  Alert,
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  cn,
} from '@/design-system'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import {
  updateSemanticMemorySettings,
  type SemanticMemoryEffectiveSettingsResponse,
  type SemanticMemorySourceSettings,
} from '@/lib/api/settings-semantic-memory'
import styles from '../AiSettings.module.css'
import { SettingRow } from '../SettingRow'

interface SemanticMemorySettingsEditorProps {
  settings: SemanticMemoryEffectiveSettingsResponse
  onSaved: (settings: SemanticMemoryEffectiveSettingsResponse) => void
  saveSettings?: typeof updateSemanticMemorySettings
}

function dateInputValue(value: string | null): string {
  return value ? value.slice(0, 10) : ''
}

function dateSettingValue(value: string): string | null {
  return value ? `${value}T00:00:00.000Z` : null
}

/** Mirrors `defaultExcludedContainers` in packages/contracts/src/semantic-memory-settings.ts. */
const MAX_EXCLUDED_CONTAINERS = 32
const MAX_EXCLUDED_CONTAINER_LENGTH = 100

interface ParsedContainers {
  /** Every distinct, trimmed entry the owner typed. Never shortened. */
  containers: string[]
  /** Entries typed more than once; they are stored once. */
  duplicates: string[]
  /** Entries longer than the server accepts. */
  tooLong: string[]
}

function parseContainers(value: string): ParsedContainers {
  const containers: string[] = []
  const duplicates: string[] = []
  const seen = new Set<string>()
  for (const item of value.split(',')) {
    const trimmed = item.trim()
    if (!trimmed) continue
    if (seen.has(trimmed)) {
      if (!duplicates.includes(trimmed)) duplicates.push(trimmed)
      continue
    }
    seen.add(trimmed)
    containers.push(trimmed)
  }
  return {
    containers,
    duplicates,
    tooLong: containers.filter((item) => item.length > MAX_EXCLUDED_CONTAINER_LENGTH),
  }
}

function editableSettings(
  settings: SemanticMemoryEffectiveSettingsResponse
): SemanticMemorySourceSettings {
  return settings.requested_settings ?? settings.effective_settings
}

export function SemanticMemorySettingsEditor({
  settings,
  onSaved,
  saveSettings = updateSemanticMemorySettings,
}: SemanticMemorySettingsEditorProps) {
  const t = useTranslations('settings.semanticMemoryPresentation')

  const [draft, setDraft] = useState<SemanticMemorySourceSettings>(() =>
    structuredClone(editableSettings(settings))
  )
  const [containersText, setContainersText] = useState(() =>
    editableSettings(settings).email.defaultExcludedContainers.join(', ')
  )
  const [mailPermission, setMailPermission] = useState(settings.mail_processing_permission?.allowed ?? false)
  useEffect(() => { setMailPermission(settings.mail_processing_permission?.allowed ?? false) }, [settings.mail_processing_permission?.allowed])
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)

  // Runtime progress may refresh while the owner edits. Only a changed settings value resets the draft.
  const editableValue = JSON.stringify(editableSettings(settings))
  useEffect(() => {
    const next = JSON.parse(editableValue) as SemanticMemorySourceSettings
    setDraft(next)
    setContainersText(next.email.defaultExcludedContainers.join(', '))
  }, [editableValue])

  const parsedContainers = parseContainers(containersText)
  const tooManyContainers = parsedContainers.containers.length > MAX_EXCLUDED_CONTAINERS
  const containersBlocked = tooManyContainers || parsedContainers.tooLong.length > 0

  const save = async () => {
    // Nothing is cut to fit: an entry list the server would reject is not sent at all.
    if (containersBlocked) return
    setSaving(true)
    setMessage(null)
    try {
      const updated = await saveSettings({
        expectedRevision: settings.revision ?? 0,
        ...(settings.mail_processing_permission?.editable && mailPermission !== settings.mail_processing_permission.allowed
          ? { mailProcessingPermission: { allowed: mailPermission, expected_revision: settings.mail_processing_permission.revision ?? 0 } } : {}),
        value: {
          ...draft,
          email: { ...draft.email, defaultExcludedContainers: parsedContainers.containers },
        },
        idempotencyKey: crypto.randomUUID(),
      })
      onSaved(updated)
      setMessage({ kind: 'success', text: t('requestedSourceSettingsSaved') })
    } catch (error) {
      setMessage({
        kind: 'error',
        text: error instanceof Error ? error.message : t('unableToUpdateSemanticMemorySettings'),
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsGroup
        padded
        title={t('requestedSourceSettings')}
        description={t(
        'theseTenantWideSettingsControlFutureSourceAdmissionSavingThemDoesNotActivateTheSemanticMemoryRuntime'
      )}
        wrapDescription
      >
      {message ? (
        <Alert
          role="alert"
          tone={message.kind === 'error' ? 'danger' : 'success'}
          icon={message.kind === 'error' ? 'status.error' : 'status.success'}
          description={message.text}
        />
      ) : null}

      <div className={styles.sections}>
        <section className={styles.section}>
          <div className={styles.rows}>
            {settings.mail_processing_permission ? (
              <SettingRow
                label={t('mailProcessingPermission')}
                htmlFor="semantic-memory-mail-permission"
                help={
                  t('mailProcessingPermissionHint')
                }
                compact
              >
                <Switch flush id="semantic-memory-mail-permission" checked={mailPermission}
                  disabled={!settings.mail_processing_permission.editable || saving}
                  onCheckedChange={setMailPermission} />
              </SettingRow>
            ) : null}
            <SettingRow
              label={t('semanticMemorySources')}
              htmlFor="semantic-memory-enabled"
              help={
                t('masterRequestedSourcePolicySwitch')
              }
              compact
            >
              <Switch
                flush
                id="semantic-memory-enabled"
                checked={draft.enabled}
                onCheckedChange={(enabled) => setDraft((current) => ({ ...current, enabled }))}
              />
            </SettingRow>
          </div>
        </section>

        <section className={styles.section}>
          <div className={styles.rows}>
            <SettingRow
              label={t('chatSource')}
              htmlFor="semantic-chat-enabled"
              help={
                t('admitCompletedChatTurns')
              }
              compact
            >
              <Switch
                flush
                id="semantic-chat-enabled"
                checked={draft.chat.enabled}
                onCheckedChange={(enabled) =>
                  setDraft((current) => ({
                    ...current,
                    chat: { ...current.chat, enabled },
                  }))
                }
              />
            </SettingRow>
            <SettingRow
              label={t('processAfterTerminalReply')}
              htmlFor="semantic-chat-post-terminal"
              compact
            >
              <Switch
                flush
                id="semantic-chat-post-terminal"
                checked={draft.chat.postTerminalProcessing}
                onCheckedChange={(postTerminalProcessing) =>
                  setDraft((current) => ({
                    ...current,
                    chat: { ...current.chat, postTerminalProcessing },
                  }))
                }
              />
            </SettingRow>
            <SettingRow
              label={t('nextTurnFreshnessWaitMs')}
              htmlFor="semantic-chat-wait"
            >
              <Input
                size="sm"
                id="semantic-chat-wait"
                type="number"
                min={0}
                max={30_000}
                value={draft.chat.nextTurnWaitMs}
                onChange={(event) =>
                  setDraft((current) => ({
                    ...current,
                    chat: {
                      ...current.chat,
                      nextTurnWaitMs: Math.max(
                        0,
                        Math.min(30_000, Number(event.target.value) || 0)
                      ),
                    },
                  }))
                }
              />
            </SettingRow>
          </div>
        </section>

        <section className={styles.section}>
          <div className={styles.rows}>
            <SettingRow
              label={t('emailSource')}
              htmlFor="semantic-email-enabled"
              help={
                t(draft.enabled && draft.email.enabled ? 'enabled' : 'disabled')
              }
              compact
            >
              <Switch
                flush
                id="semantic-email-enabled"
                checked={draft.email.enabled}
                onCheckedChange={(enabled) =>
                  setDraft((current) => ({
                    ...current,
                    email: { ...current.email, enabled },
                  }))
                }
              />
            </SettingRow>
            <SettingRow
              label={t('includeThreadContext')}
              htmlFor="semantic-email-threads"
              compact
            >
              <Switch
                flush
                id="semantic-email-threads"
                checked={draft.email.includeThreadContext}
                onCheckedChange={(includeThreadContext) =>
                  setDraft((current) => ({
                    ...current,
                    email: { ...current.email, includeThreadContext },
                  }))
                }
              />
            </SettingRow>
            <SettingRow
              label={t('includeAttachments')}
              htmlFor="semantic-email-attachments"
              compact
            >
              <Switch
                flush
                id="semantic-email-attachments"
                checked={draft.email.includeAttachments}
                onCheckedChange={(includeAttachments) =>
                  setDraft((current) => ({
                    ...current,
                    email: { ...current.email, includeAttachments },
                  }))
                }
              />
            </SettingRow>
            <SettingRow
              label={t('historyStarts')}
              htmlFor="semantic-email-history"
              help={
                <span id="semantic-email-history-hint">{t('historyStartsWindowHint')}</span>
              }
            >
              <Input
                size="sm"
                id="semantic-email-history"
                aria-describedby="semantic-email-history-hint"
                type="date"
                value={dateInputValue(draft.email.defaultHistoryStartAt)}
                onChange={(event) =>
                  setDraft((current) => ({
                    ...current,
                    email: {
                      ...current.email,
                      defaultHistoryStartAt: dateSettingValue(event.target.value),
                    },
                  }))
                }
              />
            </SettingRow>
            <SettingRow
              label={t('processingPolicy_cd5aa9')}
              htmlFor="semantic-email-policy"
            >
              <Select
                value={draft.email.defaultProcessingPolicy}
                onValueChange={(defaultProcessingPolicy) =>
                  setDraft((current) => ({
                    ...current,
                    email: {
                      ...current.email,
                      defaultProcessingPolicy:
                        defaultProcessingPolicy as SemanticMemorySourceSettings['email']['defaultProcessingPolicy'],
                    },
                  }))
                }
              >
                <SelectTrigger fill size="sm" id="semantic-email-policy">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="deterministic_only">{t('deterministicOnly')}</SelectItem>
                  <SelectItem value="local_only">{t('localOnly')}</SelectItem>
                  <SelectItem value="remote_allowed">{t('remoteAllowed')}</SelectItem>
                </SelectContent>
              </Select>
            </SettingRow>
            <SettingRow
              label={t('defaultExcludedContainers')}
              htmlFor="semantic-email-exclusions"
              help={
                <p>
                  {t(
                    'commaSeparatedDefaultsAccountAndFolderRulesAreManagedInTheSourceRuleEditorAddedByTheNextF2Slice'
                  )}
                </p>
              }
            >
              <Input
                size="sm"
                id="semantic-email-exclusions"
                value={containersText}
                onChange={(event) => setContainersText(event.target.value)}
                aria-invalid={containersBlocked}
                aria-describedby="semantic-email-exclusions-status"
                placeholder="spam, trash, junk"
              />
              <div id="semantic-email-exclusions-status" className={styles.stackTight}>
                {tooManyContainers ? (
                  <p role="alert" className={cn(styles.help, styles.danger)}>
                    {t('excludedContainersTooMany', {
                      count: parsedContainers.containers.length,
                      limit: MAX_EXCLUDED_CONTAINERS,
                      excess: parsedContainers.containers.length - MAX_EXCLUDED_CONTAINERS,
                    })}
                  </p>
                ) : null}
                {parsedContainers.tooLong.length > 0 ? (
                  <p role="alert" className={cn(styles.help, styles.danger)}>
                    {t('excludedContainersTooLong', {
                      limit: MAX_EXCLUDED_CONTAINER_LENGTH,
                      names: parsedContainers.tooLong.join(', '),
                    })}
                  </p>
                ) : null}
                {!containersBlocked ? (
                  <p className={styles.help}>
                    {t('excludedContainersCount', {
                      count: parsedContainers.containers.length,
                      limit: MAX_EXCLUDED_CONTAINERS,
                    })}
                  </p>
                ) : null}
                {parsedContainers.duplicates.length > 0 ? (
                  <p className={styles.help}>
                    {t('excludedContainersDuplicates', {
                      names: parsedContainers.duplicates.join(', '),
                    })}
                  </p>
                ) : null}
              </div>
            </SettingRow>
          </div>
        </section>

        <section className={styles.section}>
          <div className={styles.rows}>
            <SettingRow
              label={t('reprocessMaterialProfileChanges')}
              htmlFor="semantic-auto-reprocess"
              compact
            >
              <Switch
                flush
                id="semantic-auto-reprocess"
                checked={draft.processing.autoReprocessOnMaterialProfileChange}
                onCheckedChange={(autoReprocessOnMaterialProfileChange) =>
                  setDraft((current) => ({
                    ...current,
                    processing: { ...current.processing, autoReprocessOnMaterialProfileChange },
                  }))
                }
              />
            </SettingRow>
            <SettingRow
              label={t('retryRetryableFailures')}
              htmlFor="semantic-retry-failed"
              compact
            >
              <Switch
                flush
                id="semantic-retry-failed"
                checked={draft.processing.retryFailedRetryable}
                onCheckedChange={(retryFailedRetryable) =>
                  setDraft((current) => ({
                    ...current,
                    processing: { ...current.processing, retryFailedRetryable },
                  }))
                }
              />
            </SettingRow>
          </div>
        </section>
      </div>
      <div className={styles.actions}>
          <Button
            size="sm"
            leadingIcon="action.save"
            disabled={containersBlocked}
            loading={saving}
            onClick={() => void save()}
          >
            {t('saveRequestedSettings')}
          </Button>
        </div>
</SettingsGroup>
  )
}
