'use client'

import Link from 'next/link'
import { useEffect, useId, useRef, useState } from 'react'
import type {
  BoardManifestApplyRequest,
  BoardManifestApplyResponse,
  BoardManifestDryRunInstallBinding,
  BoardManifestDryRunRequest,
  BoardManifestDryRunResponse,
  BoardManifestDryRunTarget,
} from '@sara/contracts'
import { useTranslations } from 'next-intl'

import { Alert, Button, Dialog, DialogContent, DialogFooter, Field, Input } from '@/design-system'
import form from '@/features/boards/BoardForm.module.css'
import { OptionSelect } from '@/features/boards/OptionSelect'
import {
  applyBoardManifest,
  BoardManifestApplyApiRequestError,
  BoardManifestDryRunApiRequestError,
  dryRunBoardManifest,
  readBoards,
  type BoardDirectoryEntry,
  type BoardManifestDryRunFailureKind,
} from '@/lib/api/boards'

import styles from './BoardTemplateImportPreviewDialog.module.css'

const MAX_MANIFEST_FILE_BYTES = 900 * 1024

type SelectedFileState =
  | { readonly state: 'empty' }
  | { readonly state: 'reading' }
  | { readonly state: 'invalid_json' }
  | { readonly state: 'too_large' }
  | {
      readonly state: 'loaded'
      readonly fileName: string
      readonly manifest: BoardManifestDryRunRequest['manifest']
    }

type BoardChoicesState =
  | { readonly state: 'loading' }
  | { readonly state: 'loaded'; readonly boards: readonly BoardDirectoryEntry[] }
  | { readonly state: 'error' }

type PreviewState =
  | { readonly state: 'empty' }
  | { readonly state: 'loading' }
  | { readonly state: 'result'; readonly response: BoardManifestDryRunResponse }
  | { readonly state: 'error'; readonly kind: BoardManifestDryRunFailureKind }

type ApplyState =
  | { readonly state: 'idle' }
  | { readonly state: 'loading' }
  | { readonly state: 'result'; readonly response: BoardManifestApplyResponse }
  | { readonly state: 'error'; readonly kind: BoardManifestDryRunFailureKind }

function expectedHashForTarget(
  response: BoardManifestDryRunResponse,
  target: BoardManifestDryRunTarget
): string | null | undefined {
  // The normalized input manifest hash is not a binding token; only this server field is CAS authority.
  const binding: BoardManifestDryRunInstallBinding | undefined = response.install_binding
  if (
    !binding ||
    binding.state === 'unavailable' ||
    response.status !== 'ready' ||
    !response.manifest ||
    response.diagnostics.some(
      (diagnostic) => diagnostic.kind === 'conflict' || diagnostic.kind === 'unavailable'
    )
  ) {
    return undefined
  }

  if (target.mode === 'new') {
    if (response.target?.mode !== 'new') return undefined
    return binding.state === 'unbound' ? null : binding.current_hash
  }

  if (response.target?.mode !== 'existing' || response.target.board_id !== target.board_id) {
    return undefined
  }
  if (binding.state === 'unbound') return null
  return binding.board_id === target.board_id ? binding.current_hash : undefined
}

export interface BoardTemplateImportPreviewDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
}

/** Previews a bounded manifest and applies it only after explicit user confirmation. */
export function BoardTemplateImportPreviewDialog({
  open,
  onOpenChange,
}: BoardTemplateImportPreviewDialogProps) {
  const t = useTranslations('boards.templateImportPreview')
  const inputId = useId()
  const targetModeId = useId()
  const existingBoardId = useId()
  const [file, setFile] = useState<SelectedFileState>({ state: 'empty' })
  const [boardChoices, setBoardChoices] = useState<BoardChoicesState>({ state: 'loading' })
  const [boardLoadAttempt, setBoardLoadAttempt] = useState(0)
  const [targetMode, setTargetMode] = useState<BoardManifestDryRunTarget['mode']>('new')
  const [selectedBoardId, setSelectedBoardId] = useState('')
  const [preview, setPreview] = useState<PreviewState>({ state: 'empty' })
  const [applyConfirmationOpen, setApplyConfirmationOpen] = useState(false)
  const [apply, setApply] = useState<ApplyState>({ state: 'idle' })
  const requestVersion = useRef(0)
  const applyVersion = useRef(0)
  const fileReadVersion = useRef(0)
  const activeRequest = useRef<AbortController | null>(null)
  const activeApplyRequest = useRef<AbortController | null>(null)

  function invalidateApply() {
    applyVersion.current += 1
    activeApplyRequest.current?.abort()
    activeApplyRequest.current = null
    setApplyConfirmationOpen(false)
    setApply({ state: 'idle' })
  }

  function invalidatePreview(): number {
    requestVersion.current += 1
    activeRequest.current?.abort()
    activeRequest.current = null
    setPreview({ state: 'empty' })
    invalidateApply()
    return requestVersion.current
  }

  function resetDialog() {
    fileReadVersion.current += 1
    invalidatePreview()
    setFile({ state: 'empty' })
    setTargetMode('new')
    setSelectedBoardId('')
  }

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && apply.state === 'loading') return
    if (!nextOpen) resetDialog()
    onOpenChange(nextOpen)
  }

  useEffect(
    () => () => {
      fileReadVersion.current += 1
      requestVersion.current += 1
      activeRequest.current?.abort()
      activeRequest.current = null
      applyVersion.current += 1
      activeApplyRequest.current?.abort()
      activeApplyRequest.current = null
    },
    []
  )

  useEffect(() => {
    if (!open) return undefined

    const controller = new AbortController()
    setBoardChoices({ state: 'loading' })
    readBoards({ signal: controller.signal })
      .then((boards) => {
        if (!controller.signal.aborted) setBoardChoices({ state: 'loaded', boards })
      })
      .catch(() => {
        if (!controller.signal.aborted) setBoardChoices({ state: 'error' })
      })

    return () => controller.abort()
  }, [open, boardLoadAttempt])

  async function inspectFile(selected: File) {
    const version = ++fileReadVersion.current
    invalidatePreview()
    setFile({ state: 'empty' })
    if (selected.size > MAX_MANIFEST_FILE_BYTES) {
      setFile({ state: 'too_large' })
      return
    }
    setFile({ state: 'reading' })
    try {
      const manifest: unknown = JSON.parse(await selected.text())
      if (fileReadVersion.current !== version) return
      if (manifest === undefined) {
        setFile({ state: 'invalid_json' })
        return
      }
      setFile({ state: 'loaded', fileName: selected.name, manifest })
    } catch {
      if (fileReadVersion.current === version) setFile({ state: 'invalid_json' })
    }
  }

  async function runPreview() {
    if (file.state !== 'loaded') return
    if (targetMode === 'existing' && !selectedBoardId) return

    invalidateApply()
    activeRequest.current?.abort()
    const controller = new AbortController()
    const version = ++requestVersion.current
    activeRequest.current = controller
    setPreview({ state: 'loading' })

    const target: BoardManifestDryRunTarget =
      targetMode === 'new' ? { mode: 'new' } : { mode: 'existing', board_id: selectedBoardId }

    try {
      const response = await dryRunBoardManifest(
        { target, manifest: file.manifest },
        { signal: controller.signal }
      )
      if (controller.signal.aborted || requestVersion.current !== version) return
      setPreview({ state: 'result', response })
    } catch (error) {
      if (controller.signal.aborted || requestVersion.current !== version) return
      setPreview({
        state: 'error',
        kind: error instanceof BoardManifestDryRunApiRequestError ? error.kind : 'server',
      })
    } finally {
      if (activeRequest.current === controller) activeRequest.current = null
    }
  }

  function currentTarget(): BoardManifestDryRunTarget | null {
    if (targetMode === 'new') return { mode: 'new' }
    if (targetMode === 'existing' && selectedBoardId.length > 0) {
      return { mode: 'existing', board_id: selectedBoardId }
    }
    return null
  }

  async function confirmAndApply() {
    if (
      activeApplyRequest.current !== null ||
      file.state !== 'loaded' ||
      preview.state !== 'result' ||
      preview.response.status !== 'ready' ||
      !applyConfirmationOpen
    ) {
      return
    }

    const target = currentTarget()
    if (!target) return
    const expectedCurrentHash = expectedHashForTarget(preview.response, target)
    if (expectedCurrentHash === undefined) return

    const request: BoardManifestApplyRequest = {
      target,
      manifest: file.manifest,
      expected_current_hash: expectedCurrentHash,
    }
    const controller = new AbortController()
    const version = ++applyVersion.current
    activeApplyRequest.current = controller
    setApplyConfirmationOpen(false)
    setApply({ state: 'loading' })

    try {
      const response = await applyBoardManifest(request, { signal: controller.signal })
      if (controller.signal.aborted || applyVersion.current !== version) return
      setApply({ state: 'result', response })
    } catch (error) {
      if (controller.signal.aborted || applyVersion.current !== version) return
      setApply({
        state: 'error',
        kind: error instanceof BoardManifestApplyApiRequestError ? error.kind : 'server',
      })
    } finally {
      if (activeApplyRequest.current === controller) activeApplyRequest.current = null
    }
  }

  const canPreview =
    file.state === 'loaded' &&
    (targetMode === 'new' ||
      (targetMode === 'existing' &&
        boardChoices.state === 'loaded' &&
        selectedBoardId.length > 0 &&
        boardChoices.boards.some((board) => board.id === selectedBoardId)))
  const selectedTarget = currentTarget()
  const selectedExpectedHash =
    preview.state === 'result' && selectedTarget
      ? expectedHashForTarget(preview.response, selectedTarget)
      : undefined
  const canReviewApply =
    file.state === 'loaded' &&
    selectedTarget !== null &&
    preview.state === 'result' &&
    selectedExpectedHash !== undefined &&
    apply.state === 'idle'

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        title={t('title')}
        description={t('description')}
        closeLabel={t('close')}
      >
        <div className={form.form}>
          <Field label={t('fileLabel')} description={t('fileHelp')}>
            <Input
              accept=".json,application/json"
              disabled={apply.state === 'loading'}
              id={inputId}
              onChange={(event) => {
                const selected = event.currentTarget.files?.[0]
                event.currentTarget.value = ''
                if (selected) void inspectFile(selected)
              }}
              type="file"
            />
          </Field>

          {file.state === 'reading' ? (
            <p className={form.hint} role="status">
              {t('readingFile')}
            </p>
          ) : null}
          {file.state === 'invalid_json' ? (
            <Alert tone="danger" icon="status.danger" description={t('invalidJson')} />
          ) : null}
          {file.state === 'too_large' ? (
            <Alert tone="danger" icon="status.danger" description={t('fileTooLarge')} />
          ) : null}
          {file.state === 'loaded' ? (
            <p className={form.hint}>
              {t('selectedFile', { name: file.fileName })}
            </p>
          ) : null}

          <div className={form.stack}>
            <OptionSelect<BoardManifestDryRunTarget['mode']>
              disabled={apply.state === 'loading'}
              id={targetModeId}
              label={t('targetLabel')}
              size="md"
              onChange={(mode) => {
                invalidatePreview()
                setTargetMode(mode)
                setSelectedBoardId('')
              }}
              options={[
                { value: 'new', label: t('targetNew') },
                { value: 'existing', label: t('targetExisting') },
              ]}
              value={targetMode}
            />

            {targetMode === 'existing' ? (
              <div className={form.field}>
                <OptionSelect
                  disabled={
                    apply.state === 'loading' ||
                    boardChoices.state !== 'loaded' ||
                    boardChoices.boards.length === 0
                  }
                  id={existingBoardId}
                  label={t('existingBoardLabel')}
                  size="md"
                  onChange={(boardId) => {
                    invalidatePreview()
                    setSelectedBoardId(boardId)
                  }}
                  options={[
                    {
                      value: '',
                      label:
                        boardChoices.state === 'loading' ? t('boardsLoading') : t('selectBoard'),
                    },
                    ...(boardChoices.state === 'loaded'
                      ? boardChoices.boards.map((board) => ({ value: board.id, label: board.name }))
                      : []),
                  ]}
                  value={selectedBoardId}
                />
                {boardChoices.state === 'loading' ? (
                  <p className={form.hint} role="status">
                    {t('boardsLoading')}
                  </p>
                ) : null}
                {boardChoices.state === 'error' ? (
                  <div className={form.stack}>
                    <Alert tone="danger" icon="status.danger" description={t('boardsUnavailable')} />
                    <Button
                      size="sm"
                      type="button"
                      variant="neutral"
                      onClick={() => setBoardLoadAttempt((attempt) => attempt + 1)}
                    >
                      {t('retryBoards')}
                    </Button>
                  </div>
                ) : null}
                {boardChoices.state === 'loaded' && boardChoices.boards.length === 0 ? (
                  <p className={form.hint} role="status">
                    {t('noBoards')}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>

          <div>
          <Button
            disabled={!canPreview || apply.state === 'loading'}
            loading={preview.state === 'loading'}
            onClick={() => void runPreview()}
          >
            {t('previewButton')}
          </Button>
          </div>

          {preview.state === 'error' ? (
            <Alert tone="danger" icon="status.danger" description={t(`requestErrors.${preview.kind}`)} />
          ) : null}
          {preview.state === 'loading' ? (
            <p aria-busy="true" className={form.hint} role="status">
              {t('previewing')}
            </p>
          ) : null}

          {preview.state === 'result' ? (
            <Alert
              icon={preview.response.status === 'ready' ? 'status.success' : 'status.danger'}
              title={t(`status.${preview.response.status}`)}
              tone={preview.response.status === 'ready' ? 'neutral' : 'danger'}
            >
              <div className={form.stack}>
                {preview.response.target ? (
                  <p className={styles.line}>
                    {preview.response.target.mode === 'new' &&
                    preview.response.install_binding?.state === 'bound'
                      ? t('existingBindingTargetSummary')
                      : t('targetSummary', {
                          mode: t(
                            preview.response.target.mode === 'new' ? 'targetNew' : 'targetExisting'
                          ),
                          name: preview.response.target.name,
                        })}
                  </p>
                ) : null}

              {preview.response.manifest ? (
                <>
                  <p className={styles.lineStrong}>
                    {t('summary', {
                      name: preview.response.manifest.name,
                      entityTypes: preview.response.manifest.counts.entity_types,
                      fields: preview.response.manifest.counts.fields,
                      views: preview.response.manifest.counts.views,
                      relations: preview.response.manifest.counts.relations,
                      formulas: preview.response.manifest.counts.formulas,
                      templates: preview.response.manifest.counts.templates,
                      seedRecords: preview.response.manifest.counts.seed_records,
                    })}
                  </p>
                  <p className={styles.line}>
                    {t('sourceSummary', {
                      source: preview.response.manifest.source,
                      revision: preview.response.manifest.revision ?? t('revisionUnknown'),
                    })}
                  </p>
                </>
              ) : null}

              {preview.response.diagnostics.length > 0 ? (
                <ul aria-label={t('diagnostics')} className={styles.diagnostics}>
                  {preview.response.diagnostics.map((diagnostic, index) => (
                    <li
                      key={`${diagnostic.code}:${diagnostic.path.join('.')}:${index}`}
                    >
                      <p className={styles.lineStrong}>
                        {t(`diagnosticKinds.${diagnostic.kind}`)}
                        {diagnostic.path.length > 0 ? (
                          <span className={styles.path}>
                            {' '}
                            · {diagnostic.path.map(String).join('.')}
                          </span>
                        ) : null}
                      </p>
                      <p className={styles.line}>{diagnostic.message}</p>
                    </li>
                  ))}
                </ul>
              ) : null}
              </div>
            </Alert>
          ) : null}

          {preview.state === 'result' &&
          preview.response.status === 'ready' &&
          selectedExpectedHash === undefined ? (
            <p className={form.hint} role="status">
              {t('applyBindingUnavailable')}
            </p>
          ) : null}

          {preview.state === 'result' && canReviewApply ? (
            <div>
            <Button onClick={() => setApplyConfirmationOpen(true)} type="button">
              {t('reviewApply')}
            </Button>
            </div>
          ) : null}

          {applyConfirmationOpen &&
          canReviewApply &&
          preview.state === 'result' &&
          preview.response.target ? (
            <div className={styles.confirm} role="group">
              <p className={styles.line}>
                {preview.response.install_binding?.state === 'bound'
                  ? t('confirmApplyBound')
                  : t('confirmApply', { name: preview.response.target.name })}
              </p>
              <div className={styles.confirmActions}>
                <Button
                  onClick={() => setApplyConfirmationOpen(false)}
                  type="button"
                  variant="neutral"
                >
                  {t('cancelApply')}
                </Button>
                <Button onClick={() => void confirmAndApply()} type="button">
                  {t('confirmApplyButton')}
                </Button>
              </div>
            </div>
          ) : null}

          {apply.state === 'loading' ? (
            <p aria-busy="true" className={form.hint} role="status">
              {t('applying')}
            </p>
          ) : null}
          {apply.state === 'error' ? (
            <Alert tone="danger" icon="status.danger" description={t(`applyErrors.${apply.kind}`)} />
          ) : null}
          {apply.state === 'result' ? (
            <Alert
              icon={
                apply.response.status === 'applied' || apply.response.status === 'no_op'
                  ? 'status.success'
                  : 'status.danger'
              }
              title={t(`applyStatus.${apply.response.status}`)}
              tone={
                apply.response.status === 'applied' || apply.response.status === 'no_op'
                  ? 'success'
                  : 'danger'
              }
            >
              <div className={form.stack}>
              {apply.response.target ? (
                <p className={styles.line}>
                  {preview.state === 'result' && preview.response.install_binding?.state === 'bound'
                    ? t('boardResultSummary', { name: apply.response.target.name })
                    : t('targetSummary', {
                        mode: t(
                          apply.response.target.mode === 'new' ? 'targetNew' : 'targetExisting'
                        ),
                        name: apply.response.target.name,
                      })}
                </p>
              ) : null}
              {(apply.response.status === 'applied' || apply.response.status === 'no_op') &&
              apply.response.target ? (
                <div>
                  <Button asChild size="sm" variant="secondary">
                    <Link href={`/boards/${encodeURIComponent(apply.response.target.board_id)}`}>
                      {t('openBoard')}
                    </Link>
                  </Button>
                </div>
              ) : null}
              {apply.response.diagnostics.length > 0 ? (
                <ul aria-label={t('diagnostics')} className={styles.diagnostics}>
                  {apply.response.diagnostics.map((diagnostic, index) => (
                    <li
                      key={`${diagnostic.code}:${diagnostic.path.join('.')}:${index}`}
                    >
                      <p className={styles.lineStrong}>
                        {t(`diagnosticKinds.${diagnostic.kind}`)}
                        {diagnostic.path.length > 0 ? (
                          <span className={styles.path}>
                            {' '}
                            · {diagnostic.path.map(String).join('.')}
                          </span>
                        ) : null}
                      </p>
                      <p className={styles.line}>{diagnostic.message}</p>
                    </li>
                  ))}
                </ul>
              ) : null}
              </div>
            </Alert>
          ) : null}

          {apply.state === 'idle' ? (
            <p className={form.hint}>{t('noChanges')}</p>
          ) : null}
          <DialogFooter>
            <Button
              disabled={apply.state === 'loading'}
              type="button"
              variant="neutral"
              onClick={() => handleOpenChange(false)}
            >
              {t('close')}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  )
}
