'use client'

import { SettingsPageFrame } from './shared/SettingsPageFrame'
import { ChatThinkingLiveSetting } from './ChatThinkingLiveSetting'
import { ChatStreamingSetting } from './ChatStreamingSetting'
import { useTranslations } from 'next-intl'
import { SARA_PERSONALITY_DEFAULT_PROMPT } from '@sara/contracts'

import { Fragment, useState, useEffect } from 'react'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertDialog,
  AlertDialogContent,
  Badge,
  Button,
  Field,
  Input,
  Separator,
  Skeleton,
  StateNotice,
  Textarea,
} from '@/design-system'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import {
  useSystemPrompt,
  useAIModes,
  useUpdateSystemPrompt,
  useCreateMode,
  useUpdateMode,
  useDeleteMode,
} from '@/lib/prompts-queries'
import styles from './AiSettings.module.css'

type ModeDraft = { key: string; label: string; content: string }

export function SaraPersonalitySettings() {
  const t = useTranslations('settings.saraPersonality')

  const [editingModeId, setEditingModeId] = useState<string | null>(null)
  const [modeEdits, setModeEdits] = useState<Record<string, ModeDraft>>({})
  const [deleteModeId, setDeleteModeId] = useState<string | null>(null)

  // Fetch data
  const {
    data: systemPrompt,
    isLoading: isLoadingSystemPrompt,
    error: systemPromptError,
  } = useSystemPrompt()
  const { data: modes, isLoading: isLoadingModes, error: modesError } = useAIModes()

  // Mutations
  const updateSystemPrompt = useUpdateSystemPrompt()
  const createMode = useCreateMode()
  const updateMode = useUpdateMode()
  const deleteMode = useDeleteMode()

  // Local state for system prompt
  const [systemPromptContent, setSystemPromptContent] = useState('')
  const [hasSystemPromptChanges, setHasSystemPromptChanges] = useState(false)
  const [saveMessage, setSaveMessage] = useState<{
    type: 'success' | 'error'
    text: string
  } | null>(null)

  // Update local state when data loads
  useEffect(() => {
    if (systemPrompt?.content && !hasSystemPromptChanges) {
      setSystemPromptContent(systemPrompt.content)
    }
  }, [systemPrompt?.content, hasSystemPromptChanges])

  const isLoading = isLoadingSystemPrompt || isLoadingModes

  const handleSystemPromptChange = (value: string) => {
    setSystemPromptContent(value)
    setHasSystemPromptChanges(true)
  }

  const handleSaveSystemPrompt = async () => {
    if (!systemPrompt?.id) return

    setSaveMessage(null)
    try {
      await updateSystemPrompt.mutateAsync({
        id: systemPrompt.id,
        content: systemPromptContent,
      })
      setHasSystemPromptChanges(false)
      setSaveMessage({ type: 'success', text: t('systemPromptSavedSuccessfully') })
    } catch (error) {
      console.error('Error saving system prompt:', error)
      setSaveMessage({ type: 'error', text: t('failedToSaveSystemPrompt') })
    }
  }

  const handleResetToDefault = async () => {
    setSystemPromptContent(SARA_PERSONALITY_DEFAULT_PROMPT)
    setHasSystemPromptChanges(true)
    setSaveMessage({ type: 'success', text: t('resetToDefaultClickSaveToApplyChanges') })
  }

  const handleAddMode = () => {
    const newModeId = 'new-' + Date.now()
    setModeEdits({
      ...modeEdits,
      [newModeId]: {
        key: '',
        label: '',
        content: '',
      },
    })
    setEditingModeId(newModeId)
  }

  const handleModeEditChange = (
    modeId: string,
    field: 'key' | 'label' | 'content',
    value: string
  ) => {
    setModeEdits({
      ...modeEdits,
      [modeId]: {
        ...modeEdits[modeId],
        [field]: value,
      },
    })
  }

  const handleSaveMode = async (modeId: string) => {
    const edits = modeEdits[modeId]
    if (!edits) return

    setSaveMessage(null)

    try {
      if (modeId.startsWith('new-')) {
        // Create new mode
        await createMode.mutateAsync({
          key: edits.key,
          label: edits.label,
          content: edits.content || undefined,
        })
        setSaveMessage({ type: 'success', text: t('modeCreatedSuccessfully') })
      } else {
        // Update existing mode
        await updateMode.mutateAsync({
          id: modeId,
          data: edits,
        })
        setSaveMessage({ type: 'success', text: t('modeSavedSuccessfully') })
      }

      // Clear edits for this mode
      const newEdits = { ...modeEdits }
      delete newEdits[modeId]
      setModeEdits(newEdits)
      setEditingModeId(null)
    } catch (error) {
      console.error('Error saving mode:', error)
      setSaveMessage({ type: 'error', text: t('failedToSaveMode') })
    }
  }

  const handleDeleteMode = async (modeId: string) => {
    setSaveMessage(null)

    try {
      await deleteMode.mutateAsync(modeId)
      setSaveMessage({ type: 'success', text: t('modeDeletedSuccessfully') })
    } catch (error) {
      console.error('Error deleting mode:', error)
      setSaveMessage({ type: 'error', text: t('failedToDeleteMode') })
    }
  }

  const handleCancelModeEdit = (modeId: string) => {
    const newEdits = { ...modeEdits }
    delete newEdits[modeId]
    setModeEdits(newEdits)
    setEditingModeId(null)
  }

  const getModeData = (modeId: string) => {
    if (modeId.startsWith('new-')) {
      return modeEdits[modeId] || { key: '', label: '', content: '' }
    }
    const mode = modes?.find((m) => m.id === modeId)
    const edits = modeEdits[modeId]
    return {
      key: edits?.key ?? mode?.key ?? '',
      label: edits?.label ?? mode?.label ?? '',
      content: edits?.content ?? mode?.content ?? '',
    }
  }

  const modeFields = (modeId: string, mode: ModeDraft, idPrefix: string, disabled: boolean) => (
    <>
      <Field
        label={t('modeKeySlug')}
        description={t('lowercaseAlphanumericWithDashesUnderscoresOnly')}
      >
        <Input
          size="sm"
          id={`${idPrefix}mode-key-${modeId}`}
          value={mode.key}
          onChange={(e) => handleModeEditChange(modeId, 'key', e.target.value)}
          placeholder={t('eGCreative')}
          disabled={disabled}
        />
      </Field>
      <Field label={t('modeLabel')}>
        <Input
          size="sm"
          id={`${idPrefix}mode-label-${modeId}`}
          value={mode.label}
          onChange={(e) => handleModeEditChange(modeId, 'label', e.target.value)}
          placeholder={t('eGCreativeMode')}
          disabled={disabled}
        />
      </Field>
      <Field label={t('modePrompt')}>
        <Textarea
          typography="code"
          id={`${idPrefix}mode-content-${modeId}`}
          value={mode.content}
          onChange={(e) => handleModeEditChange(modeId, 'content', e.target.value)}
          rows={8}
          placeholder={t('enterThePromptForThisMode')}
          disabled={disabled}
        />
      </Field>
    </>
  )

  if (isLoading) {
    return (
      <SettingsPageFrame
        title={t('saraPersonality')}
        description={t('customizeHowSaraRespondsAndBehaves')}
      >
        <SettingsGroup
        padded
        title={t('systemPrompt')}
      >
          <Skeleton size="lg" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </SettingsGroup>
        <SettingsGroup
        padded
        title={t('aiModes')}
      >
          <Skeleton size="lg" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </SettingsGroup>
      </SettingsPageFrame>
    )
  }

  if (systemPromptError || modesError) {
    return (
      <Alert
        tone="danger"
        icon="status.error"
        description={t('failedToLoadSaraPersonalitySettingsPleaseTryAgainLater')}
      />
    )
  }

  const newModeIds = Object.keys(modeEdits).filter((id) => id.startsWith('new-'))
  const hasModes = Boolean(modes?.length) || newModeIds.length > 0

  return (
    <SettingsPageFrame
      title={t('saraPersonality')}
      description={t('customizeHowSaraRespondsAndBehaves')}
    >

      <div className={styles.stack}>
        <ChatThinkingLiveSetting />
        <ChatStreamingSetting />
      </div>

      {saveMessage && (
        <Alert
          role="alert"
          tone={saveMessage.type === 'error' ? 'danger' : 'info'}
          icon={saveMessage.type === 'error' ? 'status.error' : 'status.info'}
          description={saveMessage.text}
        />
      )}

      {/* System Prompt Section */}
      <SettingsGroup
        padded
        title={<label htmlFor="system-prompt">{t('systemPrompt')}</label>}
        description={t('theBaseSystemPromptThatDefinesSaraSCoreBehaviorAndPersonality')}
        wrapDescription
      >
        <div className={styles.stackTight}>
          <Textarea
            typography="code"
            id="system-prompt"
            aria-describedby="system-prompt-length"
            value={systemPromptContent}
            onChange={(e) => handleSystemPromptChange(e.target.value)}
            rows={12}
            placeholder={t('enterTheBaseSystemPromptForSara')}
          />
          <p id="system-prompt-length" className={styles.help}>
            {systemPromptContent.length} {t('characters')}
          </p>
        </div>
        <div className={styles.formActions}>
          <Button
            variant="neutral"
            size="sm"
            leadingIcon="action.undo"
            onClick={handleResetToDefault}
            disabled={updateSystemPrompt.isPending}
          >
            {t('resetToDefault')}
          </Button>
          <Button
            size="sm"
            leadingIcon="action.save"
            onClick={handleSaveSystemPrompt}
            disabled={!hasSystemPromptChanges}
            loading={updateSystemPrompt.isPending}
          >
            {t('saveSystemPrompt')}
          </Button>
        </div>
      </SettingsGroup>

      {/* AI Modes Section */}
      <SettingsGroup
        padded
        title={t('aiModes')}
        description={t('differentBehaviorModesThatSaraCanUseEGBrainstormingResearch')}
        headerAction={
          <Button
            variant="secondary"
            size="sm"
            leadingIcon="action.create"
            onClick={handleAddMode}
            disabled={createMode.isPending}
          >
            {t('addMode')}
          </Button>
        }
        wrapDescription
      >
        {hasModes ? (
          <Accordion type="multiple" variant="plain">
            {(modes || []).map((mode, index) => {
              const modeData = getModeData(mode.id)
              const isEditing = editingModeId === mode.id
              const hasChanges = modeEdits[mode.id] !== undefined

              return (
                <Fragment key={mode.id}>
                  {index > 0 ? <Separator /> : null}
                  <AccordionItem value={mode.id}>
                    <AccordionTrigger
                      description={`/${modeData.key}`}
                      aside={
                        hasChanges ? (
                          <Badge size="xs" tone="warning">
                            {t('unsaved')}
                          </Badge>
                        ) : undefined
                      }
                    >
                      {modeData.label}
                    </AccordionTrigger>
                    <AccordionContent>
                      <div className={styles.stackWide}>
                        {modeFields(mode.id, modeData, '', !isEditing)}
                        <div className={styles.between}>
                          <div className={styles.actionsStart}>
                            {!isEditing ? (
                              <Button
                                variant="neutral"
                                size="sm"
                                onClick={() => setEditingModeId(mode.id)}
                              >
                                {t('editMode')}
                              </Button>
                            ) : (
                              <>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => handleCancelModeEdit(mode.id)}
                                >
                                  {t('cancel')}
                                </Button>
                                <Button
                                  size="sm"
                                  onClick={() => handleSaveMode(mode.id)}
                                  disabled={!modeData.key || !modeData.label}
                                  loading={updateMode.isPending}
                                >
                                  {t('saveMode')}
                                </Button>
                              </>
                            )}
                          </div>
                          <Button
                            variant="danger"
                            size="sm"
                            leadingIcon="action.delete"
                            onClick={() => setDeleteModeId(mode.id)}
                            disabled={deleteMode.isPending}
                          >
                            {t('delete')}
                          </Button>
                        </div>
                      </div>
                    </AccordionContent>
                  </AccordionItem>
                </Fragment>
              )
            })}

            {/* New mode being created */}
            {newModeIds.map((newModeId, index) => {
              const modeData = getModeData(newModeId)

              return (
                <Fragment key={newModeId}>
                  {index > 0 || modes?.length ? <Separator /> : null}
                  <AccordionItem value={newModeId}>
                    <AccordionTrigger
                      aside={
                        <Badge size="xs" icon={false}>
                          {t('newMode')}
                        </Badge>
                      }
                    >
                      {modeData.label || t('untitled')}
                    </AccordionTrigger>
                    <AccordionContent>
                      <div className={styles.stackWide}>
                        {modeFields(newModeId, modeData, 'new-', false)}
                        <div className={styles.actionsStart}>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => handleCancelModeEdit(newModeId)}
                          >
                            {t('cancel')}
                          </Button>
                          <Button
                            size="sm"
                            onClick={() => handleSaveMode(newModeId)}
                            disabled={!modeData.key || !modeData.label}
                            loading={createMode.isPending}
                          >
                            {t('createMode')}
                          </Button>
                        </div>
                      </div>
                    </AccordionContent>
                  </AccordionItem>
                </Fragment>
              )
            })}
          </Accordion>
        ) : (
          <StateNotice
            kind="empty"
            message={t('noAiModesConfiguredYetClickAddModeToCreateOne')}
          />
        )}
      </SettingsGroup>

      <AlertDialog
        open={deleteModeId !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteModeId(null)
        }}
      >
        <AlertDialogContent
          title={t('delete')}
          description={t('areYouSureYouWantToDeleteThisMode')}
          cancelLabel={t('cancel')}
          confirmLabel={t('delete')}
          onConfirm={() => {
            if (deleteModeId) void handleDeleteMode(deleteModeId)
          }}
        />
      </AlertDialog>
    </SettingsPageFrame>
  )
}
