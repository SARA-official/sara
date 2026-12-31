'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'

import {
  Alert,
  AlertDialog,
  Badge,
  AlertDialogContent,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogFooter,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  Label,
  SaraIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Textarea,
} from '@/design-system'
import {
  BoardCreateApiRequestError,
  BoardSettingsApiRequestError,
  createBoard,
  readBoardScopeTargetOptions,
  readBoardSettings,
  previewBoardScopes,
  readBoardTypeChoices,
  replaceBoardScopes,
  updateBoardSettings,
  type BoardDirectoryEntry,
  type BoardScopeMode,
  type BoardScopePreview,
  type BoardScopeTargetOptions,
  type BoardScopeType,
  type BoardSettings,
  type BoardSettingsFailureKind,
  type BoardSettingsScope,
  type BoardSettingsScopeInput,
  type BoardTypeChoice,
} from '@/lib/api/boards'
import { readBoardRecordCount } from '@/lib/api/board-query'
import {
  listBoardManualEntries,
  removeBoardManualEntry,
  type BoardManualEntry,
} from '@/lib/api/task-board-memberships'
import { taskKeys } from '@/features/tasks/model/query-keys'

import styles from './BoardContentDialog.module.css'

/** The native Task default has no entity-type id; Select items cannot carry an empty value. */
const TASK_TYPE_VALUE = 'task'
const TASK_ENTITY_TYPE_KEY = 'task'

export interface BoardContentDialogProps {
  /** `create` makes a new Board; `settings` edits the Board named by `boardId`. One window for both. */
  readonly template?: { name: string; phases: string }
  readonly directoryOptions?: React.ReactNode
  readonly appearanceChanged?: boolean
  readonly onDirectorySave?: (id: string) => void
  readonly mode: 'create' | 'settings'
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly boardId?: string
  readonly primaryTypeName?: string | null
  readonly onCreated?: (board: BoardDirectoryEntry) => void
  readonly onManageFields?: () => void
  readonly onScopesChanged?: () => void
  readonly onArchived?: () => void
  /** Number of fields shown in the "Felder verwalten" row; the row omits the value when absent. */
  readonly fieldCount?: number
}

interface RuleDraft extends BoardSettingsScopeInput {
  readonly key: string
}

function failureKind(error: unknown): BoardSettingsFailureKind {
  if (error instanceof BoardSettingsApiRequestError || error instanceof BoardCreateApiRequestError) {
    return error.kind
  }
  return 'server'
}

function draftsFromBoard(board: BoardSettings): RuleDraft[] {
  return board.scopes.map((scope: BoardSettingsScope) => ({
    key: scope.id,
    scopeType: scope.scopeType,
    scopeObjectId: scope.scopeObjectId,
    mode: scope.mode,
    includeDescendants: scope.includeDescendants,
    isDefaultCreationContext: scope.isDefaultCreationContext,
    sortOrder: scope.sortOrder,
  }))
}

function draftsMatch(board: BoardSettings, drafts: readonly RuleDraft[]): boolean {
  if (board.scopes.length !== drafts.length) return false
  return board.scopes.every((scope, index) => {
    const draft = drafts[index]
    return (
      draft !== undefined &&
      scope.scopeType === draft.scopeType &&
      scope.scopeObjectId === draft.scopeObjectId &&
      scope.mode === draft.mode &&
      scope.includeDescendants === draft.includeDescendants &&
      scope.isDefaultCreationContext === draft.isDefaultCreationContext
    )
  })
}

function hasDuplicateOrEmptyTarget(drafts: readonly RuleDraft[]): boolean {
  const seen = new Set<string>()
  for (const draft of drafts) {
    const key = `${draft.scopeType}:${draft.scopeObjectId}`
    if (!draft.scopeObjectId || seen.has(key)) return true
    seen.add(key)
  }
  return false
}

export function BoardContentDialog({
  mode,
  open,
  onOpenChange,
  boardId,
  primaryTypeName = null,
  onCreated,
  template, directoryOptions, appearanceChanged, onDirectorySave,
  onManageFields,
  onScopesChanged,
  fieldCount,
}: BoardContentDialogProps) {
  const t = useTranslations('boards.content')
  const queryClient = useQueryClient()
  const id = useId()
  const keyCounter = useRef(0)
  const isSettings = mode === 'settings' && Boolean(boardId)

  const directoryT = useTranslations('boards.directory')
  const [phaseText, setPhaseText] = useState(template?.phases ?? '')
  const phases = phaseText.split(',').map(value => value.trim()).filter(Boolean)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [typeValue, setTypeValue] = useState(TASK_TYPE_VALUE)
  const customPhases = !!template && !isSettings && typeValue === TASK_TYPE_VALUE
  const phasesValid = !customPhases || (phases.length > 0 && new Set(phases.map(label => label.toLowerCase())).size === phases.length)
  const [rules, setRules] = useState<RuleDraft[]>([])
  const [board, setBoard] = useState<BoardSettings | null>(null)
  const [boardState, setBoardState] = useState<'loading' | 'loaded' | 'error'>('loading')
  const [types, setTypes] = useState<BoardTypeChoice[]>([])
  const [typesState, setTypesState] = useState<'loading' | 'loaded' | 'error'>('loading')
  const [targets, setTargets] = useState<BoardScopeTargetOptions | null>(null)
  const [targetsState, setTargetsState] = useState<'loading' | 'loaded' | 'error'>('loading')
  const [boardCount, setBoardCount] = useState<number | null>(null)
  const [manualEntries, setManualEntries] = useState<BoardManualEntry[] | null>(null)
  const [manualOpen, setManualOpen] = useState(false)
  const [manualBusy, setManualBusy] = useState<string | null>(null)
  const [manualError, setManualError] = useState(false)
  const [manualAttempt, setManualAttempt] = useState(0)
  const [preview, setPreview] = useState<BoardScopePreview | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<BoardSettingsFailureKind | null>(null)
  const [discardOpen, setDiscardOpen] = useState(false)

  // Reset the form every time the window opens.
  useEffect(() => {
    if (!open) return
    setName('')
    setDescription('')
    setPhaseText(template?.phases ?? '')
    setTypeValue(TASK_TYPE_VALUE)
    setRules([])
    setBoard(null)
    setBoardCount(null)
    setManualEntries(null)
    setManualOpen(false)
    setManualError(false)
    setPreview(null)
    setError(null)
  }, [open, boardId, mode, template?.phases])

  // Type choices and rule targets: both are read-only reads of existing Core routes.
  useEffect(() => {
    if (!open) return
    let active = true
    setTypesState('loading')
    setTargetsState('loading')
    readBoardTypeChoices()
      .then((choices) => {
        if (!active) return
        setTypes(choices)
        setTypesState('loaded')
      })
      .catch(() => {
        if (!active) return
        setTypes([])
        setTypesState('error')
      })
    readBoardScopeTargetOptions()
      .then((options) => {
        if (!active) return
        setTargets(options)
        setTargetsState('loaded')
      })
      .catch(() => {
        if (!active) return
        setTargets(null)
        setTargetsState('error')
      })
    return () => {
      active = false
    }
  }, [open, loadAttempt])

  // Settings: the Board itself.
  useEffect(() => {
    if (!open || !isSettings || !boardId) return
    const controller = new AbortController()
    setBoardState('loading')
    readBoardSettings(boardId, { signal: controller.signal })
      .then((loaded) => {
        if (controller.signal.aborted) return
        setBoard(loaded)
        setName(loaded.name)
        setDescription(loaded.description ?? '')
        setTypeValue(loaded.primaryEntityTypeId ?? TASK_TYPE_VALUE)
        setRules(draftsFromBoard(loaded))
        setBoardState('loaded')
      })
      .catch(() => {
        if (!controller.signal.aborted) setBoardState('error')
      })
    return () => controller.abort()
  }, [open, isSettings, boardId, loadAttempt])

  // Settings: live counts. Each is exact or absent; nothing is estimated.
  const boardTypeKey =
    board === null
      ? null
      : board.primaryEntityTypeId === null
        ? TASK_ENTITY_TYPE_KEY
        : (types.find((type) => type.id === board.primaryEntityTypeId)?.key ?? null)
  useEffect(() => {
    if (!open || !isSettings || !boardId || boardTypeKey === null) return
    let active = true
    readBoardRecordCount(boardTypeKey, boardId)
      .then((count) => {
        if (active) setBoardCount(count)
      })
      .catch(() => {
        if (active) setBoardCount(null)
      })
    return () => {
      active = false
    }
  }, [open, isSettings, boardId, boardTypeKey])
  useEffect(() => {
    if (!open || !isSettings || !boardId) return
    let active = true
    listBoardManualEntries(boardId)
      .then((entries) => {
        if (active) setManualEntries(entries)
      })
      .catch(() => {
        if (active) setManualEntries(null)
      })
    return () => {
      active = false
    }
  }, [open, isSettings, boardId, manualAttempt])

  async function removeManual(entry: BoardManualEntry) {
    if (!boardId || manualBusy) return
    setManualBusy(entry.membershipId)
    setManualError(false)
    try {
      await removeBoardManualEntry(boardId, entry)
      setManualAttempt((value) => value + 1)
      void queryClient.invalidateQueries({ queryKey: taskKeys.boards() })
      void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
      onScopesChanged?.()
    } catch {
      setManualError(true)
    } finally {
      setManualBusy(null)
    }
  }

  const generalDirty =
    board !== null &&
    (name.trim() !== board.name || description.trim() !== (board.description ?? ''))
  const rulesDirty = board !== null && !draftsMatch(board, rules)
  const dirty = isSettings && (generalDirty || rulesDirty)
  const defaultCount = rules.filter((rule) => rule.isDefaultCreationContext).length
  const rulesValid =
    rules.length <= 100 &&
    defaultCount <= 1 &&
    !hasDuplicateOrEmptyTarget(rules) &&
    rules.every((rule) => rule.mode === 'include' || !rule.isDefaultCreationContext)
  const busy = pending
  // Debounced preview of what the changed rules do to the entries. Hidden when the call fails.
  useEffect(() => {
    setPreview(null)
    if (!open || !isSettings || !boardId || !rulesDirty || !rulesValid) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      previewBoardScopes(boardId, rules, controller.signal)
        .then((result) => {
          if (!controller.signal.aborted) setPreview(result)
        })
        .catch(() => {
          if (!controller.signal.aborted) setPreview(null)
        })
    }, 400)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [open, isSettings, boardId, rulesDirty, rulesValid, rules])
  const ready = isSettings ? boardState === 'loaded' : true
  const canSubmit =
    ready && phasesValid && name.trim().length > 0 && rulesValid && !busy && (!isSettings || dirty || !!appearanceChanged)

  const selectedType = types.find((type) => type.id === typeValue) ?? null
  const typeName = isSettings
    ? (primaryTypeName ?? selectedType?.name ?? t('taskType'))
    : (selectedType?.name ?? t('taskType'))

  function targetChoices(scopeType: BoardScopeType) {
    if (!targets) return []
    return scopeType === 'initiative'
      ? targets.initiatives.map((target) => ({ id: target.id, label: target.name }))
      : targets.goals.map((target) => ({
          id: target.id,
          label: `${target.title}, ${target.initiativeName}`,
        }))
  }

  function updateRule(key: string, patch: Partial<RuleDraft>) {
    setRules((current) =>
      current.map((rule) => {
        if (rule.key !== key) return rule
        const next = { ...rule, ...patch }
        if (next.mode !== 'include') next.isDefaultCreationContext = false
        return next
      })
    )
    setError(null)
  }

  function addRule(scopeType: BoardScopeType) {
    keyCounter.current += 1
    setRules((current) => [
      ...current,
      {
        key: `new-rule-${keyCounter.current}`,
        scopeType,
        scopeObjectId: '',
        mode: 'include',
        includeDescendants: false,
        isDefaultCreationContext: false,
        sortOrder: current.length,
      },
    ])
    setError(null)
  }

  function ruleInputs(): BoardSettingsScopeInput[] {
    return rules.map((rule, index) => ({
      scopeType: rule.scopeType,
      scopeObjectId: rule.scopeObjectId,
      mode: rule.mode,
      includeDescendants: rule.includeDescendants,
      isDefaultCreationContext: rule.isDefaultCreationContext,
      sortOrder: index,
    }))
  }

  function requestClose() {
    if (busy) return
    if (dirty) {
      setDiscardOpen(true)
      return
    }
    onOpenChange(false)
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSubmit) return
    setPending(true)
    setError(null)
    try {
      if (isSettings && boardId) {
        if (generalDirty) await updateBoardSettings(boardId, { name, description })
        if (rulesDirty) await replaceBoardScopes(boardId, ruleInputs())
        void queryClient.invalidateQueries({ queryKey: taskKeys.boards() })
        if (rulesDirty) void queryClient.invalidateQueries({ queryKey: taskKeys.lists() })
        onDirectorySave?.(boardId)
        onScopesChanged?.()
        onOpenChange(false)
      } else {
        const created = await createBoard({
          name,
          description,
          ...(typeValue !== TASK_TYPE_VALUE ? { primaryEntityTypeId: typeValue } : {}),
          scopes: ruleInputs(),
        })
        if (customPhases) {
          try {
            const { createTemplateView } = await import('./createTemplateView')
            await createTemplateView(created.id, directoryT('phase'), phases)
          } catch {
            const { toast } = await import('@/lib/toast')
            toast.error({ title: directoryT('partial') })
          }
        }
        onDirectorySave?.(created.id)
        onCreated?.(created)
        onOpenChange(false)
      }
    } catch (cause) {
      setError(failureKind(cause))
    } finally {
      setPending(false)
    }
  }

  function manageFields() {
    onOpenChange(false)
    if (onManageFields) window.setTimeout(onManageFields, 0)
  }

  const loadFailed =
    (isSettings && boardState === 'error') || typesState === 'error' || targetsState === 'error'

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}>
        <DialogContent
          title={isSettings ? t('settings.title') : (template?.name ?? t('create.title'))}
          description={isSettings ? t('settings.description') : t('create.description')}
          closeLabel={t('close')}
        >
          <form className={styles.form} onSubmit={(event) => void submit(event)}>
            {isSettings && boardState === 'loading' ? (
              <Skeleton size="lg" />
            ) : (
              <>
                <div className={styles.field}>
                  <Label htmlFor={`${id}-name`}>{t('name')}</Label>
                  <Input
                    id={`${id}-name`}
                    value={name}
                    onChange={(event) => {
                      setName(event.target.value)
                      setError(null)
                    }}
                    autoFocus={isSettings}
                    maxLength={160}
                    disabled={pending}
                    required
                  />
                </div>

                <div className={styles.field}>
                  <Label htmlFor={`${id}-description`}>{t('boardDescription')}</Label>
                  <Textarea
                    id={`${id}-description`}
                    value={description}
                    placeholder={t('optional')}
                    maxLength={2000}
                    onChange={(event) => {
                      setDescription(event.target.value)
                      setError(null)
                    }}
                    disabled={pending}
                  />
                </div>

                <div className={styles.field}>
                  <Label htmlFor={`${id}-type`}>{t('type')}</Label>
                  {isSettings ? (
                    <div className={styles.lockedField} title={t('typeLocked')}>
                      <span className={styles.lockedText} id={`${id}-type`}>
                        {typeName}
                      </span>
                      <SaraIcon name="action.lock" size="sm" label={t('typeLocked')} />
                    </div>
                  ) : (
                    <Select
                      value={typeValue}
                      onValueChange={setTypeValue}
                      disabled={pending}
                      loading={typesState === 'loading'}
                    >
                      <SelectTrigger id={`${id}-type`} fill>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={TASK_TYPE_VALUE}>{t('taskType')}</SelectItem>
                        {types.map((type) => (
                          <SelectItem key={type.id} value={type.id}>
                            {type.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </div>

                {customPhases ? (
                  <div className={styles.field}>
                    <Label htmlFor={id + '-phases'}>{directoryT('columns')}</Label>
                    <Input id={id + '-phases'} value={phaseText} disabled={pending}
                      onChange={event => setPhaseText(event.target.value)} />
                    <div className={styles.phasePreview} aria-live="polite">
                      {phasesValid ? phases.map(label => <Badge key={label} size="sm">{label}</Badge>) : directoryT('invalidPhases')}
                    </div>
                  </div>
                ) : null}
                {directoryOptions}
                <div>
                  <div className={styles.sectionHead}>
                    <h3 className={styles.eyebrow}>{t('content.heading')}</h3>
                  </div>
                  <div className={styles.sect}>
                    <div className={styles.row}>
                      <span className={styles.rowLabel}>
                        {t('content.typeRule', { type: typeName })}
                      </span>
                      <span className={styles.rowMeta}>
                        <SaraIcon name="action.lock" size="sm" label={t('typeLocked')} />
                      </span>
                    </div>

                    {rules.map((rule, index) => {
                      const choices = targetChoices(rule.scopeType)
                      const targetKnown = choices.some((choice) => choice.id === rule.scopeObjectId)
                      return (
                        <div key={rule.key}>
                          <div className={styles.row}>
                            <span className={styles.rowType}>
                              {t(`content.ruleTypes.${rule.scopeType}`)}
                            </span>
                            <div className={styles.rowControlNarrow}>
                              <Select
                                value={rule.mode}
                                onValueChange={(value) =>
                                  updateRule(rule.key, { mode: value as BoardScopeMode })
                                }
                                disabled={pending}
                              >
                                <SelectTrigger aria-label={t('content.ruleMode', { number: index + 1 })}>
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="include">{t('content.modes.include')}</SelectItem>
                                  <SelectItem value="exclude">{t('content.modes.exclude')}</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>
                            <div className={styles.rowControl}>
                              <Select
                                value={rule.scopeObjectId || undefined}
                                onValueChange={(value) =>
                                  updateRule(rule.key, { scopeObjectId: value })
                                }
                                disabled={pending}
                              >
                                <SelectTrigger
                                  aria-label={t('content.ruleTarget', { number: index + 1 })}
                                >
                                  <SelectValue placeholder={t('content.chooseTarget')} />
                                </SelectTrigger>
                                <SelectContent>
                                  {rule.scopeObjectId && !targetKnown ? (
                                    <SelectItem value={rule.scopeObjectId}>
                                      {t('content.unavailableTarget')}
                                    </SelectItem>
                                  ) : null}
                                  {choices.map((choice) => (
                                    <SelectItem key={choice.id} value={choice.id}>
                                      {choice.label}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                            <Button
                              type="button"
                              variant="ghost"
                              iconOnly
                              icon="action.cancel"
                              aria-label={t('content.removeRule', { number: index + 1 })}
                              disabled={pending}
                              onClick={() => {
                                setRules((current) => current.filter((entry) => entry.key !== rule.key))
                                setError(null)
                              }}
                            />
                          </div>
                          <div className={styles.checkRow}>
                            <Checkbox
                              id={`${id}-rule-${index}-descendants`}
                              checked={rule.includeDescendants}
                              onCheckedChange={(checked) =>
                                updateRule(rule.key, { includeDescendants: checked === true })
                              }
                              disabled={pending}
                            />
                            <Label htmlFor={`${id}-rule-${index}-descendants`}>
                              {t('content.includeDescendants')}
                            </Label>
                          </div>
                          <div className={styles.checkRow}>
                            <Checkbox
                              id={`${id}-rule-${index}-default`}
                              checked={rule.isDefaultCreationContext}
                              onCheckedChange={(checked) =>
                                updateRule(rule.key, { isDefaultCreationContext: checked === true })
                              }
                              disabled={pending || rule.mode !== 'include'}
                            />
                            <Label htmlFor={`${id}-rule-${index}-default`}>
                              {t('content.defaultCreationContext')}
                            </Label>
                          </div>
                        </div>
                      )
                    })}

                    <div className={styles.row}>
                      <div className={styles.rowFull}>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              align="start"
                              leadingIcon="action.create"
                              disabled={pending || targetsState !== 'loaded' || rules.length >= 100}
                            >
                              {t('content.addRule')}
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="start">
                            <DropdownMenuItem onSelect={() => addRule('initiative')}>
                              {t('content.ruleTypes.initiative')}
                            </DropdownMenuItem>
                            <DropdownMenuItem onSelect={() => addRule('goal')}>
                              {t('content.ruleTypes.goal')}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </div>

                    {isSettings && manualEntries !== null ? (
                      <div>
                        <div className={styles.row}>
                          <div className={styles.rowFull}>
                            <Button
                              type="button"
                              variant="ghost"
                              align="start"
                              trailingIcon={manualOpen ? 'action.expand' : 'action.collapse'}
                              aria-expanded={manualOpen}
                              disabled={manualEntries.length === 0}
                              onClick={() => setManualOpen((value) => !value)}
                            >
                              <span className={styles.rowButtonText}>
                                <span>{t('content.manualLabel')}</span>
                                <span className={styles.rowValue}>{manualEntries.length}</span>
                              </span>
                            </Button>
                          </div>
                        </div>
                        {manualOpen
                          ? manualEntries.map((entry) => (
                              <div className={styles.row} key={entry.membershipId}>
                                <span className={styles.rowLabel}>
                                  {entry.title ?? t('content.manualUntitled')}
                                </span>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  iconOnly
                                  icon="action.cancel"
                                  aria-label={t('content.manualRemove', {
                                    title: entry.title ?? t('content.manualUntitled'),
                                  })}
                                  loading={manualBusy === entry.membershipId}
                                  disabled={busy || manualBusy !== null}
                                  onClick={() => void removeManual(entry)}
                                />
                              </div>
                            ))
                          : null}
                        {manualError ? (
                          <Alert tone="danger" description={t('content.manualRemoveFailed')} />
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <p className={styles.hint}>
                    {isSettings
                      ? preview !== null
                        ? t.rich('content.preview', {
                            keep: preview.keep,
                            add: preview.add,
                            remove: preview.remove,
                            b: (chunks) => <b className={styles.hintStrong}>{chunks}</b>,
                          })
                        : boardCount !== null
                          ? t('content.hintCurrent', { count: boardCount })
                          : null
                      : t('content.hintCreate')}
                  </p>
                </div>

                {isSettings ? (
                  <div className={styles.sect}>
                    <div className={styles.row}>
                      <div className={styles.rowFull}>
                        <Button
                          type="button"
                          variant="ghost"
                          align="start"
                          trailingIcon="action.collapse"
                          disabled={busy}
                          onClick={manageFields}
                        >
                          <span className={styles.rowButtonText}>
                            <span>{t('manageFields')}</span>
                            {fieldCount !== undefined ? (
                              <span className={styles.rowValue}>{fieldCount}</span>
                            ) : null}
                          </span>
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : null}

                {loadFailed ? (
                  <Alert tone="danger" description={t('errors.load')}>
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => setLoadAttempt((value) => value + 1)}
                    >
                      {t('retry')}
                    </Button>
                  </Alert>
                ) : null}
                {rules.some((rule) => !rule.scopeObjectId) ? (
                  <Alert tone="danger" description={t('content.chooseEveryTarget')} />
                ) : null}
                {defaultCount > 1 ? (
                  <Alert tone="danger" description={t('content.invalidDefault')} />
                ) : null}
                {error ? <Alert tone="danger" description={t(`errors.${error}`)} /> : null}
              </>
            )}

            <DialogFooter>
              {isSettings ? (
                <Button type="button" variant="neutral" onClick={requestClose} disabled={busy}>
                  {t('settings.discard')}
                </Button>
              ) : (
                <Button type="button" variant="neutral" onClick={requestClose} disabled={busy}>
                  {t('create.cancel')}
                </Button>
              )}
              <Button type="submit" disabled={!canSubmit} loading={pending}>
                {isSettings ? t('settings.apply') : t('create.submit')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog open={discardOpen} onOpenChange={setDiscardOpen}>
        <AlertDialogContent
          title={t('discardConfirmation.title')}
          verb={t('discardConfirmation.verb')}
          target={t('discardConfirmation.target')}
          consequence={t('discardConfirmation.consequence')}
          cancelLabel={t('discardConfirmation.keepEditing')}
          confirmLabel={t('discardConfirmation.discard')}
          onConfirm={() => {
            setDiscardOpen(false)
            onOpenChange(false)
          }}
        />
      </AlertDialog>

    </>
  )
}
